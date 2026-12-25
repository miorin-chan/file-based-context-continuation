import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runCli } from '../dist/cli.js'
import { createMcpServer } from '../dist/mcp/index.js'
import {
  ContextContinuationError,
  archiveTaskRecord,
  createContextContinuationService,
  createTaskRecord,
  establishTaskRecord,
  extractNodeContextTargets,
  formatContextResult,
  httpStatusForContextErrorCode,
  parseContextRecordsArgs,
  parseExtractLinksArgs,
  parseHandoffArgs,
  resolveHandoffTarget,
  type ContextErrorCode,
} from '../dist/node/index.js'

function withTemp(fn: (root: string) => void | Promise<void>, prefix = 'fbcc-parity-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const result = fn(root)
  if (result instanceof Promise) {
    return result.finally(() => rmSync(root, { recursive: true, force: true }))
  }
  rmSync(root, { recursive: true, force: true })
  return undefined
}

async function invokeCliJson(argv: string[], cwd: string, stdinText = '') {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let out = ''
  let err = ''
  stdout.setEncoding('utf8')
  stderr.setEncoding('utf8')
  stdout.on('data', chunk => { out += chunk })
  stderr.on('data', chunk => { err += chunk })
  stdin.end(stdinText)
  const code = await runCli([...argv, '--json'], { stdin, stdout, stderr, cwd })
  return {
    code,
    err,
    json: out.trim() === '' ? undefined : JSON.parse(out) as Record<string, unknown>,
  }
}

function assertErrorCode(fn: () => unknown, expected: ContextErrorCode) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ContextContinuationError, `Expected ContextContinuationError, got ${String(error)}`)
    assert.equal(error.code, expected)
    return true
  })
}

function stripSurfaceSpecific(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSurfaceSpecific)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === 'nextStep') continue
      out[k] = stripSurfaceSpecific(v)
    }
    return out
  }
  return value
}

test('disk-verified markdown extraction and handoff upgrade bare dirs and filter escaping symlinks/files', () =>
  withTemp((root) => withTemp((outside) => {
    const rec = createTaskRecord({ rootDir: root, contextDir: 'records', slug: 'demo', date: '2026-12-24' })
    writeFileSync(join(root, rec.taskDir, 'plan.md'), '# Plan\n', 'utf8')
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8')
    symlinkSync(join(outside, 'secret.txt'), join(root, rec.taskDir, 'escape.md'))

    const markdown = [
      '[bare-dir](records/2026-12-24-demo)',
      '[plan](records/2026-12-24-demo/plan.md)',
      '[escape](records/2026-12-24-demo/escape.md)',
      '[bad-dir](records/2026-12-24-demo/README.md/)',
    ].join(' ')

    const verified = extractNodeContextTargets({ rootDir: root, contextDir: 'records', markdown })
    assert.deepEqual(
      verified.map(t => ({ kind: t.kind, label: t.label, mention: t.mention })),
      [
        { kind: 'directory', label: '2026-12-24-demo/', mention: `@${root}/records/2026-12-24-demo/` },
        { kind: 'file', label: 'plan.md', mention: `@${root}/records/2026-12-24-demo/plan.md` },
      ],
    )

    const handoff = resolveHandoffTarget({ rootDir: root, contextDir: 'records', markdown, locale: 'en' })
    assert.deepEqual(handoff.targets, verified)

    const syntaxOnly = extractNodeContextTargets({ rootDir: root, contextDir: 'records', markdown, verifyOnDisk: false })
    assert.deepEqual(
      syntaxOnly.map(t => ({ kind: t.kind, label: t.label })),
      [
        { kind: 'file', label: '2026-12-24-demo' },
        { kind: 'file', label: 'plan.md' },
        { kind: 'file', label: 'escape.md' },
        { kind: 'directory', label: 'README.md/' },
      ],
    )

    assertErrorCode(
      () => resolveHandoffTarget({ rootDir: root, contextDir: 'records', paths: [join(root, rec.taskDir, 'escape.md')] }),
      'outside-context',
    )
    assertErrorCode(
      () => resolveHandoffTarget({ rootDir: root, contextDir: 'records', paths: [`${join(root, rec.taskDir, 'README.md')}/`] }),
      'not-a-directory',
    )
  }, 'fbcc-parity-out-')))

