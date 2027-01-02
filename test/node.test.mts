import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CONTAINED_LAYOUT, RECORD_METADATA_FILE } from '../dist/core/index.js'
import * as publicNode from '../dist/node/index.js'
import {
  CONTEXT_RECORDS_PARAMETERS_SCHEMA,
  CONTEXT_RECORDS_RESULT_SCHEMAS,
  ContextContinuationError,
  createContextContinuationService,
  formatContextResult,
  initWorkspaceContext,
  isPathWithinRoots,
  parseContextRecordsArgs,
  parseHandoffArgs,
  uninitWorkspaceContext,
  type ContextErrorCode,
  type ContextRecordsExecutionResult,
  type RecordWriteRequest,
  type ResultSchemaNode,
} from '../dist/node/index.js'
import { resolveContextPaths } from '../dist/node/records.js'
import { resolveEffectiveContextConfig } from '../dist/node/service.js'
import {
  locateWorkspace,
  readWorkspaceContextConfig,
  resolveWorkspaceRoot,
  workspaceContextConfigPath,
  writeWorkspaceContextConfig,
} from '../dist/node/workspace-config.js'

const ZH_TEMPLATE = '# {{title}}\n\n## 完成标准\n'

function enableRoot(root: string): string {
  mkdirSync(join(root, '.kanon'), { recursive: true })
  writeFileSync(join(root, '.kanon', 'fbcc.json'), '{}\n', 'utf8')
  return root
}

function metadata(root: string, dir: string) {
  return JSON.parse(readFileSync(join(root, dir, RECORD_METADATA_FILE), 'utf8'))
}

async function withTemp(fn: (root: string) => void | Promise<void>, prefix = 'fbcc-node-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  try {
    await fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function withEnabledTemp(fn: (root: string) => void | Promise<void>, prefix = 'fbcc-node-') {
  await withTemp(async (root) => {
    enableRoot(root)
    await fn(root)
  }, prefix)
}

function assertError(fn: () => unknown, code: ContextErrorCode, pattern?: RegExp) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ContextContinuationError, `Expected ContextContinuationError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

async function assertErrorAsync(fn: () => Promise<unknown>, code: ContextErrorCode, pattern?: RegExp) {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ContextContinuationError, `Expected ContextContinuationError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

test('service lifecycle covers templates, dryRun, collisions, promotion, and typed errors', async () => {
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks' })
    assertError(() => svc.getPrompt({ contextDir: '../bad' }), 'invalid-input')
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'create', slug: 'no-tpl', date: '2026-12-24' }, { requireTemplate: true }),
      'missing-template',
      /Task template is missing/,
    )
    assert.equal(existsSync(join(root, 'tasks', '2026-12-24-no-tpl')), false)

    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')

    const dry = await svc.executeRecords({ action: 'create', slug: 'alpha', title: '示例任务', date: '2026-12-24', placeholder: true, dryRun: true })
    assert.ok(dry.action === 'create' && !existsSync(join(root, dry.taskDir)))
    assert.equal(dry.metadataPath, `tasks/2026-12-24-alpha/${RECORD_METADATA_FILE}`)

    const created = await svc.executeRecords({ action: 'create', slug: 'alpha', title: '示例任务', date: '2026-12-24', placeholder: true })
    assert.ok(created.action === 'create' && !('nextStep' in created))
    const createdText = formatContextResult(created).text
    assert.equal(createdText, `Workspace: ${root}\nCreated tasks/2026-12-24-alpha/README.md [placeholder]`)
    assert.deepEqual(metadata(root, created.taskDir), { version: 1, title: '示例任务', stage: 'draft' })
    assert.equal(readFileSync(join(root, created.readmePath), 'utf8'), '# 示例任务\n\n## 完成标准\n')

    const customTpl = join(root, 'custom-tpl.md')
    writeFileSync(customTpl, '# {{title}}\n- Dir: {{dir}}\n', 'utf8')
    const fromCustom = await svc.executeRecords({ action: 'create', slug: 'beta', date: '2026-12-24', templatePath: customTpl }, { contextDir: 'notes' })
    assert.ok(fromCustom.action === 'create')
    assert.equal(readFileSync(join(root, fromCustom.readmePath), 'utf8'), '# beta\n- Dir: notes\n')

    await assertErrorAsync(() => svc.executeRecords({ action: 'create', slug: 'alpha', date: '2026-12-24' }), 'already-exists', /already exists/)
    mkdirSync(join(root, 'archive', 'tasks', 'deadbeef', '2026-12-24-binned'), { recursive: true })
    await assertErrorAsync(() => svc.executeRecords({ action: 'create', slug: 'binned', date: '2026-12-24' }), 'already-exists', /Archived task already exists/)

    const dryEst = await svc.executeRecords({ action: 'establish', task: 'alpha', dryRun: true })
    assert.ok(dryEst.action === 'establish' && dryEst.hadPlaceholder)
    assert.equal(metadata(root, created.taskDir).stage, 'draft')

    const est = await svc.executeRecords({ action: 'establish', task: 'alpha' })
    assert.ok(est.action === 'establish' && est.hadPlaceholder && est.metadataPath === created.metadataPath)
    assert.equal(metadata(root, created.taskDir).stage, 'established')
    assert.equal(readFileSync(join(root, created.readmePath), 'utf8'), '# 示例任务\n\n## 完成标准\n')

    const again = await svc.executeRecords({ action: 'establish', task: created.name })
    assert.ok(again.action === 'establish' && !again.hadPlaceholder)
    await assertErrorAsync(() => svc.executeRecords({ action: 'establish', task: 'missing' }), 'not-found', /does not exist/)
    await assertErrorAsync(() => svc.executeRecords({ action: 'establish', task: 'Bad_Slug' }), 'invalid-input', /YYYY-MM-DD/)
  })
})

test('body bypasses templates, stays out of metadata, and never establishes a draft', async () => {
  await withEnabledTemp(async root => {
    const svc = createContextContinuationService({ rootDir: root, placeholderByDefault: true })
    const args = { action: 'create', slug: 'idea', title: '独立标题' } as const
    const conflict = parseContextRecordsArgs({ ...args, body: '', templatePath: 'template.md' }, { allowTemplatePath: true })
    assert.ok(!conflict.ok && conflict.code === 'invalid-input' && conflict.message.includes('Cannot combine'))
    const misplaced = parseContextRecordsArgs({ action: 'archive', task: 'idea', body: 'invalid' })
    assert.ok(!misplaced.ok && misplaced.message.includes('body'))
    const empty = await svc.executeRecords({ ...args, slug: 'empty', placeholder: false, body: '' }, { requireTemplate: true })
    assert.ok(empty.action === 'create' && !empty.hasPlaceholder)
    assert.equal(readFileSync(join(root, empty.readmePath), 'utf8'), '')
    const body = '# 不同标题\r\n- 状态：已完成\r\n- [x] 完成\r\n' + '  {{date}}  \n'.repeat(6000)
    const draft = await svc.executeRecords({ ...args, body }, { requireTemplate: true })
    assert.ok(draft.action === 'create' && draft.hasPlaceholder)
    const found = await svc.executeRecords({ action: 'search', query: '独立标题 draft' })
    assert.ok(found.action === 'search' && found.total === 1 && found.records[0]?.hasPlaceholder)
    assert.deepEqual(found.records[0].files, ['README.md'])
    assert.equal(found.records[0].title, args.title)
    assert.equal(found.records[0].matches.length, 0)
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: draft.name }), 'discard-protected', /draft content/)
    assert.deepEqual(metadata(root, draft.taskDir), { version: 1, title: args.title, stage: 'draft' })
    await svc.executeRecords({ action: 'establish', task: draft.name })
    assert.equal(readFileSync(join(root, draft.readmePath), 'utf8'), body)
    assert.equal(metadata(root, draft.taskDir).stage, 'established')
  })
})

test('missing metadata rejects record reads and mutations without touching files', async () => {
  await withEnabledTemp(async root => {
    const svc = createContextContinuationService({ rootDir: root })
    const task = '2026-12-24-incomplete'
    const dir = join(root, 'tasks', task)
    mkdirSync(join(dir, 'scratch'), { recursive: true })
    writeFileSync(join(dir, 'scratch', 'pending'), 'work')
    writeFileSync(join(dir, 'README.md'), '# Heading')
    writeFileSync(join(dir, '.deadbeef'), '')
    for (const args of [
      { action: 'list' }, { action: 'search', query: 'Heading' }, { action: 'audit' },
      { action: 'establish', task }, { action: 'archive', task, establish: true, dropScratch: true },
    ] as const) {
      await assertErrorAsync(() => svc.executeRecords(args), 'invalid-input', /[.]fbcc[.]json/)
    }
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# Heading')
    assert.equal(readFileSync(join(dir, 'scratch', 'pending'), 'utf8'), 'work')
    assert.ok(existsSync(join(dir, '.deadbeef')))
    assert.ok(!existsSync(join(dir, RECORD_METADATA_FILE)))
    const archived = join(root, 'archive/tasks/2026/2026-12-24-incomplete-archive')
    mkdirSync(archived, { recursive: true })
    writeFileSync(join(archived, 'README.md'), 'saved')
    await assertErrorAsync(() => svc.executeRecords({ action: 'restore', task: 'incomplete-archive' }), 'invalid-input', /[.]fbcc[.]json/)
    assert.equal(readFileSync(join(archived, 'README.md'), 'utf8'), 'saved')
  })
})

test('invalid or linked metadata cannot trigger destructive changes', async () => {
  await withEnabledTemp(async root => {
    const svc = createContextContinuationService({ rootDir: root })
    const task = '2026-12-24-invalid'
    const dir = join(root, 'tasks', task)
    mkdirSync(join(dir, 'scratch'), { recursive: true })
    writeFileSync(join(dir, 'scratch', 'pending'), 'work')
    writeFileSync(join(dir, 'README.md'), 'text')
    const file = join(dir, RECORD_METADATA_FILE)
    const target = join(root, 'outside.json')
    writeFileSync(target, '{"version":1,"stage":"draft","title":"hidden"}')
    for (const invalid of ['{', '{"version":2,"stage":"draft","title":"x"}', '{"version":1,"stage":"other","title":"x"}', null]) {
      if (invalid === null) symlinkSync(target, file)
      else writeFileSync(file, invalid)
      await assertErrorAsync(() => svc.executeRecords({ action: 'establish', task }), 'invalid-input', /\.fbcc\.json/)
      await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task, dropScratch: true }), 'invalid-input', /\.fbcc\.json/)
      assert.ok(existsSync(join(dir, 'scratch', 'pending')))
      assert.equal(readFileSync(file, 'utf8'), invalid ?? readFileSync(target, 'utf8'))
      rmSync(file)
    }
    assert.equal(readFileSync(target, 'utf8'), '{"version":1,"stage":"draft","title":"hidden"}')
  })
})

