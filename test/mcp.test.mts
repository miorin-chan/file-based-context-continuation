import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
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
    const len = Number(/^content-length:\s*(\d+)/im.exec(buf.subarray(0, sep).toString('ascii'))![1])
    frames.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')) as Record<string, unknown>)
    buf = buf.subarray(sep + 4 + len)
  }
  return frames
}

test('MCP server supports Content-Length framing, path-only prompts, and omits resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-'))
  try {
    const input = new PassThrough()
    const output = new PassThrough()
    let received = ''
    output.setEncoding('utf8')
    output.on('data', chunk => { received += chunk })

    const done = attachMcpStreams(input, output, { rootDir: root, contextDir: 'tasks', placeholderByDefault: true, locale: 'zh' })
    for (const msg of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', slug: 'demo', date: '2026-12-24' } } },
      { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { task: 'demo' } } },
      { jsonrpc: '2.0', id: 4, method: 'resources/list' },
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'file:///tmp/secret.txt' } },
    ]) input.write(encodeContentLength(msg))
    input.end()
    await done

    const frames = decodeContentLengthFrames(received)
    assert.equal(frames.length, 5)
    assert.deepEqual(
      (frames[0]!.result as { protocolVersion: string; capabilities: Record<string, unknown> }).capabilities,
      { tools: {}, prompts: {} },
    )
    assert.ok((frames[1]!.result as { structuredContent: { nextStep?: string } }).structuredContent.nextStep?.includes('context_records'))
    const promptMessages = (frames[2]!.result as { messages: { content: { type: string; text?: string } }[] }).messages
    assert.equal(promptMessages.length, 1)
    assert.equal(promptMessages[0]!.content.type, 'text')
    assert.ok(promptMessages[0]!.content.text?.includes(`@${root}/tasks/2026-12-24-demo/`))
    assert.ok(promptMessages[0]!.content.text?.includes('先阅读上述上下文记录'))
    assert.equal((frames[3]!.error as { code: number }).code, -32601)
    assert.equal((frames[4]!.error as { code: number }).code, -32601)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('spawned `fbcc mcp` exposes unified tools over newline-delimited stdio', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-mcp-stdio-'))
  try {
    const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--cwd', root, '--dir', 'notes'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })

    for (const msg of [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'context_extract_links', arguments: { markdown: '[Task](notes/2026-12-24-x/) [Plan](notes/2026-12-24-x/plan.md)' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'context_records', arguments: { action: 'create', slug: 'Bad Slug' } } },
    ]) child.stdin.write(`${JSON.stringify(msg)}\n`)
    child.stdin.end()

    assert.equal(await new Promise<number | null>(resolveExit => child.once('exit', resolveExit)), 0, stderr)
    const lines = stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result: Record<string, unknown> })
    assert.deepEqual(
      (lines[0]!.result.tools as { name: string }[]).map(tool => tool.name),
      ['context_records', 'context_extract_links', 'context_prepare_handoff'],
    )
    assert.deepEqual(
      (lines[1]!.result.structuredContent as { targets: { kind: string; label: string }[] }).targets.map(t => ({ kind: t.kind, label: t.label })),
      [{ kind: 'directory', label: '2026-12-24-x/' }, { kind: 'file', label: 'plan.md' }],
    )
    assert.equal(lines[2]!.result.isError, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