test('domain error codes, HTTP status mapping, and parser guards cover valid/rejected pairs', () =>
  withTemp((root) => withTemp((outside) => {
    assert.equal(httpStatusForContextErrorCode('not-found'), 404)
    assert.equal(httpStatusForContextErrorCode('already-exists'), 409)
    assert.equal(httpStatusForContextErrorCode('scratch-not-empty'), 409)
    assert.equal(httpStatusForContextErrorCode('placeholder-established'), 409)
    assert.equal(httpStatusForContextErrorCode('invalid-input'), 400)
    assert.equal(httpStatusForContextErrorCode('outside-context'), 400)

    const svc = createContextContinuationService({ rootDir: root, contextDir: 'records' })
    assertErrorCode(() => svc.getPrompt({ contextDir: '../bad' }), 'invalid-input')
    assertErrorCode(() => createTaskRecord({ rootDir: root, contextDir: 'records', slug: 'no-tpl', date: '2026-12-24', requireTemplate: true }), 'missing-template')
    assertErrorCode(() => createTaskRecord({ rootDir: root, contextDir: 'records', slug: 'Bad Slug', date: '2026-12-24' }), 'invalid-input')

    const created = createTaskRecord({ rootDir: root, contextDir: 'records', slug: 'dup', date: '2026-12-24' })
    assertErrorCode(() => createTaskRecord({ rootDir: root, contextDir: 'records', slug: 'dup', date: '2026-12-24' }), 'already-exists')
    assertErrorCode(() => archiveTaskRecord({ rootDir: root, contextDir: 'records', task: '_template' }), 'reserved-directory')
    assertErrorCode(() => establishTaskRecord({ rootDir: root, contextDir: 'records', task: 'missing' }), 'not-found')
    assertErrorCode(() => establishTaskRecord({ rootDir: root, contextDir: 'records', task: 'Bad_Slug' }), 'invalid-input')
    assertErrorCode(() => archiveTaskRecord({ rootDir: root, contextDir: 'records', task: join(outside, 'other') }), 'outside-context')

    mkdirSync(join(root, created.taskDir, 'scratch'), { recursive: true })
    writeFileSync(join(root, created.taskDir, 'scratch', 'tmp.log'), 'x', 'utf8')
    assertErrorCode(() => archiveTaskRecord({ rootDir: root, contextDir: 'records', task: 'dup' }), 'scratch-not-empty')

    const stub = createTaskRecord({ rootDir: root, contextDir: 'records', slug: 'heavy', date: '2026-12-24', placeholder: true })
    writeFileSync(join(root, stub.taskDir, 'extra.txt'), 'data', 'utf8')
    assertErrorCode(() => archiveTaskRecord({ rootDir: root, contextDir: 'records', task: 'heavy' }), 'placeholder-established')

    const tpl = join(root, 'tpl.md')
    writeFileSync(tpl, '# {{title}}\n', 'utf8')
    assert.equal(parseContextRecordsArgs({ action: 'create', slug: 'x', templatePath: tpl }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'create', slug: 'x', templatePath: tpl }, { allowTemplatePath: true }).ok, true)

    assert.equal(parseExtractLinksArgs({ markdown: 123 }).ok, false)
    assert.equal(parseExtractLinksArgs({ markdown: '[a](records/x/)', verifyOnDisk: false }).ok, true)

    assert.equal(parseHandoffArgs({ task: 'dup', paths: ['records/2026-12-24-dup'] }).ok, false)
    assert.equal(parseHandoffArgs({ markdown: '[a](records/x/)' }, { allowedSources: ['task', 'paths'] }).ok, false)
    assert.equal(parseHandoffArgs({ paths: 'records/2026-12-24-dup\nrecords/2026-12-24-dup/README.md' }, { allowDelimitedPathsString: true }).ok, true)
    assert.equal(parseHandoffArgs({ paths: 'records/2026-12-24-dup' }).ok, false)
    assert.equal(parseHandoffArgs({ task: 'dup', opening: { mode: 'custom', template: 'Go' }, openingTemplate: 'Alt' }).ok, false)
  }, 'fbcc-parity-err-')))