test('service archive and audit enforce deadbeef, scratch, reserved, duplicate, and .gitignore rules', async () => {
  await withEnabledTemp(async (root) => withTemp(async (outside) => {
    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks', placeholderByDefault: true })

    const light = await svc.executeRecords({ action: 'create', slug: 'light-stub', title: '顺手记', date: '2026-12-21' })
    assert.ok(light.action === 'create')
    const archivedLight = await svc.executeRecords({ action: 'archive', task: light.taskDir })
    assert.ok(archivedLight.action === 'archive' && archivedLight.bucket === 'deadbeef')
    assert.equal(archivedLight.destination, `archive/tasks/deadbeef/${light.name}`)
    assert.equal(metadata(root, archivedLight.destination).stage, 'draft')

    const heavy = await svc.executeRecords({ action: 'create', slug: 'heavy-stub', date: '2026-12-21' })
    assert.ok(heavy.action === 'create')
    mkdirSync(join(root, heavy.taskDir, 'evidence'), { recursive: true })
    writeFileSync(join(root, heavy.taskDir, 'evidence', 'note.txt'), 'ok\n', 'utf8')
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: heavy.taskDir }), 'discard-protected', /extra files present[\s\S]*establish/)
    const forced = await svc.executeRecords({ action: 'archive', task: heavy.taskDir, forcePlaceholder: true })
    assert.ok(forced.action === 'archive' && forced.bucket === 'deadbeef' && forced.forcedPlaceholder)

    const active = await svc.executeRecords({ action: 'create', slug: 'feature', date: '2026-12-24', placeholder: false })
    assert.ok(active.action === 'create')
    mkdirSync(join(root, active.taskDir, 'scratch'), { recursive: true })
    writeFileSync(join(root, active.taskDir, 'scratch', 'temp.log'), 'noise', 'utf8')
    writeFileSync(join(root, 'README.md'), `See tasks/${active.name}/README.md\nArchive: archive/tasks/2026/${active.name}/README.md\n`, 'utf8')
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: active.name }), 'scratch-not-empty', /Non-empty scratch/)
    const dryArc = await svc.executeRecords({ action: 'archive', task: active.name, dropScratch: true, dryRun: true })
    assert.ok(dryArc.action === 'archive' && existsSync(join(root, active.taskDir)))
    assert.deepEqual(dryArc.droppedScratchEntries, ['temp.log'])

    const dupStub = await svc.executeRecords({ action: 'create', slug: 'dup-stub', date: '2026-12-21' })
    assert.ok(dupStub.action === 'create')
    mkdirSync(join(root, 'archive', 'tasks', 'deadbeef', dupStub.name), { recursive: true })
    mkdirSync(join(root, 'tasks', 'notes'))
    const report = await svc.executeRecords({ action: 'audit' })
    assert.ok(report.action === 'audit')
    assert.equal(report.duplicates.length, 1)
    assert.equal(report.nonEmptyScratch.length, 1)
    assert.equal(report.placeholders.length, 1)

    const archivedActive = await svc.executeRecords({ action: 'archive', task: active.taskDir, dropScratch: true })
    assert.ok(archivedActive.action === 'archive' && archivedActive.bucket === 'formal')
    assert.deepEqual(archivedActive.externalReferences, [{ file: 'README.md', line: 1 }])
    assert.equal(existsSync(join(root, archivedActive.destination, 'scratch')), false)

    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: 'tasks/_template' }), 'reserved-directory', /reserved directory/)
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: 'tasks/_archive' }), 'reserved-directory', /reserved directory/)
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: 'tasks/not-dated' }), 'invalid-input', /YYYY-MM-DD/)
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: join(outside, 'other') }), 'outside-context')
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: active.taskDir }), 'not-found', /already archived/)
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: 'feature' }), 'not-found', /already archived/)

    // .gitignore excludes ignored directories from reference scans while honoring `!` negations; batched audit handles multiple placeholders.
    writeFileSync(join(root, '.gitignore'), 'ignored-out/\n/root-only/\nnotes.md\n!docs/notes.md\n', 'utf8')
    mkdirSync(join(root, 'ignored-out'), { recursive: true })
    mkdirSync(join(root, 'root-only'), { recursive: true })
    mkdirSync(join(root, 'sub', 'root-only'), { recursive: true })
    mkdirSync(join(root, 'docs', 'reignored'), { recursive: true })
    mkdirSync(join(root, 'glob-dir'), { recursive: true })
    const stubTwo = await svc.executeRecords({ action: 'create', slug: 'second-stub', date: '2026-12-24' })
    assert.ok(stubTwo.action === 'create')
    writeFileSync(join(root, 'ignored-out', 'noise.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'root-only', 'noise.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'sub', 'root-only', 'hit.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'notes.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'docs', 'notes.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'docs', 'reignored', '.gitignore'), 'notes.md\n', 'utf8')
    writeFileSync(join(root, 'docs', 'reignored', 'notes.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    const dryStubTwo = await svc.executeRecords({ action: 'archive', task: stubTwo.name, forcePlaceholder: true, dryRun: true })
    assert.ok(dryStubTwo.action === 'archive')
    assert.deepEqual(dryStubTwo.externalReferences, [
      { file: 'docs/notes.md', line: 1 },
      { file: 'sub/root-only/hit.md', line: 1 },
    ])
    // Wildcard negation conservatively retains candidate Markdown files inside ignored directories.
    writeFileSync(join(root, '.gitignore'), 'glob-dir/\n!glob-dir/*.md\n', 'utf8')
    writeFileSync(join(root, 'glob-dir', 'kept.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    const dryGlob = await svc.executeRecords({ action: 'archive', task: stubTwo.name, forcePlaceholder: true, dryRun: true })
    assert.ok(dryGlob.action === 'archive')
    assert.ok(dryGlob.externalReferences.some(ref => ref.file === 'glob-dir/kept.md'))
    const multiAudit = await svc.executeRecords({ action: 'audit' })
    assert.ok(multiAudit.action === 'audit' && multiAudit.placeholders.length === 2)
    assert.equal(multiAudit.placeholders.find(p => p.name === stubTwo.name)?.assessment.discardProtected, true)
  }, 'fbcc-node-out-'))
})

test('record summaries and lifecycle operations never follow linked READMEs', async () => {
  await withEnabledTemp(async root => withTemp(async outside => {
    const svc = createContextContinuationService({ rootDir: root })
    const external = join(outside, 'README.md')
    const text = '# External\n- Status: placeholder\n'
    writeFileSync(external, text)
    for (const task of ['tasks/2026-12-28-first', 'archive/tasks/2026/2026-12-28-second']) {
      mkdirSync(join(root, task), { recursive: true })
      writeFileSync(join(root, task, RECORD_METADATA_FILE), JSON.stringify({ version: 1, title: 'Local', stage: 'draft' }))
      symlinkSync(external, join(root, task, 'README.md'))
    }
    const listed = await svc.executeRecords({ action: 'list', scope: 'all' })
    assert.ok(listed.action === 'list')
    assert.equal(listed.records.length, 2)
    for (const row of listed.records) {
      assert.equal(row.title, 'Local')
      assert.equal(row.readmePath, undefined)
      const action = row.state === 'active' ? 'archive' : 'restore'
      await assertErrorAsync(() => svc.executeRecords({ action, task: row.taskDir, establish: true }), 'invalid-input', /README\.md/)
      assert.equal(metadata(root, row.taskDir).stage, 'draft')
    }
    assert.equal(readFileSync(external, 'utf8'), text)
  }))
})

test('archive rejects linked buckets before deleting scratch or promoting a placeholder', async () => {
  await withEnabledTemp(async root => withTemp(async outside => {
    const svc = createContextContinuationService({ rootDir: root })
    const created = await svc.executeRecords({ action: 'create', slug: 'draft', date: '2026-12-28', placeholder: true })
    assert.ok(created.action === 'create')
    mkdirSync(join(root, created.taskDir, 'scratch'))
    const scratch = join(root, created.taskDir, 'scratch', 'pending')
    writeFileSync(scratch, 'pending')
    mkdirSync(join(root, 'archive/tasks'), { recursive: true })
    symlinkSync(outside, join(root, 'archive/tasks/2026'), 'dir')
    await assertErrorAsync(() => svc.executeRecords({
      action: 'archive', task: created.name, establish: true, dropScratch: true,
    }), 'outside-context')
    assert.equal(metadata(root, created.taskDir).stage, 'draft')
    assert.equal(readFileSync(scratch, 'utf8'), 'pending')
    assert.ok(!existsSync(join(outside, created.name)))
  }))
})

test('archive rechecks the selected record after the asynchronous reference scan', async () => {
  await withEnabledTemp(async root => withTemp(async outside => {
    const svc = createContextContinuationService({ rootDir: root })
    const created = await svc.executeRecords({ action: 'create', slug: 'late-link', date: '2026-12-28' })
    assert.ok(created.action === 'create')
    const task = join(root, created.taskDir)
    mkdirSync(join(outside, 'scratch'))
    writeFileSync(join(outside, 'scratch', 'note'), 'untouched')
    writeFileSync(join(outside, 'README.md'), '# External')
    const pending = svc.executeRecords({ action: 'archive', task: created.name, dropScratch: true })
    rmSync(task, { recursive: true })
    symlinkSync(outside, task, 'dir')
    await assertErrorAsync(() => pending, 'outside-context')
    assert.equal(readFileSync(join(outside, 'scratch', 'note'), 'utf8'), 'untouched')
  }))
})

test('arbitrary contextDir, disk-verified markdown extract/handoff, symlink containment, and parsers', async () => {
  await withEnabledTemp(async (root) => withTemp(async (externalBase) => {
    const nestedSvc = createContextContinuationService({ rootDir: root, contextDir: 'docs/context', archiveRootDir: 'old' })
    const nested = await nestedSvc.executeRecords({ action: 'create', slug: 'nested-demo', date: '2026-12-24' })
    assert.ok(nested.action === 'create')
    mkdirSync(join(root, 'docs', 'guides'), { recursive: true })
    mkdirSync(join(root, 'src', 'feature'), { recursive: true })
    writeFileSync(
      join(root, 'docs', 'guides', 'overview.md'),
      '[r](../context/2026-12-24-nested-demo/README.md)\nold/docs/context/2026-12-24-nested-demo/README.md\ndocs/context/2026-12-24-nested-demo-other/README.md\n',
      'utf8',
    )
    writeFileSync(join(root, 'src', 'feature', 'NOTES.md'), '[t](../../docs/context/2026-12-24-nested-demo/)\n', 'utf8')
    writeFileSync(join(root, 'docs', 'guides', 'ref.md'), '[r]: ../context/2026-12-24-nested-demo/README.md\n', 'utf8')
    const nestedArc = await nestedSvc.executeRecords({ action: 'archive', task: nested.name })
    assert.ok(nestedArc.action === 'archive')
    assert.equal(nestedArc.destination, 'old/docs/context/2026/2026-12-24-nested-demo')
    assert.deepEqual(nestedArc.externalReferences, [
      { file: 'docs/guides/overview.md', line: 1 },
      { file: 'docs/guides/ref.md', line: 1 },
      { file: 'src/feature/NOTES.md', line: 1 },
    ])

    const externalCtx = join(externalBase, 'shared-context')
    const extPaths = resolveContextPaths({ rootDir: root, contextDir: externalCtx })
    assert.equal(extPaths.insideRoot, false)
    assert.equal(extPaths.archiveBaseAbs, join(externalBase, 'archive', 'shared-context'))

    const extSvc = createContextContinuationService({ rootDir: root, contextDir: externalCtx, locale: 'en' })
    const ext = await extSvc.executeRecords({ action: 'create', slug: 'ext-work', date: '2026-12-24' })
    assert.ok(ext.action === 'create')
    writeFileSync(join(externalCtx, ext.name, '100%-coverage.md'), '# 100%\n', 'utf8')
    writeFileSync(join(externalBase, 'secret.txt'), 'secret', 'utf8')
    symlinkSync(join(externalBase, 'secret.txt'), join(externalCtx, ext.name, 'escape.md'))
    writeFileSync(join(root, 'README.md'), `[ext](${join(externalCtx, ext.name, 'README.md')})\n`, 'utf8')

    const extList = await extSvc.executeRecords({ action: 'list' })
    assert.ok(extList.action === 'list')
    assert.deepEqual(extList.records[0]!.files, ['README.md', '100%-coverage.md'])

    // Disk-verified markdown extract/handoff upgrades bare dir and filters escaping symlinks + regular file '/'.
    const markdown = [
      `[bare](${join(externalCtx, ext.name)})`,
      `[pct](${join(externalCtx, ext.name, '100%25-coverage.md')})`,
      `[esc](${join(externalCtx, ext.name, 'escape.md')})`,
      `[bad-dir](${join(externalCtx, ext.name, 'README.md/')})`,
    ].join(' ')
    const verified = extSvc.extractLinks({ markdown })
    assert.deepEqual(verified.targets.map(t => ({ kind: t.kind, label: t.label })), [
      { kind: 'directory', label: `${ext.name}/` },
      { kind: 'file', label: '100%-coverage.md' },
    ])
    assert.deepEqual(extSvc.prepareHandoff({ source: { kind: 'markdown', markdown } }).targets, verified.targets)
    assert.deepEqual(
      extSvc.prepareHandoff({ source: { kind: 'paths', paths: [join(externalCtx, ext.name, '100%-coverage.md')] } }).targets.map(t => t.label),
      ['100%-coverage.md'],
    )
    assert.deepEqual(
      extSvc.extractLinks({ markdown, verifyOnDisk: false }).targets.map(t => ({ kind: t.kind, label: t.label })),
      [
        { kind: 'file', label: ext.name },
        { kind: 'file', label: '100%-coverage.md' },
        { kind: 'file', label: 'escape.md' },
        { kind: 'directory', label: 'README.md/' },
      ],
    )
    assert.deepEqual(
      extSvc.prepareHandoff({ source: { kind: 'task', task: 'ext-work' } }).targets,
      [{ kind: 'directory', path: `${externalCtx}/${ext.name}/`, subpath: `${ext.name}/`, label: `${ext.name}/`, mention: `@${externalCtx}/${ext.name}/` }],
    )
    assertError(() => extSvc.prepareHandoff({ source: { kind: 'paths', paths: [] } }), 'invalid-input')
    assertError(() => extSvc.prepareHandoff({ source: { kind: 'paths', paths: [join(externalBase, 'secret.txt')] } }), 'outside-context')
    assertError(() => extSvc.prepareHandoff({ source: { kind: 'paths', paths: [`${externalCtx}/`] } }), 'outside-context')
    assertError(() => extSvc.prepareHandoff({ source: { kind: 'paths', paths: [join(externalCtx, ext.name, 'escape.md')] } }), 'outside-context')
    assertError(() => extSvc.prepareHandoff({ source: { kind: 'paths', paths: [`${join(externalCtx, ext.name, 'README.md')}/`] } }), 'not-a-directory')

    const extArchived = await extSvc.executeRecords({ action: 'archive', task: ext.name })
    assert.ok(extArchived.action === 'archive' && extArchived.externalReferences.length === 1)
    assert.equal(existsSync(join(externalBase, 'archive', 'shared-context', '2026', ext.name, '100%-coverage.md')), true)

    mkdirSync(join(externalBase, 'external-task'), { recursive: true })
    writeFileSync(join(externalBase, 'external-task', 'README.md'), '# External\n', 'utf8')
    symlinkSync(join(externalBase, 'external-task'), join(externalCtx, '2026-12-24-symlinked'))
    await assertErrorAsync(() => extSvc.executeRecords({ action: 'establish', task: '2026-12-24-symlinked' }), 'not-found')
    await assertErrorAsync(() => extSvc.executeRecords({ action: 'archive', task: '2026-12-24-symlinked' }), 'not-found')
    assertError(() => extSvc.prepareHandoff({ source: { kind: 'task', task: '2026-12-24-symlinked' } }), 'not-found')

    const realRoot = join(root, 'real-ws')
    const linkRoot = join(root, 'link-ws')
    mkdirSync(realRoot, { recursive: true })
    symlinkSync(realRoot, linkRoot)
    symlinkSync(join(externalBase, 'secret.txt'), join(realRoot, 'escape.md'))
    assert.equal(isPathWithinRoots(join(realRoot, 'nested', 'new.md'), [linkRoot]), true)
    assert.equal(isPathWithinRoots(linkRoot, [realRoot]), true)
    assert.equal(isPathWithinRoots(join(root, 'real-ws-other', 'file.md'), [realRoot]), false)
    assert.equal(isPathWithinRoots(join(realRoot, 'escape.md'), [realRoot]), false)
    assert.equal(isPathWithinRoots(realRoot, []), false)

    // Untrusted JSON parser boundaries.
    assert.equal(parseContextRecordsArgs({ action: 'create', slug: 'x', templatePath: '/tmp/t.md' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'create', slug: 'x', templatePath: '/tmp/t.md' }, { allowTemplatePath: true }).ok, true)
    assert.equal(parseContextRecordsArgs({ action: 'list', templatePath: '/tmp/t.md' }, { allowTemplatePath: true }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', contextDir: 'other' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', archiveRootDir: 'old' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'create', slug: 'x', requireTemplate: false }).ok, false)
    assert.equal('requireTemplate' in CONTEXT_RECORDS_PARAMETERS_SCHEMA.properties, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', dropScratch: true }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'archive', task: 'x', limit: 5 }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'establish', task: 'x', slug: 'y' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'audit', task: 'x' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', limit: 5 }).ok, true)
    assert.equal(parseContextRecordsArgs({ action: 'list', limit: 0 }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', limit: 101 }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', limit: 1.5 }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', limit: '5' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', offset: -1 }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', offset: '0' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', query: 'x' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', limit: 5 }, { allowWindow: false }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', offset: 1 }, { allowWindow: false }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'search' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'search', query: '   ' }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'search', query: 'ok', includeDeadbeef: true }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'search', query: 'ok', scope: 'active', includeDeadbeef: true }, { allowIncludeDeadbeef: true }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'search', query: 'ok', includeDeadbeef: true }, { allowIncludeDeadbeef: true }).ok, true)
    assert.equal(parseContextRecordsArgs({ action: 'search', query: 'ok', limit: 10, offset: 2 }).ok, true)
    assert.equal(parseContextRecordsArgs({ action: 'search', query: 'ok', limit: 10 }, { allowWindow: false }).ok, false)
    const explicitForce = parseContextRecordsArgs({ action: 'archive', task: 'x', forcePlaceholder: true })
    assert.ok(explicitForce.ok && explicitForce.value.action === 'archive' && explicitForce.value.forcePlaceholder === true)
    const legacyKey = parseContextRecordsArgs({ action: 'archive', task: 'x', longerThanUsualDeadbeef: true })
    assert.ok(!legacyKey.ok && legacyKey.code === 'invalid-input')
    const unknownKey = parseContextRecordsArgs({ action: 'list', extraFlag: true })
    assert.ok(!unknownKey.ok && unknownKey.code === 'invalid-input')
    assert.equal(parseHandoffArgs({ task: 'a', paths: ['b'] }).ok, false)
    assert.equal(parseHandoffArgs({ markdown: 'x' }, { allowedSources: ['task', 'paths'] }).ok, false)
    assert.equal(parseHandoffArgs({ paths: 'a\nb' }).ok, false)
    assert.equal(parseHandoffArgs({ paths: 'a\nb' }, { allowDelimitedPathsString: true }).ok, true)
    assert.equal(parseHandoffArgs({ task: 'a', openingTemplate: 42 }).ok, false)
  }, 'fbcc-ext-'))
})

