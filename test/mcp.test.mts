import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { attachMcpStreams } from '../dist/mcp/index.js'

const CLI_BIN = resolve(import.meta.dirname, '..', 'dist', 'cli.js')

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
    const match = /^content-length:\s*(\d+)/im.exec(buf.subarray(0, sep).toString('ascii'))
    assert.ok(match)
    const len = Number(match[1])
    frames.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')) as Record<string, unknown>)
    buf = buf.subarray(sep + 4 + len)
  }
  return frames
}

test('MCP server supports Content-Length framing, tools, prompts, and rejects escaping resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-'))
  const outside = mkdtempSync(join(tmpdir(), 'fbcc-mcp-out-'))
  try {
    writeFileSync(join(outside, 'secret.txt'), 'nope', 'utf8')
    const input = new PassThrough()
    const output = new PassThrough()
    let received = ''
    output.setEncoding('utf8')
    output.on('data', chunk => { received += chunk })

    const done = attachMcpStreams(input, output, { rootDir: root, contextDir: 'tasks', placeholderByDefault: true, locale: 'zh' })
    input.write(encodeContentLength({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }))
    input.write(encodeContentLength({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    input.write(encodeContentLength({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'task_create', arguments: { slug: 'demo', title: 'Demo Task', date: '2026-12-24' } },
    }))
    input.write(encodeContentLength({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'task_establish', arguments: { task: 'demo' } },
    }))
    input.write(encodeContentLength({ jsonrpc: '2.0', id: 4, method: 'resources/list' }))
    input.write(encodeContentLength({
      jsonrpc: '2.0',
      id: 5,
      method: 'prompts/get',
      params: { name: 'continue-from-context', arguments: { task: 'demo' } },
    }))
    input.write(encodeContentLength({
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: pathToFileURL(join(outside, 'secret.txt')).href },
    }))
    input.end()
    await done

    const frames = decodeContentLengthFrames(received)
    assert.equal(frames.length, 6)
    assert.equal((frames[0]!.result as { protocolVersion: string }).protocolVersion, '2025-03-26')
    assert.equal(frames[1]!.id, 2)
    assert.ok((frames[1]!.result as { structuredContent: { nextStep?: string } }).structuredContent.nextStep?.includes('task_establish'))
    assert.equal((frames[2]!.result as { structuredContent: { hadPlaceholder: boolean } }).structuredContent.hadPlaceholder, true)
    const resources = (frames[3]!.result as { resources: { uri: string; name: string }[] }).resources
    assert.equal(resources.length, 1)
    assert.equal(resources[0]!.name, '2026-12-24-demo/README.md')
    const promptMessages = (frames[4]!.result as { messages: { content: { type: string; text?: string } }[] }).messages
    assert.equal(promptMessages[0]!.content.type, 'resource')
    assert.equal(promptMessages[1]!.content.type, 'text')
    assert.ok(promptMessages[1]!.content.text?.includes('先阅读上述上下文文件'))
    assert.equal((frames[5]!.error as { code: number }).code, -32602)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('spawned `fbcc mcp` handles newline-delimited JSON round-trip over stdio', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-stdio-'))
  try {
    const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--cwd', root, '--dir', 'notes'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'context_extract_links', arguments: { markdown: '[Plan](notes/2026-12-24-x/plan.md)' } },
    })}\n`)
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'task_create', arguments: { slug: 'Bad Slug' } },
    })}\n`)
    child.stdin.end()

    const exitCode = await new Promise<number | null>(resolveExit => child.once('exit', resolveExit))
    assert.equal(exitCode, 0, stderr)
    const lines = stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result: Record<string, unknown> })
    assert.equal(lines.length, 3)
    assert.equal((lines[0]!.result.tools as unknown[]).length, 7)
    const extracted = lines[1]!.result.structuredContent as { files: { label: string }[] }
    assert.deepEqual(extracted.files.map(f => f.label), ['plan.md'])
    assert.equal(lines[2]!.result.isError, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('MCP resources/list and resources/read work with an external absolute contextDir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-root-'))
  const externalBase = mkdtempSync(join(tmpdir(), 'fbcc-mcp-ext-'))
  const externalCtx = join(externalBase, 'vault-context')
  try {
    const input = new PassThrough()
    const output = new PassThrough()
    let received = ''
    output.setEncoding('utf8')
    output.on('data', chunk => { received += chunk })

    const done = attachMcpStreams(input, output, { rootDir: root, contextDir: externalCtx })
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_create', arguments: { slug: 'ext', date: '2026-12-24' } } })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' })}\n`)
    input.end()
    await done

    const lines = received.trim().split('\n').map(line => JSON.parse(line) as { id: number; result: Record<string, unknown> })
    const resources = lines[1]!.result.resources as { uri: string; name: string }[]
    assert.equal(resources.length, 1)
    assert.equal(resources[0]!.name, '2026-12-24-ext/README.md')
    assert.ok(resources[0]!.uri.startsWith('file://'))

    const readInput = new PassThrough()
    const readOutput = new PassThrough()
    let readBuf = ''
    readOutput.setEncoding('utf8')
    readOutput.on('data', chunk => { readBuf += chunk })
    const readDone = attachMcpStreams(readInput, readOutput, { rootDir: root, contextDir: externalCtx })
    readInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: resources[0]!.uri } })}\n`)
    readInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: pathToFileURL(join(root, 'README.md')).href } })}\n`)
    readInput.end()
    await readDone

    const readLines = readBuf.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: { code: number } })
    assert.equal((readLines[0]!.result?.contents as { text: string }[]).length, 1)
    assert.equal(readLines[1]!.error?.code, -32602)

    const pInput = new PassThrough()
    const pOutput = new PassThrough()
    let pBuf = ''
    pOutput.setEncoding('utf8')
    pOutput.on('data', chunk => { pBuf += chunk })
    const pDone = attachMcpStreams(pInput, pOutput, { rootDir: root, contextDir: externalCtx, placeholderByDefault: true })
    pInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'context-continuation-instructions' } })}\n`)
    pInput.end()
    await pDone
    const pResp = JSON.parse(pBuf.trim()) as { result: { messages: { content: { text: string } }[] } }
    assert.ok(pResp.result.messages[0]!.content.text.includes('.deadbeef'))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(externalBase, { recursive: true, force: true })
  }
})
