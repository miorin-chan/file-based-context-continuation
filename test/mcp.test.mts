import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { MCP_CONTEXT_RECORDS_DESCRIPTION, MCP_SERVER_INSTRUCTIONS } from '../dist/core/index.js'
import { attachMcpStreams, type McpServerOptions } from '../dist/mcp/index.js'

function encodeContentLength(obj: unknown): string {
  const json = JSON.stringify(obj)
  return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`
}

function decodeContentLengthFrames(raw: string): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = []
  let buf = Buffer.from(raw, 'utf8')
  while (buf.length > 0) {
    const sep = buf.indexOf('\r\n\r\n')
    assert.ok(sep > 0)
    const len = Number(/^content-length:\s*(\d+)/im.exec(buf.subarray(0, sep).toString('ascii'))![1])
    frames.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')) as Record<string, unknown>)
    buf = buf.subarray(sep + 4 + len)
  }
  return frames
}

test('MCP server supports Content-Length framing, prompt overrides, and omits resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-'))
  try {
    mkdirSync(join(root, '.fbcc'), { recursive: true })
    writeFileSync(join(root, '.fbcc', 'config.json'), '{}\n', 'utf8')
    const input = new PassThrough()
    const output = new PassThrough()
    let received = ''
    output.setEncoding('utf8')
    output.on('data', chunk => { received += chunk })

    const body = '\n# 草稿 {{title}}\r\n\n  Markdown  \n'
    const done = attachMcpStreams(input, output, { rootDir: root, contextDir: 'tasks', placeholderByDefault: true, locale: 'zh' })
    for (const msg of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', slug: 'demo', date: '2026-12-24', body } } },
      { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'context-continuation-instructions', arguments: { promptTemplate: 'Rule {{dir}}/' } } },
      { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { paths: 'tasks/2026-12-24-demo' } } },
      { jsonrpc: '2.0', id: 5, method: 'resources/list' },
      { jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'file:///tmp/secret.txt' } },
    ]) input.write(encodeContentLength(msg))
    input.end()
    await done

    const frames = decodeContentLengthFrames(received)
    assert.equal(frames.length, 6)
    assert.deepEqual(
      (frames[0]!.result as { capabilities: Record<string, unknown> }).capabilities,
      { tools: {}, prompts: {} },
    )
    assert.equal(
      (frames[0]!.result as { instructions?: string }).instructions,
      MCP_SERVER_INSTRUCTIONS,
    )
    const created = frames[1]!.result as { content: { text: string }[]; structuredContent: Record<string, unknown> }
    assert.equal(created.structuredContent.hasPlaceholder, true)
    assert.equal(created.structuredContent.metadataPath, 'tasks/2026-12-24-demo/.fbcc.json')
    assert.equal(readFileSync(join(root, 'tasks/2026-12-24-demo/README.md'), 'utf8'), body)
    assert.ok(!JSON.stringify(created).includes('草稿'))
    assert.ok(created.content[0]!.text.includes('[placeholder]') && !created.content[0]!.text.includes('Next:') && !('nextStep' in created.structuredContent))
    assert.ok((frames[2]!.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text.startsWith('Rule tasks/'))
    const handoffText = (frames[3]!.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text
    assert.ok(handoffText.includes(`@${root}/tasks/2026-12-24-demo/`) && handoffText.includes('先阅读上述上下文记录'))
    assert.equal((frames[4]!.error as { code: number }).code, -32601)
    assert.equal((frames[5]!.error as { code: number }).code, -32601)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('attachMcpStreams exposes unified tools and structured errors over newline stdio', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-stdio-'))
  try {
    mkdirSync(join(root, '.fbcc'), { recursive: true })
    writeFileSync(join(root, '.fbcc', 'config.json'), '{}\n', 'utf8')
    const input = new PassThrough()
    const output = new PassThrough()
    let stdout = ''
    output.setEncoding('utf8')
    output.on('data', chunk => { stdout += chunk })

    const done = attachMcpStreams(input, output, { rootDir: root, contextDir: 'notes' })
    for (const msg of [
      '{not-json',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'establish', task: 'missing' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'context_extract_links', arguments: { markdown: '[a](notes/x)' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', slug: 'invalid', date: '2026-12-24', body: null } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    ]) input.write(`${msg}\n`)
    input.end()
    await done

    const lines = stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number | null; result?: Record<string, unknown>; error?: { code: number } })
    assert.equal(lines[0]!.error?.code, -32700)
    assert.deepEqual(lines.map(line => line.id), [null, 1, 2, 3, 4, 5])
    assert.deepEqual(
      (lines[1]!.result!.tools as { name: string }[]).map(tool => tool.name),
      ['context_records'],
    )
    const toolDef = (lines[1]!.result!.tools as { description: string; inputSchema: { properties: Record<string, { type: string; enum?: string[] }> } }[])[0]!
    assert.equal(toolDef.description, MCP_CONTEXT_RECORDS_DESCRIPTION)
    assert.ok(toolDef.inputSchema.properties.action!.enum?.includes('restore'))
    assert.equal(toolDef.inputSchema.properties.body!.type, 'string')
    assert.equal('includeDeadbeef' in toolDef.inputSchema.properties, false)
    assert.equal('query' in toolDef.inputSchema.properties, true)
    assert.equal('limit' in toolDef.inputSchema.properties, true)
    assert.equal('offset' in toolDef.inputSchema.properties, true)
    assert.equal('workspace' in toolDef.inputSchema.properties, true)
    assert.equal('contextDir' in toolDef.inputSchema.properties, false)
    assert.equal('archiveRootDir' in toolDef.inputSchema.properties, false)
    assert.equal('requireTemplate' in toolDef.inputSchema.properties, false)
    assert.equal(lines[2]!.result!.isError, true)
    assert.equal((lines[2]!.result!.structuredContent as { code: string }).code, 'not-found')
    assert.equal(lines[3]!.error?.code, -32601)
    assert.equal(lines[4]!.result!.isError, true)
    assert.deepEqual(lines[4]!.result!.structuredContent, { ok: false, code: 'invalid-input', message: 'Argument "body" must be a string.' })
    assert.ok(!existsSync(join(root, 'notes/2026-12-24-invalid')))
    assert.deepEqual(lines[5]!.result, {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('attachMcpStreams honors .fbcc/config.json unless overridden by defaultOverrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-ws-'))
  try {
    mkdirSync(join(root, '.fbcc'), { recursive: true })
    writeFileSync(join(root, '.fbcc', 'config.json'), JSON.stringify({
      contextDir: 'records',
      placeholderByDefault: true,
      opening: { mode: 'custom', template: 'Pick up {{dir}}/' },
    }), 'utf8')

    const run = async (options: McpServerOptions, messages: Record<string, unknown>[]) => {
      const input = new PassThrough()
      const output = new PassThrough()
      let stdout = ''
      output.setEncoding('utf8')
      output.on('data', chunk => { stdout += chunk })
      const done = attachMcpStreams(input, output, options)
      for (const msg of messages) input.write(`${JSON.stringify(msg)}\n`)
      input.end()
      await done
      return stdout.trim().split('\n').map(line => JSON.parse(line) as { result?: { messages: { content: { text: string } }[] }; error?: { code: number } })
    }

    const fromWs = await run({ rootDir: root }, [
      { jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'context-continuation-instructions' } },
      { jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { paths: 'records/2026-12-25-demo' } } },
    ])
    assert.ok(fromWs[0]!.result!.messages[0]!.content.text.includes('records/') && fromWs[0]!.result!.messages[0]!.content.text.includes('placeholder: false'))
    assert.ok(fromWs[1]!.result!.messages[0]!.content.text.endsWith('Pick up records/'))

    const overrideOpts: McpServerOptions = {
      rootDir: root,
      defaultOverrides: { contextDir: 'override-dir', opening: { mode: 'custom', template: 'CLI {{dir}}/' } },
    }
    const fromOverride = await run(overrideOpts, [
      { jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'context-continuation-instructions' } },
      { jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { paths: 'records/2026-12-25-demo' } } },
      { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { paths: 'override-dir/2026-12-25-demo' } } },
      { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { markdown: 'no links here' } } },
    ])
    assert.ok(fromOverride[0]!.result!.messages[0]!.content.text.includes('override-dir/'))
    assert.equal(fromOverride[1]!.error?.code, -32603)
    assert.ok(fromOverride[2]!.result!.messages[0]!.content.text.endsWith('CLI override-dir/'))
    assert.equal(fromOverride[3]!.error?.code, -32603)
    assert.match((fromOverride[3]!.error as { message?: string }).message ?? '', /No matching context links found under override-dir\//)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('MCP server frames malformed Content-Length headers with Content-Length and preserves response ordering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-cl-err-'))
  try {
    mkdirSync(join(root, '.fbcc'), { recursive: true })
    writeFileSync(join(root, '.fbcc', 'config.json'), '{}\n', 'utf8')
    const runRaw = async (payload: string): Promise<Record<string, unknown>[]> => {
      const input = new PassThrough()
      const output = new PassThrough()
      let received = ''
      output.setEncoding('utf8')
      output.on('data', chunk => { received += chunk })
      const done = attachMcpStreams(input, output, { rootDir: root, contextDir: 'tasks' })
      input.write(payload)
      input.end()
      await done
      return decodeContentLengthFrames(received)
    }

    const firstFrames = await runRaw(
      `Content-Length: abc\r\n\r\n${encodeContentLength({ jsonrpc: '2.0', id: 1, method: 'ping' })}`,
    )
    assert.equal(firstFrames.length, 2)
    assert.equal(firstFrames[0]!.id, null)
    assert.deepEqual(firstFrames[0]!.error, { code: -32700, message: 'Invalid Content-Length header.' })
    assert.equal(firstFrames[1]!.id, 1)
    assert.deepEqual(firstFrames[1]!.result, {})

    const orderedFrames = await runRaw(
      `${encodeContentLength({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list' } } })}`
      + `Content-Length: abc\r\n\r\n`
      + `${encodeContentLength({ jsonrpc: '2.0', id: 11, method: 'ping' })}`,
    )
    assert.deepEqual(orderedFrames.map(frame => frame.id), [10, null, 11])
    assert.ok('result' in orderedFrames[0]!)
    assert.deepEqual(orderedFrames[1]!.error, { code: -32700, message: 'Invalid Content-Length header.' })
    assert.deepEqual(orderedFrames[2]!.result, {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('MCP server checks .fbcc/config.json directly in the given session directory and hides workspace when locked', async () => {
  const base = mkdtempSync(join(tmpdir(), 'fbcc-mcp-workspace-'))
  try {
    const wsA = join(base, 'ws-a')
    const wsB = join(base, 'ws-b')
    const plainFile = join(base, 'file.txt')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(join(wsB, '.fbcc'), { recursive: true })
    writeFileSync(plainFile, 'outside every workspace\n', 'utf8')
    mkdirSync(join(wsB, 'src'))
    writeFileSync(join(wsB, 'src', 'main.ts'), 'export {}\n', 'utf8')
    writeFileSync(join(wsB, '.fbcc', 'config.json'), JSON.stringify({
      contextDir: 'records',
      placeholderByDefault: true,
      opening: { mode: 'custom', template: 'Resume {{dir}}/' },
    }), 'utf8')

    const run = async (options: McpServerOptions, messages: Record<string, unknown>[]) => {
      const input = new PassThrough()
      const output = new PassThrough()
      let stdout = ''
      output.setEncoding('utf8')
      output.on('data', chunk => { stdout += chunk })
      const done = attachMcpStreams(input, output, options)
      for (const msg of messages) input.write(`${JSON.stringify(msg)}\n`)
      input.end()
      await done
      return stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } })
    }

    const unlocked = await run({ rootDir: wsA }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', workspace: wsB, slug: 'remote', date: '2026-12-30', body: '# Remote\n' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: '../ws-b' } } },
      { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'context-continuation-instructions', arguments: { workspace: wsB } } },
      { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { workspace: wsB, paths: 'records/2026-12-30-remote' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: '  ' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', rootDir: wsB } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: join(wsB, 'missing') } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: 123 } } },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', contextDir: 'records' } } },
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', archiveRootDir: 'old' } } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', slug: 'bad', requireTemplate: false } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', slug: 'bad', workspace: plainFile } } },
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', scope: 'all' } } },
      { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: join(wsB, 'src') } } },
      { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: join(wsB, 'src', 'main.ts') } } },
      { jsonrpc: '2.0', id: 16, method: 'prompts/get', params: { name: 'context-continuation-instructions' } },
      { jsonrpc: '2.0', id: 17, method: 'prompts/get', params: { name: 'context-continuation-instructions', arguments: { workspace: join(wsB, 'src') } } },
    ])
    assert.equal(existsSync(join(wsA, 'tasks')), false)
    assert.equal(existsSync(join(wsA, 'records')), false)
    assert.equal((unlocked[0]!.result!.structuredContent as { hasPlaceholder: boolean; readmePath: string }).hasPlaceholder, true)
    assert.equal((unlocked[0]!.result!.structuredContent as { readmePath: string }).readmePath, 'records/2026-12-30-remote/README.md')
    for (const [i, workspace] of [[0, wsB], [1, wsB]] as const) {
      assert.equal((unlocked[i]!.result!.structuredContent as { workspace: string }).workspace, workspace)
      assert.ok((unlocked[i]!.result!.content as { text: string }[])[0]!.text.includes(`Workspace: ${workspace}\n`))
    }
    assert.equal((unlocked[1]!.result!.structuredContent as { records: { name: string }[] }).records[0]!.name, '2026-12-30-remote')
    assert.ok((unlocked[2]!.result!.messages as { content: { text: string } }[])[0]!.content.text.includes('records/'))
    const handoffMsg = (unlocked[3]!.result!.messages as { content: { text: string } }[])[0]!.content.text
    assert.ok(handoffMsg.includes(`@${wsB}/records/2026-12-30-remote/`) && handoffMsg.endsWith('Resume records/'))
    for (const [i, code] of [
      [4, 'invalid-input'], [5, 'invalid-input'], [6, 'not-found'], [7, 'invalid-input'],
      [8, 'invalid-input'], [9, 'invalid-input'], [10, 'invalid-input'], [11, 'not-found'],
      [12, 'not-found'], [13, 'not-found'], [14, 'not-found'],
    ] as const) {
      assert.equal(unlocked[i]!.result!.isError, true, `id ${unlocked[i]!.id}`)
      assert.equal((unlocked[i]!.result!.structuredContent as { code: string }).code, code, `id ${unlocked[i]!.id}`)
    }
    assert.equal(unlocked[15]!.error?.code, -32603)
    assert.equal(unlocked[16]!.error?.code, -32603)

    const locked = await run({ rootDir: wsA, lockRoot: true }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'prompts/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'list', workspace: wsB } } },
      { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'context-continuation-instructions', arguments: { workspace: wsB } } },
    ])
    const lockedTool = (locked[0]!.result!.tools as { inputSchema: { properties: Record<string, unknown> } }[])[0]!
    assert.equal('workspace' in lockedTool.inputSchema.properties, false)
    for (const prompt of locked[1]!.result!.prompts as { arguments: { name: string }[] }[]) {
      assert.equal(prompt.arguments.some(arg => arg.name === 'workspace'), false)
    }
    assert.equal(locked[2]!.result!.isError, true)
    assert.equal((locked[2]!.result!.structuredContent as { code: string }).code, 'invalid-input')
    assert.equal(locked[3]!.error?.code, -32602)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