test('workspace config file caches by mtime/size, stays when emptied, reports invalid content, and layers precedence', async () => {
  await withTemp(async (root) => {
    const file = workspaceContextConfigPath(root)
    assert.deepEqual(readWorkspaceContextConfig(root), {})

    // Invalid content is reported on every read, for every operation, and names the file.
    mkdirSync(join(root, '.kanon'), { recursive: true })
    const broken = createContextContinuationService({ rootDir: root })
    for (const [content, reason] of [
      ['', /JSON/],
      ['{not json', /JSON/],
      ['[]', /must be a JSON object/],
      ['{"contextDir":"/abs"}', /"contextDir"/],
      ['{"contextDirr":"notes"}', /"contextDirr"/],
      ['{"contextDir":"notes","archiveRootDir":"notes/old"}', /cannot resolve inside/],
    ] as const) {
      writeFileSync(file, content, 'utf8')
      for (const attempt of [() => readWorkspaceContextConfig(root), () => readWorkspaceContextConfig(root), () => broken.getPrompt()]) {
        assertError(attempt, 'invalid-input', reason)
      }
      await assertErrorAsync(() => broken.executeRecords({ action: 'create', slug: 'lost' }), 'invalid-input', /Cannot use .*fbcc\.json: /)
    }
    assert.ok(!existsSync(join(root, 'tasks')))

    // Rejects invalid writes without modifying file.
    assertError(() => writeWorkspaceContextConfig(root, { prompt: { mode: 'disabled' } } as never), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { contextDir: '/abs/path' }), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { contextDir: 'notes\\sub' }), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { contextDir: 'notes\t' }), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { opening: { mode: 'builtin', extra: 1 } } as never), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { archiveRootDir: '/abs/archive' }), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { contextDir: 'notes', archiveRootDir: 'notes/old' }), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { contextDir: 'archive/tasks', archiveRootDir: 'archive' }), 'invalid-input')
    assertError(() => writeWorkspaceContextConfig(root, { contextDir: 'archive' }), 'invalid-input')
    assertError(() => resolveContextPaths({ rootDir: root, contextDir: 'notes', archiveRootDir: 'notes/old' }), 'invalid-input')
    assertError(() => resolveContextPaths({ rootDir: root, contextDir: 'archive/tasks', archiveRootDir: 'archive' }), 'invalid-input')
    assertError(() => resolveContextPaths({ rootDir: root, contextDir: 'archive' }), 'invalid-input')

    // Rejects oversized files and invalid UTF-8 bytes.
    writeFileSync(file, JSON.stringify({ opening: { mode: 'custom', template: 'x'.repeat(65 * 1024) } }), 'utf8')
    assertError(() => readWorkspaceContextConfig(root), 'invalid-input', /exceeds 65536 bytes/)
    assertError(
      () => writeWorkspaceContextConfig(root, { opening: { mode: 'custom', template: 'x'.repeat(65 * 1024) } }),
      'invalid-input',
      /exceeds 65536 bytes/,
    )
    writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]))
    assertError(() => readWorkspaceContextConfig(root), 'invalid-input')

    // Direct reads/writes reject symlinked .kanon/ directories and symlinked fbcc.json files.
    await withTemp(async (outside) => {
      const targetFile = join(outside, 'fbcc.json')
      writeFileSync(targetFile, '{}\n', 'utf8')
      const symFileRoot = join(outside, 'sym-file')
      mkdirSync(join(symFileRoot, '.kanon'), { recursive: true })
      symlinkSync(targetFile, join(symFileRoot, '.kanon', 'fbcc.json'))
      assertError(() => readWorkspaceContextConfig(symFileRoot), 'invalid-input', /regular file/)
      assertError(() => writeWorkspaceContextConfig(symFileRoot, {}), 'invalid-input', /regular file/)
      await assertErrorAsync(() => initWorkspaceContext({ rootDir: symFileRoot }), 'invalid-input', /regular file/)

      const symDirRoot = join(outside, 'sym-dir')
      mkdirSync(symDirRoot, { recursive: true })
      symlinkSync(outside, join(symDirRoot, '.kanon'))
      assertError(() => readWorkspaceContextConfig(symDirRoot), 'invalid-input', /real directory/)
      assertError(() => writeWorkspaceContextConfig(symDirRoot, {}), 'invalid-input', /real directory/)
      await assertErrorAsync(() => initWorkspaceContext({ rootDir: symDirRoot }), 'invalid-input', /real directory/)
    }, 'fbcc-sym-cfg-')

    // Valid write creates canonical JSON, updates cache, and layers over global defaults.
    const written = writeWorkspaceContextConfig(root, {
      contextDir: './records/',
      archiveRootDir: './history/',
      placeholderByDefault: true,
      requireTemplate: true,
      opening: { mode: 'custom', template: 'Continue from {{dir}}/' },
    })
    assert.deepEqual(written, {
      contextDir: 'records',
      archiveRootDir: 'history',
      placeholderByDefault: true,
      requireTemplate: true,
      opening: { mode: 'custom', template: 'Continue from {{dir}}/' },
    })
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object), [
      'contextDir',
      'archiveRootDir',
      'placeholderByDefault',
      'requireTemplate',
      'opening',
    ])

    const svc = createContextContinuationService({
      rootDir: root,
      contextDir: 'global-dir',
      archiveRootDir: 'global-archive',
      placeholderByDefault: false,
      prompt: { mode: 'custom', template: 'Global prompt for {{dir}}' },
      opening: { mode: 'disabled' },
    })
    const promptRes = svc.getPrompt()
    assert.equal(promptRes.contextDir, 'records')
    assert.equal(promptRes.placeholderByDefault, true)
    assert.ok(promptRes.prompt.includes('Global prompt for records') && promptRes.prompt.includes('placeholder: false'))

    // Workspace requireTemplate blocks create without template; explicit override wins.
    await assertErrorAsync(() => svc.executeRecords({ action: 'create', slug: 'no-tpl', date: '2026-12-25' }), 'missing-template')
    const explicit = await svc.executeRecords(
      { action: 'create', slug: 'ok', date: '2026-12-25', placeholder: false },
      { contextDir: 'override-dir', archiveRootDir: 'override-arc', requireTemplate: false },
    )
    assert.ok(explicit.action === 'create' && explicit.contextDir === 'override-dir' && !explicit.hasPlaceholder)
    const archivedExplicit = await svc.executeRecords(
      { action: 'archive', task: 'ok' },
      { contextDir: 'override-dir', archiveRootDir: 'override-arc' },
    )
    assert.ok(archivedExplicit.action === 'archive' && archivedExplicit.destination === 'override-arc/override-dir/2026/2026-12-25-ok')

    // Workspace archiveRootDir governs list, archive, and archived-task handoff.
    const wsCreated = await svc.executeRecords(
      { action: 'create', slug: 'ws-arc', date: '2026-12-25', placeholder: false },
      { requireTemplate: false },
    )
    assert.ok(wsCreated.action === 'create')
    const wsArchived = await svc.executeRecords({ action: 'archive', task: 'ws-arc' })
    assert.ok(wsArchived.action === 'archive' && wsArchived.destination === 'history/records/2026/2026-12-25-ws-arc')
    const wsList = await svc.executeRecords({ action: 'list', scope: 'archived' })
    assert.ok(wsList.action === 'list' && wsList.archiveDir === 'history/records' && wsList.records.length === 1)
    const wsHandoff = svc.prepareHandoff({ source: { kind: 'task', task: 'ws-arc' } })
    assert.equal(wsHandoff.targets[0]?.path, `${join(root, 'history', 'records', '2026', '2026-12-25-ws-arc')}/`)

    const effective = resolveEffectiveContextConfig({
      rootDir: root,
      global: { contextDir: 'global-dir', archiveRootDir: 'global-archive', placeholderByDefault: false },
      overrides: { contextDir: 'cli-dir', archiveRootDir: 'cli-arc' },
    })
    assert.equal(effective.contextDir, 'cli-dir')
    assert.equal(effective.archiveRootDir, 'cli-arc')
    assert.equal(effective.placeholderByDefault, true)
    assert.equal(effective.requireTemplate, true)
    assert.deepEqual(effective.opening, { mode: 'custom', template: 'Continue from {{dir}}/' })

    // A hand edit replaces the cached config, whether it is valid or not. Repositories cannot inject a prompt.
    writeFileSync(file, JSON.stringify({ contextDir: 'notes', placeholderByDefault: false }), 'utf8')
    assert.deepEqual(readWorkspaceContextConfig(root), { contextDir: 'notes', placeholderByDefault: false })
    writeFileSync(file, JSON.stringify({ contextDir: 'notes', prompt: { mode: 'disabled' } }), 'utf8')
    assertError(() => readWorkspaceContextConfig(root), 'invalid-input', /"prompt"/)

    // Clearing all overrides keeps the file, which marks the workspace as opted in.
    assert.deepEqual(writeWorkspaceContextConfig(root, {}), {})
    assert.equal(readFileSync(file, 'utf8'), '{}\n')
    assert.deepEqual(readWorkspaceContextConfig(root), {})
  }, 'fbcc-ws-cfg-')
})

test('the public surface leaves an interface nothing to rebuild a call from', () => {
  // Before adding an export here, check that the rule behind it cannot live in the service instead.
  assert.deepEqual(Object.keys(publicNode).sort(), [
    'CONTEXT_RECORDS_PARAMETERS_SCHEMA',
    'CONTEXT_RECORDS_RESULT_SCHEMAS',
    'CONTEXT_RECORDS_TOOL_DESCRIPTION',
    'ContextContinuationError',
    'createContextContinuationService',
    'formatContextResult',
    'httpStatusForContextErrorCode',
    'initWorkspaceContext',
    'isContextContinuationError',
    'isPathWithinRoots',
    'parseContextRecordsArgs',
    'parseHandoffArgs',
    'toContextContinuationError',
    'uninitWorkspaceContext',
    'writeActionOf',
  ])
})

test('write permission is asked once per real write, for exactly the folders the call uses', async () => {
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root })
    const asked: RecordWriteRequest[] = []
    let allow = true
    const run = (args: Record<string, unknown>) => {
      const parsed = parseContextRecordsArgs(args)
      assert.ok(parsed.ok)
      return svc.executeRecords(parsed.value, undefined, {
        authorizeWrite: (request) => {
          asked.push(request)
          if (!allow) throw new ContextContinuationError('write-denied', 'no')
        },
      })
    }
    const tasks = join(root, 'tasks')
    const both = [tasks, join(root, 'archive', 'tasks')]

    allow = false
    await assertErrorAsync(() => run({ action: 'create', slug: 'a', date: '2026-12-31' }), 'write-denied')
    assert.ok(!existsSync(tasks))
    allow = true
    await run({ action: 'create', slug: 'a', date: '2026-12-31', placeholder: true })
    await run({ action: 'establish', task: 'a' })
    await run({ action: 'archive', task: 'a' })
    await run({ action: 'restore', task: 'a' })
    assert.deepEqual(asked, [
      { action: 'create', directories: [tasks] },
      { action: 'create', directories: [tasks] },
      { action: 'establish', directories: [tasks] },
      { action: 'archive', directories: both },
      { action: 'restore', directories: both },
    ])
    for (const args of [
      { action: 'list' }, { action: 'search', query: 'a' }, { action: 'audit' },
      { action: 'create', slug: 'b', dryRun: true }, { action: 'archive', task: 'a', dryRun: true },
    ]) await run(args)
    assert.equal(asked.length, 5)
  }, 'fbcc-authorize-')
})

