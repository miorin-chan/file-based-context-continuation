import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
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
    const toolDef = (lines[1]!.result!.tools as { inputSchema: { properties: Record<string, { type: string; enum?: string[] }> } }[])[0]!
    assert.ok(toolDef.inputSchema.properties.action!.enum?.includes('restore'))
    assert.equal(toolDef.inputSchema.properties.body!.type, 'string')
    assert.equal('includeDeadbeef' in toolDef.inputSchema.properties, false)
    assert.equal('query' in toolDef.inputSchema.properties, true)
    assert.equal('limit' in toolDef.inputSchema.properties, true)
    assert.equal('offset' in toolDef.inputSchema.properties, true)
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

test('attachMcpStreams honors .dsh/context-continuation.json unless overridden by defaultOverrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-ws-'))
  try {
    mkdirSync(join(root, '.dsh'), { recursive: true })
    writeFileSync(join(root, '.dsh', 'context-continuation.json'), JSON.stringify({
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
