import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMcpServer } from '../dist/mcp/index.js'
import { createContextContinuationService, formatContextResult } from '../dist/node/index.js'

test('service and MCP emit identical structured envelopes for the shared workflow', async () => {
  const base = mkdtempSync(join(tmpdir(), 'fbcc-parity-'))
  try {
    const roots = { service: join(base, 'ws-svc'), mcp: join(base, 'ws-mcp') }
    for (const root of Object.values(roots)) {
      mkdirSync(join(root, '.kanon'), { recursive: true })
      writeFileSync(join(root, '.kanon', 'fbcc.json'), '{}\n', 'utf8')
    }
    const relativeTo = (root: string, value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(root, '<ROOT>')) as unknown
    const markdown = '[bare](records/2026-12-24-flow) [plan](records/2026-12-24-flow/plan.md)'

    const svc = createContextContinuationService({ rootDir: roots.service, contextDir: 'records', placeholderByDefault: true, locale: 'en' })
    const mcp = createMcpServer({ rootDir: roots.mcp, contextDir: 'records', placeholderByDefault: true, locale: 'en' })
    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = (await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!
      return res.result as { content: { text: string }[]; structuredContent: Record<string, unknown> }
    }

    const svcPrompt = svc.getPrompt()
    const mcpPrompt = (await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'context-continuation-instructions' } }))!
    assert.equal((mcpPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text, svcPrompt.prompt)

    const svcCreate = await svc.executeRecords({ action: 'create', slug: 'flow', date: '2026-12-24' })
    const mcpCreate = await mcpCall('context_records', { action: 'create', slug: 'flow', date: '2026-12-24' })
    assert.deepEqual(relativeTo(roots.mcp, mcpCreate.structuredContent), relativeTo(roots.service, svcCreate))
    assert.equal(relativeTo(roots.mcp, mcpCreate.content[0]!.text), relativeTo(roots.service, formatContextResult(svcCreate).text))

    for (const root of Object.values(roots)) {
      writeFileSync(join(root, 'records', '2026-12-24-flow', 'plan.md'), '# Plan\nCarry schema token.\n', 'utf8')
    }

    const svcSearch = await svc.executeRecords({ action: 'search', query: 'schema token', limit: 5 })
    const mcpSearch = await mcpCall('context_records', { action: 'search', query: 'schema token', limit: 5 })
    assert.deepEqual(relativeTo(roots.mcp, mcpSearch.structuredContent), relativeTo(roots.service, svcSearch))
    assert.equal(relativeTo(roots.mcp, mcpSearch.content[0]!.text), relativeTo(roots.service, formatContextResult(svcSearch).text))

    const svcHandoff = svc.prepareHandoff({ source: { kind: 'markdown', markdown } })
    const mcpHandoffPrompt = (await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'continue-from-context', arguments: { markdown } } }))!
    assert.equal(
      (mcpHandoffPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text.replaceAll(roots.mcp, '<ROOT>'),
      svcHandoff.promptText.replaceAll(roots.service, '<ROOT>'),
    )

    // Workspace config parity across Service and MCP with zero global defaults.
    for (const root of Object.values(roots)) {
      mkdirSync(join(root, '.kanon'), { recursive: true })
      writeFileSync(join(root, '.kanon', 'fbcc.json'), JSON.stringify({
        contextDir: 'ws-records',
        placeholderByDefault: true,
        opening: { mode: 'custom', template: 'Workspace {{dir}}/' },
      }), 'utf8')
    }
    const wsSvc = createContextContinuationService({ rootDir: roots.service })
    const wsMcp = createMcpServer({ rootDir: roots.mcp })
    const wsSvcPrompt = wsSvc.getPrompt()
    const wsMcpPrompt = (await wsMcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'context-continuation-instructions' } }))!
    assert.equal((wsMcpPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text, wsSvcPrompt.prompt)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