test('every action returns what its result schema describes', async () => {
  const problems = (node: ResultSchemaNode, value: unknown, at: string): string[] => {
    switch (node.type) {
      case 'string':
        return typeof value === 'string' && (node.const === undefined || value === node.const) && (node.enum?.includes(value) ?? true) ? [] : [at]
      case 'integer':
        return Number.isSafeInteger(value) ? [] : [at]
      case 'boolean':
        return typeof value === 'boolean' && (node.const === undefined || value === node.const) ? [] : [at]
      case 'array':
        return Array.isArray(value) ? value.flatMap((item, i) => problems(node.items, item, `${at}[${i}]`)) : [at]
      case 'object': {
        if (typeof value !== 'object' || value === null) return [at]
        // Results leave as JSON, where an undefined field is an absent one.
        const fields = Object.entries(value).filter(([, item]) => item !== undefined)
        return [
          ...node.required.filter(key => !fields.some(([name]) => name === key)).map(key => `${at}.${key} missing`),
          ...fields.flatMap(([key, item]) => {
            const child = node.properties[key]
            return child === undefined ? [`${at}.${key} undescribed`] : problems(child, item, `${at}.${key}`)
          }),
        ]
      }
    }
  }
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root, activeWarningThreshold: 1 })
    const check = async (args: Parameters<typeof svc.executeRecords>[0], overrides?: { unbounded: boolean }) => {
      const result = await svc.executeRecords(args, overrides)
      const matching = CONTEXT_RECORDS_RESULT_SCHEMAS.filter(schema => problems(schema, result, args.action).length === 0)
      const named = CONTEXT_RECORDS_RESULT_SCHEMAS.find(schema => (schema.properties.action as { const?: string }).const === args.action)!
      assert.deepEqual(problems(named, result, args.action), [])
      assert.equal(matching.length, 1)
      return result
    }
    await check({ action: 'create', slug: 'one', date: '2026-12-31', placeholder: true })
    await check({ action: 'create', slug: 'two', date: '2026-12-31' })
    const draft = join(root, 'tasks', '2026-12-31-one')
    for (let i = 0; i < 40; i += 1) writeFileSync(join(draft, `f${i}.md`), 'needle\n', 'utf8')
    for (let i = 0; i < 18; i += 1) {
      mkdirSync(join(draft, `d${i}`, 'node_modules'), { recursive: true })
      writeFileSync(join(draft, `d${i}`, 'node_modules', 'x.js'), '', 'utf8')
    }
    mkdirSync(join(draft, 'scratch'))
    writeFileSync(join(draft, 'scratch', 'tmp'), '', 'utf8')
    writeFileSync(join(root, 'NOTES.md'), '[one](tasks/2026-12-31-one/)\n', 'utf8')

    const listed = await check({ action: 'list', limit: 1 }) as Extract<ContextRecordsExecutionResult, { action: 'list' }>
    assert.ok(listed.activeWarning !== undefined && listed.nextOffset === 1)
    await check({ action: 'list' }, { unbounded: true })
    await check({ action: 'search', query: 'needle' })
    const audited = await check({ action: 'audit' }) as Extract<ContextRecordsExecutionResult, { action: 'audit' }>
    assert.equal(audited.placeholders[0]?.assessment.extraFilesTruncated, true)
    await check({ action: 'establish', task: 'one' })
    const archived = await check({ action: 'archive', task: 'one', dropScratch: true }) as Extract<ContextRecordsExecutionResult, { action: 'archive' }>
    assert.ok(archived.externalReferences.length === 1 && archived.droppedScratchEntries.length === 1)
    await check({ action: 'list', scope: 'archived' })
    await check({ action: 'restore', task: 'one' })
  }, 'fbcc-schema-')
})

test('a host describes, enables, disables, and changes the workspace explicitly', async () => {
  await withTemp(async (rawRoot) => {
    const root = realpathSync(rawRoot)
    const below = join(root, 'docs')
    mkdirSync(below)
    const rootSvc = createContextContinuationService({ rootDir: root, placeholderByDefault: true, confineToWorkspace: true, surface: 'ui' })
    const belowSvc = createContextContinuationService({ rootDir: below, placeholderByDefault: true, confineToWorkspace: true, surface: 'ui' })

    // Disabled workspace works for describeWorkspace and UI list without touching disk.
    assert.deepEqual(rootSvc.describeWorkspace(), {
      rootDir: root,
      enabled: false,
      workspaceConfig: {},
      effective: { contextDir: 'tasks', archiveRootDir: 'archive', placeholderByDefault: true, requireTemplate: false, opening: { mode: 'builtin' } },
    })
    assert.equal(rootSvc.getPrompt().enabled, false)
    assert.deepEqual(await rootSvc.executeRecords({ action: 'list' }), {
      ok: true,
      action: 'list',
      workspace: root,
      contextDir: 'tasks',
      archiveDir: 'archive/tasks',
      scope: 'active',
      includeDeadbeef: false,
      counts: { active: 0, archivedFormal: 0, archivedDeadbeef: 0 },
      total: 0,
      offset: 0,
      records: [],
    })
    assert.equal(existsSync(join(root, 'tasks')), false)
    await assertErrorAsync(() => rootSvc.executeRecords({ action: 'create', slug: 'blocked' }), 'not-found', /not enabled/)
    await assertErrorAsync(() => rootSvc.executeRecords({ action: 'audit' }), 'not-found', /not enabled/)
    await assertErrorAsync(() => rootSvc.executeRecords({ action: 'search', query: 'x' }), 'not-found', /not enabled/)
    await assertErrorAsync(() => rootSvc.previewRecord({ task: 'tasks/2026-12-31-none' }), 'not-found', /not enabled/)
    assertError(() => rootSvc.prepareHandoff({ source: { kind: 'task', task: 'none' } }), 'not-found', /not enabled/)
    await assertErrorAsync(() => rootSvc.configureWorkspace({ contextDir: 'notes' }), 'not-found', /not enabled/)
    assert.equal((await rootSvc.disableWorkspace()).enabled, false)

    await rootSvc.enableWorkspace()
    assert.equal(rootSvc.getPrompt().enabled, true)
    assert.equal(belowSvc.getPrompt().enabled, false)
    assert.deepEqual(belowSvc.describeWorkspace(), {
      rootDir: below,
      enabled: false,
      workspaceConfig: {},
      effective: { contextDir: 'tasks', archiveRootDir: 'archive', placeholderByDefault: true, requireTemplate: false, opening: { mode: 'builtin' } },
    })

    // Unenabled subdirectories cannot mutate the parent workspace.
    await assertErrorAsync(() => belowSvc.configureWorkspace({ contextDir: 'notes' }), 'not-found', /not enabled/)
    assert.equal((await belowSvc.disableWorkspace()).enabled, false)

    const changed = await rootSvc.configureWorkspace({ contextDir: 'notes', requireTemplate: false })
    assert.deepEqual(changed.workspaceConfig, { contextDir: 'notes', requireTemplate: false })

    // Neither a new folder, a reset, nor disable may leave existing records behind.
    await rootSvc.executeRecords({ action: 'create', slug: 'kept', date: '2026-12-31' })
    for (const patch of [{ contextDir: 'other' }, null]) {
      await assertErrorAsync(() => rootSvc.configureWorkspace(patch), 'already-exists', /Move notes\/ \(1 active\) to /)
    }
    await assertErrorAsync(() => rootSvc.disableWorkspace(), 'already-exists', /Move notes\/ \(1 active\) to /)
    assert.deepEqual(readWorkspaceContextConfig(root), changed.workspaceConfig)
    renameSync(join(root, 'notes'), join(root, 'tasks'))
    // The files moved, so clearing the setting no longer hides anything.
    assert.deepEqual((await rootSvc.configureWorkspace(null)).workspaceConfig, {})

    // Enabling a child creates an independent workspace; disabling it disables only the child.
    const enabledChild = await belowSvc.enableWorkspace({ contained: true })
    assert.equal(enabledChild.rootDir, below)
    assert.equal(enabledChild.enabled, true)
    assert.deepEqual(enabledChild.workspaceConfig, CONTAINED_LAYOUT)
    const disabledChild = await belowSvc.disableWorkspace()
    assert.equal(disabledChild.rootDir, below)
    assert.equal(disabledChild.enabled, false)

    // Confined services reject symlinked .kanon/ directories on enable/disable/configure.
    await withTemp(async (outside) => {
      const evil = join(root, 'evil')
      mkdirSync(evil)
      symlinkSync(outside, join(evil, '.kanon'))
      const evilSvc = createContextContinuationService({ rootDir: evil, confineToWorkspace: true })
      await assertErrorAsync(() => evilSvc.enableWorkspace(), 'outside-context')
      await assertErrorAsync(() => evilSvc.disableWorkspace(), 'outside-context')
      await assertErrorAsync(() => evilSvc.configureWorkspace({}), 'outside-context')
    }, 'fbcc-confine-')

    // Without a directory only the prompt works, with global settings.
    const nowhere = createContextContinuationService({ placeholderByDefault: true })
    assert.equal(nowhere.getPrompt().contextDir, 'tasks')
    assert.equal(nowhere.getPrompt().enabled, false)
    await assertErrorAsync(() => nowhere.executeRecords({ action: 'list' }), 'invalid-input', /No directory/)
  }, 'fbcc-describe-')
})