test('service, CLI --json, and MCP return identical envelopes and error codes across the full workflow', async () => {
  await withTemp(async (base) => {
    const roots = {
      service: join(base, 'ws-service'),
      cli: join(base, 'ws-cli'),
      mcp: join(base, 'ws-mcp'),
    }
    const markdown = '[bare-dir](records/2026-12-24-flow) [plan](records/2026-12-24-flow/plan.md) [esc](records/2026-12-24-flow/escape.md)'
    const ext = join(base, 'external-secret.txt')
    writeFileSync(ext, 'secret', 'utf8')

    for (const root of Object.values(roots)) {
      mkdirSync(root, { recursive: true })
    }

    const svc = createContextContinuationService({
      rootDir: roots.service,
      contextDir: 'records',
      placeholderByDefault: true,
      prompt: { mode: 'custom', template: 'Keep records under {{dir}}/' },
      locale: 'en',
      surface: 'tool',
    })
    const mcp = createMcpServer({
      rootDir: roots.mcp,
      contextDir: 'records',
      placeholderByDefault: true,
      prompt: { mode: 'custom', template: 'Keep records under {{dir}}/' },
      locale: 'en',
    })

    const mcpCall = (toolName: string, args: Record<string, unknown>) => {
      const resp = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } })!
      return resp.result as { content: { type: string; text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean }
    }

    // 1. Prompt parity (custom template + placeholder lifecycle append).
    const svcPrompt = svc.getPrompt()
    const cliPrompt = await invokeCliJson(['prompt', '--dir', 'records', '--placeholder-by-default', '--prompt', 'Keep records under {{dir}}/'], roots.cli)
    const mcpPrompt = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'context-continuation-instructions' } })!
    assert.equal(cliPrompt.code, 0)
    assert.deepEqual(cliPrompt.json, svcPrompt)
    assert.equal(
      ((mcpPrompt.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text),
      svcPrompt.prompt,
    )

    // 2. Create placeholder parity + dual-modal text presenter.
    const svcCreate = svc.executeRecords({ action: 'create', slug: 'flow', title: 'Flow', date: '2026-12-24' })
    const cliCreate = await invokeCliJson(['create', 'flow', '--title', 'Flow', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default'], roots.cli)
    const mcpCreate = mcpCall('context_records', { action: 'create', slug: 'flow', title: 'Flow', date: '2026-12-24' })
    assert.equal(cliCreate.code, 0)
    assert.deepEqual(stripSurfaceSpecific(cliCreate.json), stripSurfaceSpecific(svcCreate))
    assert.deepEqual(mcpCreate.structuredContent, svcCreate)
    assert.equal(mcpCreate.content[0]!.text, formatContextResult(svcCreate).text)

    // Populate plan.md and an escaping symlink in each workspace.
    for (const root of Object.values(roots)) {
      writeFileSync(join(root, 'records', '2026-12-24-flow', 'plan.md'), '# Plan\n', 'utf8')
      symlinkSync(ext, join(root, 'records', '2026-12-24-flow', 'escape.md'))
    }

    // 3. List + Establish parity.
    assert.deepEqual((await invokeCliJson(['list', '--dir', 'records'], roots.cli)).json, svc.executeRecords({ action: 'list' }))
    assert.deepEqual(mcpCall('context_records', { action: 'list' }).structuredContent, svc.executeRecords({ action: 'list' }))

    const svcEst = svc.executeRecords({ action: 'establish', task: 'flow' })
    const cliEst = await invokeCliJson(['establish', 'flow', '--dir', 'records'], roots.cli)
    const mcpEst = mcpCall('context_records', { action: 'establish', task: 'flow' })
    assert.deepEqual(cliEst.json, svcEst)
    assert.deepEqual(mcpEst.structuredContent, svcEst)

    // Normalize workspace root paths when comparing absolute mentions.
    const normRoot = (val: unknown, root: string): unknown =>
      JSON.parse(JSON.stringify(val).replaceAll(root, '<ROOT>'))

    // 4. Extract parity (bare dir upgraded + escaping symlink filtered).
    const svcExtract = svc.extractLinks({ markdown })
    const cliExtract = await invokeCliJson(['extract', '--stdin', '--dir', 'records'], roots.cli, markdown)
    const mcpExtract = mcpCall('context_extract_links', { markdown })
    assert.deepEqual(normRoot(cliExtract.json, roots.cli), normRoot(svcExtract, roots.service))
    assert.deepEqual(normRoot(mcpExtract.structuredContent, roots.mcp), normRoot(svcExtract, roots.service))

    // 5. Handoff parity across markdown, task, and paths.
    const svcHandoffMd = svc.prepareHandoff({ source: { kind: 'markdown', markdown } })
    const cliHandoffMd = await invokeCliJson(['handoff', '--stdin', '--dir', 'records', '--locale', 'en'], roots.cli, markdown)
    const mcpHandoffMd = mcpCall('context_prepare_handoff', { markdown })
    assert.deepEqual(normRoot(cliHandoffMd.json, roots.cli), normRoot(svcHandoffMd, roots.service))
    assert.deepEqual(normRoot(mcpHandoffMd.structuredContent, roots.mcp), normRoot(svcHandoffMd, roots.service))

    const svcHandoffTask = svc.prepareHandoff({ source: { kind: 'task', task: 'flow' } })
    const cliHandoffTask = await invokeCliJson(['handoff', '--task', 'flow', '--dir', 'records', '--locale', 'en'], roots.cli)
    const mcpHandoffTask = mcpCall('context_prepare_handoff', { task: 'flow' })
    assert.deepEqual(normRoot(cliHandoffTask.json, roots.cli), normRoot(svcHandoffTask, roots.service))
    assert.deepEqual(normRoot(mcpHandoffTask.structuredContent, roots.mcp), normRoot(svcHandoffTask, roots.service))

    const svcHandoffPaths = svc.prepareHandoff({ source: { kind: 'paths', paths: ['records/2026-12-24-flow'] } })
    const cliHandoffPaths = await invokeCliJson(['handoff', '--path', 'records/2026-12-24-flow', '--dir', 'records', '--locale', 'en'], roots.cli)
    const mcpPromptPaths = mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'prompts/get',
      params: { name: 'continue-from-context', arguments: { paths: 'records/2026-12-24-flow' } },
    })!
    assert.deepEqual(normRoot(cliHandoffPaths.json, roots.cli), normRoot(svcHandoffPaths, roots.service))
    assert.equal(
      normRoot((mcpPromptPaths.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text, roots.mcp),
      normRoot(svcHandoffPaths.promptText, roots.service),
    )

    // 6. Audit + Archive parity (including error code parity for not-found and scratch-not-empty).
    assert.deepEqual((await invokeCliJson(['audit', '--dir', 'records'], roots.cli)).json, svc.executeRecords({ action: 'audit' }))
    assert.deepEqual(mcpCall('context_records', { action: 'audit' }).structuredContent, svc.executeRecords({ action: 'audit' }))

    const mcpMissing = mcpCall('context_records', { action: 'establish', task: 'missing' })
    assert.equal(mcpMissing.isError, true)
    assert.equal(mcpMissing.structuredContent.code, 'not-found')
    const cliMissing = await invokeCliJson(['establish', 'missing', '--dir', 'records'], roots.cli)
    assert.equal(cliMissing.code, 1)
    assert.match(cliMissing.err, /does not exist/)

    for (const root of Object.values(roots)) {
      mkdirSync(join(root, 'records', '2026-12-24-flow', 'scratch'), { recursive: true })
      writeFileSync(join(root, 'records', '2026-12-24-flow', 'scratch', 'temp.log'), 'noise', 'utf8')
    }
    const mcpScratch = mcpCall('context_records', { action: 'archive', task: 'flow' })
    assert.equal(mcpScratch.isError, true)
    assert.equal(mcpScratch.structuredContent.code, 'scratch-not-empty')
    const cliScratch = await invokeCliJson(['archive', 'flow', '--dir', 'records'], roots.cli)
    assert.equal(cliScratch.code, 1)
    assert.match(cliScratch.err, /Non-empty scratch/)

    const svcArchive = svc.executeRecords({ action: 'archive', task: 'flow', dropScratch: true })
    const cliArchive = await invokeCliJson(['archive', 'flow', '--dir', 'records', '--drop-scratch'], roots.cli)
    const mcpArchive = mcpCall('context_records', { action: 'archive', task: 'flow', dropScratch: true })
    assert.deepEqual(cliArchive.json, svcArchive)
    assert.deepEqual(mcpArchive.structuredContent, svcArchive)
  }, 'fbcc-parity-wf-')
})
