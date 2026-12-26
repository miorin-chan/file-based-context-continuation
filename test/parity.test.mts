import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runCli } from '../dist/cli.js'
import { createMcpServer } from '../dist/mcp/index.js'
import { createContextContinuationService, formatContextResult } from '../dist/node/index.js'

async function cliJson(argv: string[], cwd: string, stdinText = '') {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let out = ''
  stdout.setEncoding('utf8')
  stdout.on('data', chunk => { out += chunk })
  stdin.end(stdinText)
  const code = await runCli([...argv, '--json'], { stdin, stdout, stderr, cwd })
  return { code, json: out.trim() === '' ? undefined : JSON.parse(out) as Record<string, unknown> }
}

const stripSurface = (val: unknown, root: string): unknown => {
  const obj = JSON.parse(JSON.stringify(val).replaceAll(root, '<ROOT>')) as unknown
  if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
    const { nextStep: _, ...rest } = obj as Record<string, unknown>
    return rest
  }
  return obj
}

test('service, CLI --json, and MCP emit identical structured envelopes for the shared workflow', async () => {
  const base = mkdtempSync(join(tmpdir(), 'fbcc-parity-'))
  try {
    const roots = { service: join(base, 'ws-svc'), cli: join(base, 'ws-cli'), mcp: join(base, 'ws-mcp') }
    for (const root of Object.values(roots)) mkdirSync(root, { recursive: true })
    const markdown = '[bare](records/2026-12-24-flow) [plan](records/2026-12-24-flow/plan.md)'

    const svc = createContextContinuationService({ rootDir: roots.service, contextDir: 'records', placeholderByDefault: true, locale: 'en' })
    const mcp = createMcpServer({ rootDir: roots.mcp, contextDir: 'records', placeholderByDefault: true, locale: 'en' })
    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = (await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!
      return res.result as { content: { text: string }[]; structuredContent: Record<string, unknown> }
    }

    const svcPrompt = svc.getPrompt()
    assert.deepEqual((await cliJson(['prompt', '--dir', 'records', '--placeholder-by-default'], roots.cli)).json, svcPrompt)
    const mcpPrompt = (await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'context-continuation-instructions' } }))!
    assert.equal((mcpPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text, svcPrompt.prompt)

    const svcCreate = await svc.executeRecords({ action: 'create', slug: 'flow', date: '2026-12-24' })
    const cliCreate = await cliJson(['create', 'flow', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default'], roots.cli)
    const mcpCreate = await mcpCall('context_records', { action: 'create', slug: 'flow', date: '2026-12-24' })
    assert.deepEqual(stripSurface(cliCreate.json, roots.cli), stripSurface(svcCreate, roots.service))
    assert.deepEqual(mcpCreate.structuredContent, svcCreate)
    assert.equal(mcpCreate.content[0]!.text, formatContextResult(svcCreate).text)

    for (const root of Object.values(roots)) {
      writeFileSync(join(root, 'records', '2026-12-24-flow', 'plan.md'), '# Plan\n', 'utf8')
    }

    const svcExtract = svc.extractLinks({ markdown })
    const cliExtract = await cliJson(['extract', '--stdin', '--dir', 'records'], roots.cli, markdown)
    assert.deepEqual(stripSurface(cliExtract.json, roots.cli), stripSurface(svcExtract, roots.service))

    const svcHandoff = svc.prepareHandoff({ source: { kind: 'markdown', markdown } })
    const cliHandoff = await cliJson(['handoff', '--stdin', '--dir', 'records', '--locale', 'en'], roots.cli, markdown)
    const mcpHandoffPrompt = (await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { markdown } } }))!
    assert.deepEqual(stripSurface(cliHandoff.json, roots.cli), stripSurface(svcHandoff, roots.service))
    assert.equal(
      (mcpHandoffPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text.replaceAll(roots.mcp, '<ROOT>'),
      svcHandoff.promptText.replaceAll(roots.service, '<ROOT>'),
    )

    // Workspace config parity across Service, CLI, and MCP with zero CLI flags / global defaults.
    for (const root of Object.values(roots)) {
      mkdirSync(join(root, '.dsh'), { recursive: true })
      writeFileSync(join(root, '.dsh', 'context-continuation.json'), JSON.stringify({
        contextDir: 'ws-records',
        placeholderByDefault: true,
        opening: { mode: 'custom', template: 'Workspace {{dir}}/' },
      }), 'utf8')
    }
    const wsSvc = createContextContinuationService({ rootDir: roots.service })
    const wsMcp = createMcpServer({ rootDir: roots.mcp })
    const wsSvcPrompt = wsSvc.getPrompt()
    assert.deepEqual((await cliJson(['prompt'], roots.cli)).json, wsSvcPrompt)
    const wsMcpPrompt = (await wsMcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'context-continuation-instructions' } }))!
    assert.equal((wsMcpPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text, wsSvcPrompt.prompt)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