test('workspace checks only the given directory directly, never walks upward, and rejects unequipped directories', async () => {
  const outer = mkdtempSync(join(tmpdir(), 'fbcc-locate-'))
  try {
    const inner = join(outer, 'apps', 'inner')
    const deep = join(inner, 'src', 'deep')
    const plain = join(outer, 'apps', 'plain')
    mkdirSync(deep, { recursive: true })
    mkdirSync(plain)
    // Before opting in, locateWorkspace reports enabled: false and resolveWorkspaceRoot throws.
    assert.deepEqual(locateWorkspace(deep), { rootDir: deep, enabled: false })
    assertError(() => resolveWorkspaceRoot(deep), 'not-found', /not enabled/)
    assertError(() => resolveWorkspaceRoot(outer, 'apps/inner'), 'not-found', /not enabled/)

    await initWorkspaceContext({ rootDir: outer })
    assert.deepEqual(locateWorkspace(outer), { rootDir: outer, enabled: true })
    assert.deepEqual(locateWorkspace(deep), { rootDir: deep, enabled: false })
    assert.deepEqual(locateWorkspace(plain), { rootDir: plain, enabled: false })
    assertError(() => resolveWorkspaceRoot(deep), 'not-found', /not enabled/)
    await initWorkspaceContext({ rootDir: inner, patch: { contextDir: 'notes' } })

    const svc = createContextContinuationService({ rootDir: outer })
    const created = await svc.executeRecords({ action: 'create', slug: 'nested', date: '2026-12-31', workspace: inner })
    assert.ok(created.action === 'create' && created.workspace === inner)
    assert.ok(existsSync(join(inner, created.readmePath)) && !existsSync(join(outer, 'tasks')))
    for (const [workspace, expected] of [[undefined, outer], [inner, inner]] as const) {
      const listed = await svc.executeRecords({ action: 'list', ...(workspace !== undefined ? { workspace } : {}) })
      assert.ok(listed.action === 'list' && listed.workspace === expected && listed.total === (expected === inner ? 1 : 0))
    }
    for (const badWorkspace of [plain, deep, join(inner, created.readmePath)]) {
      await assertErrorAsync(() => svc.executeRecords({ action: 'list', workspace: badWorkspace }), 'not-found', /not enabled/)
    }
    await assertErrorAsync(() => svc.executeRecords({ action: 'create', slug: 'typo', workspace: 'apps/iner' }), 'not-found', /does not exist/)
    assert.ok(!existsSync(join(outer, 'tasks')))

    // Non-UI tool calls in an unequipped subdirectory fail without falling back to the parent.
    const deepSvc = createContextContinuationService({ rootDir: deep })
    assert.equal(deepSvc.getPrompt().enabled, false)
    assertError(() => deepSvc.getPrompt({ workspace: deep }), 'not-found', /not enabled/)
    await assertErrorAsync(() => deepSvc.executeRecords({ action: 'list' }), 'not-found', /not enabled/)
    assert.equal(createContextContinuationService({ rootDir: inner }).getPrompt().contextDir, 'notes')
    const innerHandoff = createContextContinuationService({ rootDir: inner }).prepareHandoff({
      source: { kind: 'task', task: 'nested' },
      opening: { mode: 'custom', template: 'Resume {{dir}}/' },
    })
    assert.equal(innerHandoff.contextDir, 'notes')
    assert.equal(innerHandoff.openingText, 'Resume notes/')

    // A locked root is used as is and rejects workspace.
    const locked = createContextContinuationService({ rootDir: outer, lockRoot: true })
    const lockedList = await locked.executeRecords({ action: 'list' })
    assert.ok(lockedList.action === 'list' && lockedList.workspace === outer)
    await assertErrorAsync(() => locked.executeRecords({ action: 'list', workspace: inner }), 'invalid-input', /locked/)
    assert.equal(parseContextRecordsArgs({ action: 'list', workspace: inner }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', workspace: inner }, { allowWorkspace: true }).ok, true)

    // Tool surface rejects unequipped root; extractLinks still works without .kanon/fbcc.json.
    const plainSvc = createContextContinuationService({ rootDir: plain, surface: 'tool' })
    await assertErrorAsync(() => plainSvc.executeRecords({ action: 'list' }), 'not-found', /not enabled/)
    assert.deepEqual(plainSvc.extractLinks({ markdown: '[a](tasks/2026-12-31-a/)' }).targets.length, 1)
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})

test('uninitWorkspaceContext validates config, preserves sibling .kanon entries, and removes empty .kanon cleanly', async () => {
  await withTemp(async (base) => {
    const dir = join(base, 'proj')
    mkdirSync(dir, { recursive: true })

    const noop = await uninitWorkspaceContext({ rootDir: dir })
    assert.deepEqual(noop, { ok: true, action: 'uninit', status: 'unchanged', configPath: '.kanon/fbcc.json', dryRun: false })
    assert.equal(formatContextResult(noop).text, 'Unchanged .kanon/fbcc.json')

    // Shared .kanon/ with sibling entries (agents/, repositories.json) and no fbcc.json is simply disabled.
    mkdirSync(join(dir, '.kanon', 'agents'), { recursive: true })
    writeFileSync(join(dir, '.kanon', 'agents', 'selection.json'), '{}\n', 'utf8')
    writeFileSync(join(dir, '.kanon', 'repositories.json'), '{}\n', 'utf8')
    const sharedNoop = await uninitWorkspaceContext({ rootDir: dir })
    assert.deepEqual(sharedNoop, { ok: true, action: 'uninit', status: 'unchanged', configPath: '.kanon/fbcc.json', dryRun: false })
    assert.equal(createContextContinuationService({ rootDir: dir }).describeWorkspace().enabled, false)

    // Missing fbcc.json beside contained .kanon/tasks/ throws instead of guessing.
    mkdirSync(join(dir, '.kanon', 'tasks'), { recursive: true })
    await assertErrorAsync(() => uninitWorkspaceContext({ rootDir: dir }), 'not-found', /Run "fbcc init --contained"/)
    rmSync(join(dir, '.kanon', 'tasks'), { recursive: true })

    // Invalid fbcc.json is refused without deletion.
    await initWorkspaceContext({ rootDir: dir })
    writeFileSync(workspaceContextConfigPath(dir), '{broken', 'utf8')
    await assertErrorAsync(() => uninitWorkspaceContext({ rootDir: dir }), 'invalid-input', /\.kanon\/fbcc\.json/)
    assert.equal(existsSync(workspaceContextConfigPath(dir)), true)

    // Records in a custom directory are protected when removing local config.
    writeWorkspaceContextConfig(dir, { contextDir: 'notes' })
    const svc = createContextContinuationService({ rootDir: dir })
    await svc.executeRecords({ action: 'create', slug: 'keep', date: '2026-12-31' })
    await assertErrorAsync(() => uninitWorkspaceContext({ rootDir: dir }), 'already-exists', /Move notes\/ \(1 active\) to tasks\//)

    // Stray files, nested config.json, or symlinks inside .kanon/tasks/ block removal.
    rmSync(join(dir, 'notes'), { recursive: true })
    mkdirSync(join(dir, '.kanon', 'tasks', 'nested'), { recursive: true })
    writeFileSync(join(dir, '.kanon', 'tasks', 'nested', 'config.json'), '{}', 'utf8')
    await assertErrorAsync(() => uninitWorkspaceContext({ rootDir: dir }), 'already-exists', /\.kanon\/tasks\//)
    rmSync(join(dir, '.kanon', 'tasks', 'nested', 'config.json'))
    const outside = join(base, 'outside.txt')
    writeFileSync(outside, 'x', 'utf8')
    symlinkSync(outside, join(dir, '.kanon', 'tasks', 'link'))
    await assertErrorAsync(() => uninitWorkspaceContext({ rootDir: dir }), 'already-exists', /\.kanon\/tasks\//)
    rmSync(join(dir, '.kanon', 'tasks', 'link'))

    // Empty subdirectories and .DS_Store files are allowed; sibling .kanon entries stay intact.
    writeFileSync(join(dir, '.kanon', '.DS_Store'), '', 'utf8')
    writeFileSync(join(dir, '.kanon', 'tasks', '.DS_Store'), '', 'utf8')
    const dry = await uninitWorkspaceContext({ rootDir: dir, dryRun: true })
    assert.deepEqual(dry, { ok: true, action: 'uninit', status: 'removed', configPath: '.kanon/fbcc.json', dryRun: true })
    assert.equal(formatContextResult(dry).text, '[dry-run] Removed .kanon/fbcc.json')
    assert.equal(existsSync(workspaceContextConfigPath(dir)), true)

    const removedShared = await uninitWorkspaceContext({ rootDir: dir })
    assert.deepEqual(removedShared, { ok: true, action: 'uninit', status: 'removed', configPath: '.kanon/fbcc.json', dryRun: false })
    assert.equal(formatContextResult(removedShared).text, 'Removed .kanon/fbcc.json')
    assert.equal(existsSync(workspaceContextConfigPath(dir)), false)
    assert.equal(existsSync(join(dir, '.kanon', 'tasks')), false)
    assert.equal(existsSync(join(dir, '.kanon', 'repositories.json')), true)
    assert.equal(existsSync(join(dir, '.kanon', 'agents', 'selection.json')), true)

    // When no sibling entries remain inside .kanon/, uninit removes .kanon/ completely.
    const solo = join(base, 'solo')
    mkdirSync(solo, { recursive: true })
    await initWorkspaceContext({ rootDir: solo, patch: CONTAINED_LAYOUT })
    writeFileSync(join(solo, '.kanon', '.DS_Store'), '', 'utf8')
    const removedSolo = await uninitWorkspaceContext({ rootDir: solo })
    assert.deepEqual(removedSolo, { ok: true, action: 'uninit', status: 'removed', configPath: '.kanon/fbcc.json', dryRun: false })
    assert.equal(existsSync(join(solo, '.kanon')), false)
  }, 'fbcc-uninit-')
})

test('a .kanon folder with contained directories that lost fbcc.json is reported with the command that restores it', async () => {
  const outer = mkdtempSync(join(tmpdir(), 'fbcc-lost-config-'))
  try {
    const inner = join(outer, 'inner')
    mkdirSync(join(inner, 'src'), { recursive: true })
    await initWorkspaceContext({ rootDir: outer })
    await initWorkspaceContext({ rootDir: inner, patch: CONTAINED_LAYOUT })
    const svc = createContextContinuationService({ rootDir: inner })
    await svc.executeRecords({ action: 'create', slug: 'kept', date: '2026-12-31' })
    rmSync(join(inner, '.kanon', 'fbcc.json'))

    // Neither the default folder nor the healthy workspace above is used instead.
    const locked = createContextContinuationService({ rootDir: inner, lockRoot: true })
    const hint = new RegExp(`Run "fbcc init --contained" in ${inner} to restore it`)
    for (const target of [svc, locked]) {
      await assertErrorAsync(() => target.executeRecords({ action: 'create', slug: 'lost' }), 'not-found', hint)
    }
    assert.ok(!existsSync(join(inner, 'tasks')) && !existsSync(join(outer, 'tasks')))

    await initWorkspaceContext({ rootDir: inner, patch: CONTAINED_LAYOUT })
    const restored = await svc.executeRecords({ action: 'list' })
    assert.ok(restored.action === 'list' && restored.workspace === inner && restored.total === 1)

    // Without contained directories inside .kanon/, removing fbcc.json simply disables FBCC.
    rmSync(join(outer, '.kanon', 'fbcc.json'))
    assert.equal(createContextContinuationService({ rootDir: outer }).describeWorkspace().enabled, false)
    assertError(() => resolveWorkspaceRoot(outer), 'not-found', /\.kanon\/fbcc\.json not found/)
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})

test('init creates, updates and re-runs without touching unrelated keys, and never overwrites an invalid file', async () => {
  await withTemp(async (root) => {
    const file = workspaceContextConfigPath(root)
    const preview = await initWorkspaceContext({ rootDir: root, dryRun: true })
    assert.deepEqual([preview.status, preview.contextDir, preview.archiveDir], ['created', 'tasks', 'archive/tasks'])
    assert.equal(existsSync(file), false)

    assert.equal((await initWorkspaceContext({ rootDir: root })).status, 'created')
    assert.equal(readFileSync(file, 'utf8'), '{}\n')
    assert.equal((await initWorkspaceContext({ rootDir: root })).status, 'unchanged')

    assert.equal((await initWorkspaceContext({ rootDir: root, patch: { placeholderByDefault: true } })).status, 'updated')
    const moved = await initWorkspaceContext({ rootDir: root, patch: { contextDir: 'notes' } })
    assert.deepEqual(moved.config, { contextDir: 'notes', placeholderByDefault: true })
    assert.deepEqual(readWorkspaceContextConfig(root), moved.config)

    for (const invalid of ['{not json', '{"contextDir":"/abs"}', '{"unknown":1}']) {
      writeFileSync(file, invalid, 'utf8')
      await assertErrorAsync(() => initWorkspaceContext({ rootDir: root }), 'invalid-input', /\.kanon\/fbcc\.json/)
      assert.equal(readFileSync(file, 'utf8'), invalid)
    }
  }, 'fbcc-init-')
})

test('init refuses to hide existing records, then keeps the full lifecycle inside .kanon once they are moved', async () => {
  await withTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root })
    for (const [slug, rel] of [['open', 'tasks/2026-12-31-open'], ['done', 'archive/tasks/2026/2026-12-31-done']] as const) {
      const dir = join(root, rel)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, RECORD_METADATA_FILE), JSON.stringify({ version: 1, title: slug, stage: 'established' }))
      writeFileSync(join(dir, 'README.md'), `# ${slug}\n`, 'utf8')
    }
    const contain = () => initWorkspaceContext({ rootDir: root, patch: CONTAINED_LAYOUT })
    await assertErrorAsync(contain, 'already-exists', /tasks\/ \(1 active\) to \.kanon\/tasks\/ and archive\/tasks\/ \(1 archived\) to \.kanon\/archive\/tasks\//)
    assert.equal(existsSync(join(root, '.kanon')), false)

    mkdirSync(join(root, '.kanon', 'archive'), { recursive: true })
    renameSync(join(root, 'tasks'), join(root, '.kanon', 'tasks'))
    renameSync(join(root, 'archive', 'tasks'), join(root, '.kanon', 'archive', 'tasks'))
    assert.equal((await contain()).archiveDir, '.kanon/archive/tasks')

    const listed = await svc.executeRecords({ action: 'list', scope: 'all' })
    assert.ok(listed.action === 'list')
    assert.deepEqual(listed.records.map(record => record.taskDir), [
      '.kanon/tasks/2026-12-31-open',
      '.kanon/archive/tasks/2026/2026-12-31-done',
    ])
    const found = await svc.executeRecords({ action: 'search', query: 'open' })
    assert.ok(found.action === 'search' && found.total === 1)
    const links = svc.extractLinks({ markdown: '- [record](.kanon/tasks/2026-12-31-open/)' })
    assert.equal(links.targets[0]?.path, `${join(root, '.kanon', 'tasks', '2026-12-31-open')}/`)

    writeFileSync(join(root, 'NOTES.md'), 'See .kanon/tasks/2026-12-31-open and .kanon/archive/tasks/2026/2026-12-31-done.\n', 'utf8')
    const archived = await svc.executeRecords({ action: 'archive', task: '.kanon/tasks/2026-12-31-open' })
    assert.ok(archived.action === 'archive')
    assert.equal(archived.destination, '.kanon/archive/tasks/2026/2026-12-31-open')
    assert.deepEqual(archived.externalReferences, [{ file: 'NOTES.md', line: 1 }])
    const restored = await svc.executeRecords({ action: 'restore', task: 'done' })
    assert.ok(restored.action === 'restore' && restored.destination === '.kanon/tasks/2026-12-31-done')
  }, 'fbcc-contained-')
})

test('list structural cues, archived handoff read-only opening, archived limit, cross-date slug guard, and nested .gitignore scan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-phase2-'))
  try {
    enableRoot(root)
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks', locale: 'en' })
    const first = await svc.executeRecords({ action: 'create', slug: 'roadmap', title: 'Roadmap V1', date: '2026-12-20' })
    assert.ok(first.action === 'create')
    writeFileSync(join(root, first.taskDir, 'notes.md'), '# Notes\n', 'utf8')
    writeFileSync(join(root, first.taskDir, 'a.md'), '# A\n', 'utf8')
    writeFileSync(join(root, first.taskDir, 'b.md'), '# B\n', 'utf8')

    // Cross-date duplicate active slug is rejected.
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'create', slug: 'roadmap', date: '2026-12-26' }),
      'already-exists',
      /Active task with slug "roadmap" already exists/,
    )

    // Nested sub-repo .gitignore rules exclude ignored files/dirs without leaking parent anyDepth ignores across .git.
    // Nested .kanon/fbcc.json workspaces are skipped entirely.
    writeFileSync(join(root, '.gitignore'), 'root-skip/\n', 'utf8')
    mkdirSync(join(root, 'root-skip'), { recursive: true })
    writeFileSync(join(root, 'root-skip', 'ignored.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    mkdirSync(join(root, 'packages', 'pkg-a', '.git'), { recursive: true })
    mkdirSync(join(root, 'packages', 'pkg-a', 'lib'), { recursive: true })
    mkdirSync(join(root, 'packages', 'pkg-a', 'root-skip'), { recursive: true })
    mkdirSync(join(root, 'packages', 'pkg-a', 'cache-md'), { recursive: true })
    writeFileSync(join(root, 'packages', 'pkg-a', '.gitignore'), '/lib/\ncache-md/\n/AGENTS.local.md\n', 'utf8')
    writeFileSync(join(root, 'packages', 'pkg-a', 'lib', 'gen.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'packages', 'pkg-a', 'AGENTS.local.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'packages', 'pkg-a', 'cache-md', 'tmp.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'packages', 'pkg-a', 'root-skip', 'hit-a.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    mkdirSync(join(root, 'packages', 'pkg-b', 'cache-md'), { recursive: true })
    writeFileSync(join(root, 'packages', 'pkg-b', 'cache-md', 'hit-b.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    mkdirSync(join(root, 'packages', 'other-git', '.git'), { recursive: true })
    writeFileSync(join(root, 'packages', 'other-git', 'hit.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    mkdirSync(join(root, 'packages', 'other-jj', '.jj'), { recursive: true })
    writeFileSync(join(root, 'packages', 'other-jj', 'hit.md'), `tasks/${first.name}/README.md\n`, 'utf8')
    await initWorkspaceContext({ rootDir: join(root, 'packages', 'nested-fbcc') })
    writeFileSync(join(root, 'packages', 'nested-fbcc', 'hit.md'), `tasks/${first.name}/README.md\n`, 'utf8')

    const dryArchive = await svc.executeRecords({ action: 'archive', task: first.name, dryRun: true })
    assert.ok(dryArchive.action === 'archive')
    assert.deepEqual(dryArchive.externalReferences, [
      { file: 'packages/other-git/hit.md', line: 1 },
      { file: 'packages/other-jj/hit.md', line: 1 },
      { file: 'packages/pkg-a/root-skip/hit-a.md', line: 1 },
      { file: 'packages/pkg-b/cache-md/hit-b.md', line: 1 },
    ])

    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      () => svc.executeRecords({ action: 'audit' }, undefined, { signal: aborted.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
    await assert.rejects(
      () => svc.executeRecords({ action: 'list' }, undefined, { signal: aborted.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )

    // Archive first record, create a discarded deadbeef stub, and create more archived records for limit testing.
    const archivedFirst = await svc.executeRecords({ action: 'archive', task: first.name })
    assert.ok(archivedFirst.action === 'archive' && archivedFirst.bucket === 'formal')
    const deadStub = await svc.executeRecords({ action: 'create', slug: 'discarded', date: '2026-12-21', placeholder: true })
    assert.ok(deadStub.action === 'create')
    const archivedDead = await svc.executeRecords({ action: 'archive', task: deadStub.name })
    assert.ok(archivedDead.action === 'archive' && archivedDead.bucket === 'deadbeef')

    // List structural cues: active / archived / all (always omitting deadbeef/), capping file preview at 3.
    const listArchived = await svc.executeRecords({ action: 'list', scope: 'archived' })
    assert.ok(listArchived.action === 'list' && listArchived.archiveDir === 'archive/tasks' && listArchived.scope === 'archived')
    assert.deepEqual(listArchived.records.map(r => [r.name, r.state]), [[first.name, 'archived']])
    const archivedText = formatContextResult(listArchived).text
    assert.ok(archivedText.includes('archive/tasks/') && archivedText.includes('[archived') && archivedText.includes('files: a.md, b.md, notes.md'))
    assert.ok(!archivedText.includes('README.md, a.md'))

    // Reply extraction still rejects archive/tasks links; task handoff accepts formal archives using the unified opening.
    assert.deepEqual(svc.extractLinks({ markdown: `[arc](archive/tasks/2026/${first.name}/)` }).targets, [])
    const bySlug = svc.prepareHandoff({ source: { kind: 'task', task: 'roadmap' } })
    assert.equal(bySlug.targets[0]?.path, `${root}/archive/tasks/2026/${first.name}/`)
    assert.equal('archived' in bySlug, false)
    assert.ok(bySlug.openingText.includes('Read the referenced context above'))
    const byName = svc.prepareHandoff({ source: { kind: 'task', task: first.name } })
    assert.equal(byName.targets[0]?.subpath, `2026/${first.name}/`)
    const byPath = svc.prepareHandoff({ source: { kind: 'task', task: `archive/tasks/2026/${first.name}` } })
    assert.equal(byPath.targets[0]?.label, `${first.name}/`)
    assertError(() => svc.prepareHandoff({ source: { kind: 'task', task: 'discarded' } }), 'not-found')
    assertError(() => svc.prepareHandoff({ source: { kind: 'task', task: `archive/tasks/deadbeef/${deadStub.name}` } }), 'not-found')

    // Symlinked archive directory is rejected by handoff.
    const outsideDir = mkdtempSync(join(tmpdir(), 'fbcc-ext-arc-'))
    try {
      symlinkSync(outsideDir, join(root, 'archive', 'tasks', '2026', '2026-12-22-linked'))
      assertError(() => svc.prepareHandoff({ source: { kind: 'task', task: '2026-12-22-linked' } }), 'not-found')
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }

    // Creating the same slug on a new date succeeds once prior record is archived; active wins handoff lookup.
    const second = await svc.executeRecords({ action: 'create', slug: 'roadmap', title: 'Roadmap V2', date: '2026-12-26' })
    assert.ok(second.action === 'create')
    const listAll = await svc.executeRecords({ action: 'list', scope: 'all' })
    assert.ok(listAll.action === 'list')
    assert.deepEqual(listAll.records.map(r => [r.name, r.state]), [
      [second.name, 'active'],
      [first.name, 'archived'],
    ])
    const allText = formatContextResult(listAll).text
    assert.ok(allText.includes('active: tasks/, archive: archive/tasks/') && allText.includes(`- ${second.taskDir}`))
    const activeHandoff = svc.prepareHandoff({ source: { kind: 'task', task: 'roadmap' } })
    assert.equal(activeHandoff.targets[0]?.path, `${root}/tasks/${second.name}/`)
    assert.equal('archived' in activeHandoff, false)

    // Invalid list scope rejected cleanly.
    assert.equal(parseContextRecordsArgs({ action: 'list', scope: 'archived' }).ok, true)
    assert.equal(parseContextRecordsArgs({ action: 'list', scope: 'invalid' }).ok, false)

    // Ambiguous formal archived slugs are rejected after both are archived.
    await svc.executeRecords({ action: 'archive', task: second.name })
    assertError(() => svc.prepareHandoff({ source: { kind: 'task', task: 'roadmap' } }), 'invalid-input', /Ambiguous archived task slug/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('one-step archive promotion, symmetric restore, deadbeef listing, and concise list output', async () => {
  await withEnabledTemp(async (root) => withTemp(async (outside) => {
    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks', placeholderByDefault: true })

    assert.equal('includeDeadbeef' in CONTEXT_RECORDS_PARAMETERS_SCHEMA.properties, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', scope: 'archived', includeDeadbeef: true }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', scope: 'active', includeDeadbeef: true }, { allowIncludeDeadbeef: true }).ok, false)
    assert.equal(parseContextRecordsArgs({ action: 'list', scope: 'all', includeDeadbeef: true }, { allowIncludeDeadbeef: true }).ok, true)
    assert.equal(parseContextRecordsArgs({ action: 'archive', task: 'x', establish: true, forcePlaceholder: true }).ok, false)

    const light = await svc.executeRecords({ action: 'create', slug: 'tiny-idea', title: '小想法', date: '2026-12-20' })
    const heavy = await svc.executeRecords({ action: 'create', slug: 'big-work', title: '大工作', date: '2026-12-21' })
    assert.ok(light.action === 'create' && heavy.action === 'create')
    writeFileSync(join(root, heavy.taskDir, 'notes.md'), '# Notes\n', 'utf8')

    // Attachments never change a draft’s stage.
    const activeList = await svc.executeRecords({ action: 'list' })
    assert.ok(activeList.action === 'list')
    const lightRow = activeList.records.find(r => r.name === light.name)!
    const heavyRow = activeList.records.find(r => r.name === heavy.name)!
    assert.ok(!('placeholderEstablished' in lightRow))
    assert.equal(heavyRow.hasPlaceholder, true)
    const activeText = formatContextResult(activeList).text
    const activeLines = activeText.split('\n')
    assert.equal(activeLines[2], `- ${heavy.name} [placeholder] — 大工作 (files: notes.md)`)
    assert.equal(activeLines[3], `- ${light.name} [placeholder] — 小想法`)
    assert.ok(!activeText.includes(`- tasks/${light.name}`))
    assert.ok(!activeText.includes('(files: README.md)'))

    // Archive rejects combine establish + forcePlaceholder; dryRun keeps placeholder; establish promotes & archives in one step.
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'archive', task: heavy.name, establish: true, forcePlaceholder: true }),
      'invalid-input',
    )
    const dryPromoted = await svc.executeRecords({ action: 'archive', task: heavy.name, establish: true, dryRun: true })
    assert.ok(dryPromoted.action === 'archive' && dryPromoted.bucket === 'formal' && dryPromoted.establishedPlaceholder)
    assert.equal(metadata(root, heavy.taskDir).stage, 'draft')

    const promotedArc = await svc.executeRecords({ action: 'archive', task: heavy.name, establish: true })
    assert.ok(promotedArc.action === 'archive' && promotedArc.bucket === 'formal' && promotedArc.establishedPlaceholder)
    assert.equal(promotedArc.destination, `archive/tasks/2026/${heavy.name}`)
    assert.equal(metadata(root, promotedArc.destination).stage, 'established')
    assert.equal(readFileSync(join(root, promotedArc.destination, 'README.md'), 'utf8'), '# 大工作\n\n## 完成标准\n')
    assert.equal(formatContextResult(promotedArc).text, `Workspace: ${root}\nArchived ${heavy.taskDir} -> ${promotedArc.destination}`)

    // Route light placeholder into deadbeef/.
    const deadArc = await svc.executeRecords({ action: 'archive', task: light.name })
    assert.ok(deadArc.action === 'archive' && deadArc.bucket === 'deadbeef')

    // list with includeDeadbeef distinguishes formal vs deadbeef buckets; default omits deadbeef.
    const defaultArchived = await svc.executeRecords({ action: 'list', scope: 'archived' })
    assert.ok(defaultArchived.action === 'list')
    assert.deepEqual(defaultArchived.records.map(r => [r.name, r.archiveBucket]), [[heavy.name, 'formal']])

    const withDeadbeef = await svc.executeRecords({ action: 'list', scope: 'all', includeDeadbeef: true })
    assert.ok(withDeadbeef.action === 'list')
    assert.deepEqual(withDeadbeef.records.map(r => [r.name, r.archiveBucket]), [
      [heavy.name, 'formal'],
      [light.name, 'deadbeef'],
    ])
    assert.ok(formatContextResult(withDeadbeef).text.includes('[deadbeef,'))

    // Restore formal archive with incoming reference warning and dryRun check.
    writeFileSync(join(root, 'INDEX.md'), `See archive/tasks/2026/${heavy.name}/README.md\n`, 'utf8')
    const dryRestore = await svc.executeRecords({ action: 'restore', task: 'big-work', dryRun: true })
    assert.ok(dryRestore.action === 'restore' && dryRestore.bucket === 'formal' && dryRestore.dryRun)
    assert.deepEqual(dryRestore.externalReferences, [{ file: 'INDEX.md', line: 1 }])
    assert.equal(existsSync(join(root, promotedArc.destination)), true)

    const restoredFormal = await svc.executeRecords({ action: 'restore', task: 'big-work' })
    assert.ok(restoredFormal.action === 'restore' && restoredFormal.destination === heavy.taskDir && !restoredFormal.establishedPlaceholder)
    assert.equal(existsSync(join(root, heavy.taskDir, 'notes.md')), true)
    assert.deepEqual(restoredFormal.externalReferences, [{ file: 'INDEX.md', line: 1 }])
    assert.ok(formatContextResult(restoredFormal).lines[1] === `Restored ${promotedArc.destination} -> ${heavy.taskDir}`)
    assert.ok(formatContextResult(restoredFormal).warnings[0]?.includes('INDEX.md:1'))

    // Restoring an already-active record fails with an actionable hint.
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'restore', task: heavy.name }),
      'not-found',
      /already active/,
    )
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'restore', task: 'big-work' }),
      'not-found',
      /already active/,
    )

    // Restore from deadbeef/ preserves placeholder by default, or promotes with establish: true.
    const restoredDead = await svc.executeRecords({ action: 'restore', task: deadArc.destination })
    assert.ok(restoredDead.action === 'restore' && restoredDead.bucket === 'deadbeef' && !restoredDead.establishedPlaceholder)
    assert.equal(metadata(root, light.taskDir).stage, 'draft')
    await svc.executeRecords({ action: 'archive', task: light.name })
    const restoredPromoted = await svc.executeRecords({ action: 'restore', task: 'tiny-idea', establish: true })
    assert.ok(restoredPromoted.action === 'restore' && restoredPromoted.bucket === 'deadbeef' && restoredPromoted.establishedPlaceholder)
    assert.equal(metadata(root, light.taskDir).stage, 'established')
    assert.equal(readFileSync(join(root, light.taskDir, 'README.md'), 'utf8'), '# 小想法\n\n## 完成标准\n')

    // Collision guards: exact active name and cross-date active same slug.
    const dupArchive = join(root, 'archive', 'tasks', '2026', light.name)
    mkdirSync(dupArchive, { recursive: true })
    writeFileSync(join(dupArchive, 'README.md'), '# Dup\n', 'utf8')
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'restore', task: `archive/tasks/2026/${light.name}` }),
      'already-exists',
      /Active task directory already exists/,
    )
    const oldSameSlug = join(root, 'archive', 'tasks', '2025', '2025-12-01-tiny-idea')
    mkdirSync(oldSameSlug, { recursive: true })
    writeFileSync(join(oldSameSlug, 'README.md'), '# Old\n', 'utf8')
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'restore', task: '2025-12-01-tiny-idea' }),
      'already-exists',
      /Active task with slug "tiny-idea" already exists/,
    )

    // Outside-archive path, missing README, reserved dir, symlinked archive dir, and ambiguous slug are rejected.
    await assertErrorAsync(() => svc.executeRecords({ action: 'restore', task: join(outside, 'other') }), 'outside-context')
    await assertErrorAsync(() => svc.executeRecords({ action: 'restore', task: '_template' }), 'reserved-directory')
    const noReadme = join(root, 'archive', 'tasks', '2025', '2025-11-01-empty')
    mkdirSync(noReadme, { recursive: true })
    await assertErrorAsync(() => svc.executeRecords({ action: 'restore', task: '2025-11-01-empty' }), 'invalid-input', /missing README\.md/)
    const extTarget = join(outside, 'ext-arc')
    mkdirSync(extTarget, { recursive: true })
    writeFileSync(join(extTarget, 'README.md'), '# Ext\n', 'utf8')
    symlinkSync(extTarget, join(root, 'archive', 'tasks', '2025', '2025-11-02-symlink'))
    await assertErrorAsync(() => svc.executeRecords({ action: 'restore', task: '2025-11-02-symlink' }), 'not-found')

    const ambigOne = join(root, 'archive', 'tasks', '2024', '2024-01-01-same')
    const ambigTwo = join(root, 'archive', 'tasks', '2025', '2025-01-01-same')
    mkdirSync(ambigOne, { recursive: true })
    mkdirSync(ambigTwo, { recursive: true })
    writeFileSync(join(ambigOne, 'README.md'), '# One\n', 'utf8')
    writeFileSync(join(ambigTwo, 'README.md'), '# Two\n', 'utf8')
    await assertErrorAsync(() => svc.executeRecords({ action: 'restore', task: 'same' }), 'invalid-input', /Ambiguous archived task slug/)
  }, 'fbcc-restore-out-'))
})

test('archive preserves scratch files written after initial emptiness check', async () => {
  const root = enableRoot(mkdtempSync(join(tmpdir(), 'fbcc-race-')))
  try {
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks' })
    const created = await svc.executeRecords({ action: 'create', date: '2026-12-26', slug: 'race-probe', placeholder: false })
    assert.ok(created.action === 'create')
    const scratchDir = join(root, 'tasks', created.name, 'scratch')
    mkdirSync(scratchDir, { recursive: true })
    const draftPath = join(scratchDir, 'draft.txt')

    const pending = svc.executeRecords({ action: 'archive', task: created.name })
    writeFileSync(draftPath, 'written during reference scan', 'utf8')

    await assertErrorAsync(
      () => pending,
      'scratch-not-empty',
      /draft\.txt/,
    )
    assert.equal(existsSync(draftPath), true)
    assert.equal(readFileSync(draftPath, 'utf8'), 'written during reference scan')
    assert.equal(existsSync(join(root, 'tasks', created.name, 'README.md')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive with dropScratch removes and reports files present at deletion time', async () => {
  const root = enableRoot(mkdtempSync(join(tmpdir(), 'fbcc-drop-race-')))
  try {
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks' })
    const created = await svc.executeRecords({ action: 'create', date: '2026-12-26', slug: 'drop-probe', placeholder: false })
    assert.ok(created.action === 'create')
    const scratchDir = join(root, 'tasks', created.name, 'scratch')
    mkdirSync(scratchDir, { recursive: true })
    const draftPath = join(scratchDir, 'late.txt')

    const pending = svc.executeRecords({ action: 'archive', task: created.name, dropScratch: true })
    writeFileSync(draftPath, 'dropped explicitly', 'utf8')

    const archived = await pending
    assert.ok(archived.action === 'archive')
    assert.deepEqual(archived.droppedScratchEntries, ['late.txt'])
    assert.equal(existsSync(join(root, archived.destination, 'scratch')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractLinks and prepareHandoff preserve trailing spaces in POSIX filenames and do not trim into siblings', async () => {
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks' })
    const created = await svc.executeRecords({ action: 'create', date: '2026-12-26', slug: 'trailing-space', placeholder: false })
    assert.ok(created.action === 'create')
    const recDir = join(root, created.taskDir)
    writeFileSync(join(recDir, 'note'), 'without trailing space\n', 'utf8')
    mkdirSync(join(recDir, 'sub'), { recursive: true })

    const missingTrailing = svc.extractLinks({ markdown: `[note](${created.taskDir}/note%20)` })
    assert.deepEqual(missingTrailing.targets, [{
      kind: 'file',
      path: `${recDir}/note `,
      subpath: `${created.name}/note `,
      label: 'note ',
      mention: `@"${recDir}/note "`,
    }])
    assert.deepEqual(
      svc.prepareHandoff({ source: { kind: 'paths', paths: [join(recDir, 'note ')] } }).targets,
      missingTrailing.targets,
    )

    // A filename consisting of a space under a directory must not be trimmed into a trailing-slash directory match.
    assert.deepEqual(
      svc.prepareHandoff({ source: { kind: 'paths', paths: [join(recDir, 'sub', ' ')] } }).targets,
      [{
        kind: 'file',
        path: `${recDir}/sub/ `,
        subpath: `${created.name}/sub/ `,
        label: ' ',
        mention: `@"${recDir}/sub/ "`,
      }],
    )

    let supportsTrailingSpace = false
    const spacedPath = join(recDir, 'spaced ')
    try {
      writeFileSync(spacedPath, 'with trailing space\n', 'utf8')
      supportsTrailingSpace = existsSync(spacedPath)
    } catch {
      supportsTrailingSpace = false
    }
    if (supportsTrailingSpace) {
      const expected = [{
        kind: 'file' as const,
        path: `${recDir}/spaced `,
        subpath: `${created.name}/spaced `,
        label: 'spaced ',
        mention: `@"${recDir}/spaced "`,
      }]
      assert.deepEqual(svc.extractLinks({ markdown: `[spaced](${created.taskDir}/spaced%20)` }).targets, expected)
      assert.deepEqual(svc.prepareHandoff({ source: { kind: 'paths', paths: [spacedPath] } }).targets, expected)
    }
  }, 'fbcc-space-')
})

test('listRecords bounds durable file summaries, skips nested VCS repos, preserves placeholder detection, and reports counts', async () => {
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks', placeholderByDefault: true })
    const nested = await svc.executeRecords({ action: 'create', slug: 'nested-repos', date: '2026-12-28' })
    const many = await svc.executeRecords({ action: 'create', slug: 'many-files', date: '2026-12-28', placeholder: false })
    const archivedFormal = await svc.executeRecords({ action: 'create', slug: 'old-formal', date: '2026-12-20', placeholder: false })
    const archivedDead = await svc.executeRecords({ action: 'create', slug: 'old-dead', date: '2026-12-21', placeholder: true })
    assert.ok(nested.action === 'create' && many.action === 'create' && archivedFormal.action === 'create' && archivedDead.action === 'create')

    // Populate nested git worktree, bare *.git repo, node_modules, and deep subtree inside a placeholder record.
    mkdirSync(join(root, nested.taskDir, 'out', 'cloned', '.git'), { recursive: true })
    writeFileSync(join(root, nested.taskDir, 'out', 'cloned', 'index.ts'), 'export {}\n', 'utf8')
    mkdirSync(join(root, nested.taskDir, 'out', 'bare.git', 'objects', 'ab'), { recursive: true })
    writeFileSync(join(root, nested.taskDir, 'out', 'bare.git', 'objects', 'ab', 'cdef'), 'blob\n', 'utf8')
    mkdirSync(join(root, nested.taskDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, nested.taskDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n', 'utf8')
    mkdirSync(join(root, nested.taskDir, 'a', 'b', 'c'), { recursive: true })
    writeFileSync(join(root, nested.taskDir, 'a', 'b', 'c', 'deep.md'), '# deep\n', 'utf8')

    // Create 45 regular files under docs/ plus a top-level plan.md to verify BFS shallow-first ordering.
    writeFileSync(join(root, many.taskDir, 'plan.md'), '# Plan\n', 'utf8')
    mkdirSync(join(root, many.taskDir, 'docs'), { recursive: true })
    for (let i = 0; i < 45; i += 1) {
      writeFileSync(join(root, many.taskDir, 'docs', `f-${String(i).padStart(2, '0')}.md`), `# ${i}\n`, 'utf8')
    }

    // Create > 16 skipped non-empty subdirs to test omittedDirsTruncated.
    const manyDirs = await svc.executeRecords({ action: 'create', slug: 'many-dirs', date: '2026-12-28', placeholder: false })
    assert.ok(manyDirs.action === 'create')
    for (let i = 0; i < 18; i += 1) {
      const dir = join(root, manyDirs.taskDir, `repo-${String(i).padStart(2, '0')}.git`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    }

    // Record missing README.md but containing an extra file.
    const noReadmeDir = join(root, 'tasks', '2026-12-28-no-readme')
    mkdirSync(noReadmeDir, { recursive: true })
    writeFileSync(join(noReadmeDir, RECORD_METADATA_FILE), JSON.stringify({ version: 1, title: 'Notes', stage: 'established' }))
    writeFileSync(join(noReadmeDir, 'notes.md'), '# Notes\n', 'utf8')

    // Record with English placeholder status and > 5 extra files for extraFilesTruncated + flag dedup.
    const enStub = await svc.executeRecords({ action: 'create', slug: 'en-stub', date: '2026-12-28', placeholder: true })
    assert.ok(enStub.action === 'create')
    const enHeavy = await svc.executeRecords({ action: 'create', slug: 'en-heavy', date: '2026-12-28', placeholder: true })
    assert.ok(enHeavy.action === 'create')
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(root, enHeavy.taskDir, `e-${i}.md`), `# ${i}\n`, 'utf8')
    }

    await svc.executeRecords({ action: 'archive', task: archivedFormal.name })
    await svc.executeRecords({ action: 'archive', task: archivedDead.name })

    const activeList = await svc.executeRecords({ action: 'list', scope: 'active' })
    assert.ok(activeList.action === 'list')
    assert.equal(activeList.includeDeadbeef, false)
    assert.deepEqual(activeList.counts, { active: 6, archivedFormal: 1, archivedDeadbeef: 1 })
    const nestedRow = activeList.records.find(r => r.name === nested.name)!
    assert.deepEqual(nestedRow.files, ['README.md'])
    assert.deepEqual(nestedRow.omittedDirs, ['a/b/c/', 'node_modules/', 'out/bare.git/', 'out/cloned/'])
    assert.equal(nestedRow.omittedDirsTruncated, undefined)
    assert.equal(nestedRow.hasPlaceholder, true)
    const manyRow = activeList.records.find(r => r.name === many.name)!
    assert.equal(manyRow.files.length, 32)
    assert.equal(manyRow.files[0], 'README.md')
    assert.ok(manyRow.files.includes('plan.md'), 'BFS must retain top-level plan.md before deeper files')
    assert.equal(manyRow.omittedFiles, 15)
    const manyDirsRow = activeList.records.find(r => r.name === manyDirs.name)!
    assert.equal(manyDirsRow.omittedDirs?.length, 16)
    assert.equal(manyDirsRow.omittedDirsTruncated, true)

    const activeText = formatContextResult(activeList).text
    assert.ok(activeText.includes(`- ${many.name} — many-files (files: docs/f-00.md, docs/f-01.md, docs/f-02.md, +43 more)`), activeText)
    assert.ok(activeText.includes(`- ${nested.name} [placeholder] — nested-repos (omitted subdirs: a/b/c/, node_modules/, out/bare.git/, +1 more)`), activeText)
    assert.ok(activeText.includes(`- ${manyDirs.name} — many-dirs (omitted subdirs: repo-00.git/, repo-01.git/, repo-02.git/, +13+ more)`), activeText)
    assert.ok(activeText.includes('- 2026-12-28-no-readme — Notes (no README.md; files: notes.md)'), activeText)
    assert.ok(activeText.includes(`- ${enStub.name} [placeholder] — en-stub`), activeText)
    assert.ok(!activeText.includes('[placeholder, placeholder]'), activeText)
    assert.ok(activeText.includes(`- ${enHeavy.name} [placeholder] — en-heavy`), activeText)

    // Plain archive still rejects the nested-repo placeholder because skipped non-empty subdirs count as extra content.
    await assertErrorAsync(() => svc.executeRecords({ action: 'archive', task: nested.name }), 'discard-protected', /out\/cloned\/|out\/bare\.git\//)
    // Heavy placeholder with > 5 extra files reports truncation accurately rather than "6: ..., +1 more".
    await assertErrorAsync(
      () => svc.executeRecords({ action: 'archive', task: enHeavy.name }),
      'discard-protected',
      /extra files present \(more than 5, first 5: e-0\.md, e-1\.md, e-2\.md, e-3\.md, e-4\.md\)/,
    )
    const auditRes = await svc.executeRecords({ action: 'audit' })
    assert.ok(auditRes.action === 'audit')
    const heavyAudit = auditRes.placeholders.find(p => p.name === enHeavy.name)!
    assert.equal(heavyAudit.assessment.extraFilesTruncated, true)
    assert.equal(heavyAudit.assessment.extraFiles.length, 5)

    // Empty-state and footer disclosures for omitted deadbeef/ and formal archives.
    const archivedList = await svc.executeRecords({ action: 'list', scope: 'archived' })
    assert.ok(archivedList.action === 'list')
    assert.equal(archivedList.includeDeadbeef, false)
    assert.deepEqual(archivedList.counts, { active: 6, archivedFormal: 1, archivedDeadbeef: 1 })
    assert.deepEqual(archivedList.records.map(r => r.name), [archivedFormal.name])
    assert.ok(formatContextResult(archivedList).text.includes('(1 discarded placeholder record(s) in archive/tasks/deadbeef/ omitted)'))

    const allList = await svc.executeRecords({ action: 'list', scope: 'all', includeDeadbeef: true })
    assert.ok(allList.action === 'list')
    assert.equal(allList.includeDeadbeef, true)
    assert.deepEqual(allList.counts, { active: 6, archivedFormal: 1, archivedDeadbeef: 1 })
    assert.equal(allList.records.length, 8)
    assert.ok(!formatContextResult(allList).text.includes('deadbeef/ omitted'))

    // Empty handoff returns exitCode 1 with warning message.
    const emptyHandoff = svc.prepareHandoff({ source: { kind: 'markdown', markdown: 'no context links here' } })
    const emptyHandoffOut = formatContextResult(emptyHandoff)
    assert.equal(emptyHandoffOut.exitCode, 1)
    assert.deepEqual(emptyHandoffOut.lines, [])
    assert.match(emptyHandoffOut.warnings[0]!, /No matching context links found under tasks\//)

    // Empty scope='active' discloses formal archives; empty scope='archived' discloses omitted deadbeef/.
    const emptyRoot = enableRoot(mkdtempSync(join(tmpdir(), 'fbcc-empty-disclose-')))
    try {
      const emptySvc = createContextContinuationService({ rootDir: emptyRoot, contextDir: 'tasks', placeholderByDefault: true })
      const onlyDead = await emptySvc.executeRecords({ action: 'create', slug: 'only-dead', date: '2026-12-28' })
      assert.ok(onlyDead.action === 'create')
      await emptySvc.executeRecords({ action: 'archive', task: onlyDead.name })
      assert.match(
        formatContextResult(await emptySvc.executeRecords({ action: 'list', scope: 'archived' })).text,
        /No formal archived context records under archive\/tasks\/ \(1 discarded placeholder record\(s\) in archive\/tasks\/deadbeef\/ omitted\)\./,
      )
      assert.match(
        formatContextResult(await emptySvc.executeRecords({ action: 'list', scope: 'all' })).text,
        /No active or formal archived context records under tasks\/ or archive\/tasks\/ \(1 discarded placeholder record\(s\) in archive\/tasks\/deadbeef\/ omitted\)\./,
      )
      const onlyFormal = await emptySvc.executeRecords({ action: 'create', slug: 'only-formal', date: '2026-12-28', placeholder: false })
      assert.ok(onlyFormal.action === 'create')
      await emptySvc.executeRecords({ action: 'archive', task: onlyFormal.name })
      assert.match(
        formatContextResult(await emptySvc.executeRecords({ action: 'list', scope: 'active' })).text,
        /No active context records under tasks\/ \(1 formal archived record\(s\) under archive\/tasks\/; use scope "archived" to list\)\./,
      )
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true })
    }
  }, 'fbcc-bounded-list-')
})

test('list and search enumerate each record root and archive bucket once per request', async (t) => {
  await withEnabledTemp(async (root) => {
    const active = join(root, 'tasks')
    const archive = join(root, 'archive', 'tasks')
    const dirs = [active, archive, join(archive, '2026'), join(archive, 'deadbeef')]
    for (const dir of dirs) mkdirSync(dir, { recursive: true })
    const svc = createContextContinuationService({ rootDir: root })
    const reads = t.mock.method(fs, 'readdir')
    syncBuiltinESMExports()
    try {
      for (const args of [{ action: 'list', scope: 'all' }, { action: 'search', query: 'term' }] as const) {
        reads.mock.resetCalls()
        await svc.executeRecords(args)
        const paths = reads.mock.calls.map(call => call.arguments[0])
        for (const dir of dirs) {
          assert.equal(paths.filter(path => path === dir).length, 1, `${args.action}: ${dir}`)
        }
      }
    } finally {
      reads.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('list uses newest-first sliding windows, countRecords ignores malformed year bucket entries, and search ranks hits safely', async () => {
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root, contextDir: 'tasks' })
    const names: string[] = []
    for (let i = 1; i <= 25; i += 1) {
      const day = String(i).padStart(2, '0')
      const created = await svc.executeRecords({
        action: 'create',
        slug: `item-${day}`,
        title: `Record ${day}`,
        date: `2026-12-${day}`,
      })
      assert.ok(created.action === 'create')
      names.push(created.name)
    }

    // Add malformed entries inside archive/tasks/2026/ that must not inflate countRecords.
    mkdirSync(join(root, 'archive', 'tasks', '2026', 'not-a-record'), { recursive: true })
    mkdirSync(join(root, 'archive', 'tasks', '2026', '2025-01-01-wrong-year'), { recursive: true })

    // Default limit=20 returns newest 20 items descending.
    const page1 = await svc.executeRecords({ action: 'list' })
    assert.ok(page1.action === 'list')
    assert.equal(page1.total, 25)
    assert.equal(page1.offset, 0)
    assert.equal(page1.limit, 20)
    assert.equal(page1.nextOffset, 20)
    assert.deepEqual(page1.records.map(r => r.name), [...names].reverse().slice(0, 20))
    assert.deepEqual(page1.counts, { active: 25, archivedFormal: 0, archivedDeadbeef: 0 })
    assert.match(formatContextResult(page1).text, /\(showing 1-20 of 25; pass offset: 20 for older records\)/)

    // Sliding window via offset=20 returns oldest 5 items.
    const page2 = await svc.executeRecords({ action: 'list', offset: 20 })
    assert.ok(page2.action === 'list')
    assert.equal(page2.nextOffset, undefined)
    assert.deepEqual(page2.records.map(r => r.name), [...names].reverse().slice(20))
    assert.match(formatContextResult(page2).text, /\(showing 21-25 of 25\)/)

    // Out-of-range offset reports total clearly.
    const pastEnd = await svc.executeRecords({ action: 'list', offset: 30 })
    assert.ok(pastEnd.action === 'list' && pastEnd.records.length === 0 && pastEnd.total === 25)
    assert.match(formatContextResult(pastEnd).text, /No context records at offset 30 \(total matching records: 25; use offset < 25\)\./)

    // Custom limit and unbounded/UI modes.
    const customPage = await svc.executeRecords({ action: 'list', limit: 3, offset: 2 })
    assert.ok(customPage.action === 'list' && customPage.records.length === 3 && customPage.nextOffset === 5)
    const unbounded = await svc.executeRecords({ action: 'list' }, { unbounded: true })
    assert.ok(unbounded.action === 'list' && unbounded.limit === undefined && unbounded.records.length === 25)
    const uiSvc = createContextContinuationService({ rootDir: root, contextDir: 'tasks', surface: 'ui' })
    const uiList = await uiSvc.executeRecords({ action: 'list' })
    assert.ok(uiList.action === 'list' && uiList.limit === undefined && uiList.records.length === 25)

    // Prepare search fixtures: active title hit, active body hit with companion files, archived hit, binary/scratch/symlink traps.
    const activeTitle = await svc.executeRecords({
      action: 'create',
      slug: 'vector-index-policy',
      title: '向量索引决策',
      date: '2026-12-28',
    })
    const activeBody = await svc.executeRecords({
      action: 'create',
      slug: 'storage-review',
      title: 'Storage review',
      date: '2026-12-29',
    })
    const archivedMatch = await svc.executeRecords({
      action: 'create',
      slug: 'legacy-vector-index',
      title: '向量索引旧方案',
      date: '2026-12-27',
    })
    const deadMatch = await svc.executeRecords({
      action: 'create',
      slug: 'dead-vector',
      title: '向量索引草稿',
      date: '2026-12-26',
      placeholder: true,
    })
    assert.ok(activeTitle.action === 'create' && activeBody.action === 'create' && archivedMatch.action === 'create' && deadMatch.action === 'create')

    writeFileSync(join(root, activeTitle.taskDir, 'README.md'), '# 向量索引决策\n- Status: in-progress\n\n暂缓启用向量索引。\n', 'utf8')
    writeFileSync(join(root, activeBody.taskDir, 'README.md'), '# Storage review\n- Status: in-progress\n\n评估向量索引方案。\n另一行提到向量索引成本。\n第三行提到向量索引测试。\n', 'utf8')
    writeFileSync(join(root, activeBody.taskDir, 'notes.md'), '## 补充\n这里讨论向量索引延迟。\n', 'utf8')
    writeFileSync(join(root, activeBody.taskDir, 'blob.bin'), Buffer.from('向量索引\0binary-tail'))
    mkdirSync(join(root, activeBody.taskDir, 'scratch'), { recursive: true })
    writeFileSync(join(root, activeBody.taskDir, 'scratch', 'tmp.md'), 'unique-scratch-needle\n', 'utf8')
    symlinkSync(join(root, activeTitle.taskDir, 'README.md'), join(root, activeBody.taskDir, 'linked.md'))

    await svc.executeRecords({ action: 'archive', task: archivedMatch.name })
    await svc.executeRecords({ action: 'archive', task: deadMatch.name })

    // Default scope='all' ranks active before archived, title hit above body hit, omits deadbeef/, and caps excerpts at 3.
    const found = await svc.executeRecords({ action: 'search', query: '向量索引' })
    assert.ok(found.action === 'search')
    assert.equal(found.scope, 'all')
    assert.equal(found.total, 3)
    assert.equal(found.limit, 20)
    assert.deepEqual(found.records.map(r => r.name), [activeTitle.name, activeBody.name, archivedMatch.name])
    assert.equal(found.records[1]!.matches.length, 3)
    assert.ok(found.records[1]!.matches.some(m => m.file === 'notes.md'), 'expected companion file diversity in top 3 matches')
    assert.ok(!found.records[1]!.matches.some(m => m.file === 'blob.bin' || m.file === 'linked.md'))
    const foundText = formatContextResult(found).text
    assert.match(foundText, /Search results for "向量索引"/)
    assert.match(foundText, /notes\.md:2:/)
    assert.match(foundText, /1 discarded placeholder record\(s\) in archive\/tasks\/deadbeef\/ omitted/)

    // Quoted phrase search and scratch exclusion.
    const quoted = await svc.executeRecords({ action: 'search', query: '"暂缓启用向量索引"' })
    assert.ok(quoted.action === 'search' && quoted.total === 1 && quoted.records[0]!.name === activeTitle.name)
    const scratchMiss = await svc.executeRecords({ action: 'search', query: 'unique-scratch-needle' })
    assert.ok(scratchMiss.action === 'search' && scratchMiss.total === 0)

    // scope='active' discloses unsearched formal archives when zero active records match.
    const onlyArchived = await svc.executeRecords({ action: 'search', query: 'legacy-vector-index', scope: 'active' })
    assert.ok(onlyArchived.action === 'search' && onlyArchived.total === 0)
    assert.match(formatContextResult(onlyArchived).text, /formal archived record\(s\) under archive\/tasks\/ not searched; use scope "all" or "archived"/)

    // Search windowing & abort signal.
    const windowedSearch = await svc.executeRecords({ action: 'search', query: '向量索引', limit: 2, offset: 0 })
    assert.ok(windowedSearch.action === 'search' && windowedSearch.records.length === 2 && windowedSearch.nextOffset === 2)
    assert.match(formatContextResult(windowedSearch).text, /\(showing 1-2 of 3 matching record\(s\); pass offset: 2 for more\)/)
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      () => svc.executeRecords({ action: 'search', query: '向量索引' }, undefined, { signal: aborted.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
  }, 'fbcc-window-search-')
})

test('tool surface attaches activeWarning when active count exceeds threshold and formatContextResult prepends it', async () => {
  await withEnabledTemp(async (root) => {
    const svc = createContextContinuationService({ rootDir: root, surface: 'tool', activeWarningThreshold: 2 })
    const r1 = await svc.executeRecords({ action: 'create', slug: 'one', date: '2026-12-01' })
    const r2 = await svc.executeRecords({ action: 'create', slug: 'two', date: '2026-12-02' })
    assert.ok(r1.action === 'create' && r1.activeWarning === undefined)
    assert.ok(r2.action === 'create' && r2.activeWarning === undefined)

    const dry = await svc.executeRecords({ action: 'create', slug: 'three', date: '2026-12-03', dryRun: true })
    assert.ok(dry.action === 'create' && dry.activeWarning === undefined)

    const r3 = await svc.executeRecords({ action: 'create', slug: 'three', date: '2026-12-03', placeholder: true })
    assert.ok(r3.action === 'create' && r3.activeWarning?.includes('3 active records exceed threshold 2'))
    assert.match(formatContextResult(r3).text, /^Warning: 3 active records exceed threshold 2/)

    const listed = await svc.executeRecords({ action: 'list', limit: 1 })
    assert.ok(listed.action === 'list' && listed.activeWarning?.includes('3 active records exceed threshold 2'))
    const searched = await svc.executeRecords({ action: 'search', query: 'no-such-task' })
    assert.ok(searched.action === 'search' && searched.activeWarning?.includes('3 active records exceed threshold 2'))

    await svc.executeRecords({ action: 'archive', task: 'one' })
    const afterArchive = await svc.executeRecords({ action: 'list' })
    assert.ok(afterArchive.action === 'list' && afterArchive.activeWarning === undefined)

    const restored = await svc.executeRecords({ action: 'restore', task: 'one' })
    assert.ok(restored.action === 'restore' && restored.activeWarning?.includes('3 active records exceed threshold 2'))

    const disabled = await svc.executeRecords({ action: 'list' }, { activeWarningThreshold: 0 })
    assert.ok(disabled.action === 'list' && disabled.activeWarning === undefined)
  }, 'fbcc-active-warning-')
})
