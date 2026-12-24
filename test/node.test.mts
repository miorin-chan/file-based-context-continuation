import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  PLACEHOLDER_MARKER,
  archiveTaskRecord,
  auditTaskRecords,
  createTaskRecord,
  establishTaskRecord,
  executeContextRecords,
  findTaskReferences,
  isPathWithinRoots,
  listTaskRecords,
  parseContextRecordsArgs,
  resolveContextPaths,
  resolveHandoffTarget,
} from '../dist/node/index.js'

const ZH_TEMPLATE = '# <任务名>\n\n- 状态：占位 / 进行中 / 待确认 / 已完成\n- 开始日期：YYYY-MM-DD\n\n## 完成标准\n\n- [ ]\n'

function withTemp(fn: (root: string) => void, prefix = 'fbcc-node-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  try {
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('createTaskRecord and establishTaskRecord handle templates, dryRun, collisions, and promotion', () => {
  withTemp((root) => {
    assert.throws(() => createTaskRecord({ rootDir: root, slug: 'no-tpl', date: '2026-12-24', requireTemplate: true }), /Task template is missing/)
    assert.equal(existsSync(join(root, 'tasks', '2026-12-24-no-tpl')), false)

    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')

    const dry = createTaskRecord({ rootDir: root, slug: 'alpha', title: '示例任务', date: '2026-12-24', placeholder: true, dryRun: true })
    assert.equal(existsSync(join(root, dry.taskDir)), false)
    assert.equal(dry.placeholderPath, `tasks/2026-12-24-alpha/${PLACEHOLDER_MARKER}`)

    const created = createTaskRecord({ rootDir: root, slug: 'alpha', title: '示例任务', date: '2026-12-24', placeholder: true })
    assert.equal(readFileSync(join(root, created.placeholderPath!), 'utf8'), '')
    assert.match(readFileSync(join(root, created.readmePath), 'utf8'), /^# 示例任务\n- 状态：占位\n- 开始日期：2026-12-24$/m)

    const customTpl = join(root, 'custom-tpl.md')
    writeFileSync(customTpl, '# {{title}}\n- Status: {{status}}\n- Dir: {{dir}}\n', 'utf8')
    const fromCustom = createTaskRecord({ rootDir: root, contextDir: 'notes', slug: 'beta', date: '2026-12-24', templatePath: customTpl })
    assert.equal(readFileSync(join(root, fromCustom.readmePath), 'utf8'), '# beta\n- Status: in-progress\n- Dir: notes\n')

    assert.throws(() => createTaskRecord({ rootDir: root, slug: 'alpha', date: '2026-12-24' }), /already exists/)
    mkdirSync(join(root, 'archive', 'tasks', 'deadbeef', '2026-12-24-binned'), { recursive: true })
    assert.throws(() => createTaskRecord({ rootDir: root, slug: 'binned', date: '2026-12-24' }), /Archived task already exists/)

    const dryEst = establishTaskRecord({ rootDir: root, task: 'alpha', dryRun: true })
    assert.equal(dryEst.hadPlaceholder, true)
    assert.equal(dryEst.updatedStatus, true)
    assert.equal(existsSync(join(root, created.placeholderPath!)), true)

    const est = establishTaskRecord({ rootDir: root, task: 'alpha' })
    assert.equal(est.hadPlaceholder, true)
    assert.equal(existsSync(join(root, created.placeholderPath!)), false)
    assert.match(readFileSync(join(root, created.readmePath), 'utf8'), /^- 状态：进行中$/m)

    const again = establishTaskRecord({ rootDir: root, task: created.name })
    assert.equal(again.hadPlaceholder, false)
    assert.equal(again.updatedStatus, false)
  })
})

test('archiveTaskRecord and auditTaskRecords enforce deadbeef, scratch, reserved, and duplicate rules', () => {
  withTemp((root) => {
    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')

    const light = createTaskRecord({ rootDir: root, slug: 'light-stub', title: '顺手记', date: '2026-12-21', placeholder: true })
    const archivedLight = archiveTaskRecord({ rootDir: root, task: light.taskDir })
    assert.equal(archivedLight.bucket, 'deadbeef')
    assert.equal(archivedLight.destination, `archive/tasks/deadbeef/${light.name}`)
    assert.equal(existsSync(join(root, archivedLight.destination, PLACEHOLDER_MARKER)), true)

    const heavy = createTaskRecord({ rootDir: root, slug: 'heavy-stub', date: '2026-12-21', placeholder: true })
    mkdirSync(join(root, heavy.taskDir, 'evidence'), { recursive: true })
    writeFileSync(join(root, heavy.taskDir, 'evidence', 'note.txt'), 'ok\n', 'utf8')
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: heavy.taskDir }), /extra files present[\s\S]*establish[\s\S]*--longer-than-usual-deadbeef/)
    const forced = archiveTaskRecord({ rootDir: root, task: heavy.taskDir, longerThanUsualDeadbeef: true })
    assert.equal(forced.bucket, 'deadbeef')
    assert.equal(forced.forcedPlaceholder, true)

    const active = createTaskRecord({ rootDir: root, slug: 'feature', date: '2026-12-24' })
    mkdirSync(join(root, active.taskDir, 'scratch'), { recursive: true })
    writeFileSync(join(root, active.taskDir, 'scratch', 'temp.log'), 'noise', 'utf8')
    writeFileSync(join(root, 'README.md'), `See tasks/${active.name}/README.md\nArchive: archive/tasks/2026/${active.name}/README.md\n`, 'utf8')
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: active.name }), /Non-empty scratch/)
    assert.deepEqual(archiveTaskRecord({ rootDir: root, task: active.name, dropScratch: true, dryRun: true }).droppedScratchEntries, ['temp.log'])
    assert.equal(existsSync(join(root, active.taskDir)), true)

    const dupStub = createTaskRecord({ rootDir: root, slug: 'dup-stub', date: '2026-12-21', placeholder: true })
    mkdirSync(join(root, 'archive', 'tasks', 'deadbeef', dupStub.name), { recursive: true })
    const report = auditTaskRecords({ rootDir: root })
    assert.equal(report.duplicates.length, 1)
    assert.equal(report.nonEmptyScratch.length, 1)
    assert.equal(report.placeholders.length, 1)

    const archivedActive = archiveTaskRecord({ rootDir: root, task: active.taskDir, dropScratch: true })
    assert.equal(archivedActive.bucket, 'formal')
    assert.deepEqual(archivedActive.externalReferences, [{ file: 'README.md', line: 1 }])
    assert.equal(existsSync(join(root, archivedActive.destination, 'scratch')), false)

    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'tasks/_template' }), /reserved directory/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'tasks/_archive' }), /reserved directory/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'tasks/not-dated' }), /YYYY-MM-DD/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: active.taskDir }), /already archived at archive\/tasks\/2026\/2026-12-24-feature/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'feature' }), /already archived at archive\/tasks\/2026\/2026-12-24-feature/)

    // .gitignore excludes ignored directories from reference scans; batched audit handles multiple placeholders.
    writeFileSync(join(root, '.gitignore'), 'ignored-out/\n/root-only/\n', 'utf8')
    mkdirSync(join(root, 'ignored-out'), { recursive: true })
    mkdirSync(join(root, 'root-only'), { recursive: true })
    mkdirSync(join(root, 'sub', 'root-only'), { recursive: true })
    const stubTwo = createTaskRecord({ rootDir: root, slug: 'second-stub', date: '2026-12-24', placeholder: true })
    writeFileSync(join(root, 'ignored-out', 'noise.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'root-only', 'noise.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    writeFileSync(join(root, 'sub', 'root-only', 'hit.md'), `tasks/${stubTwo.name}/README.md\n`, 'utf8')
    assert.deepEqual(findTaskReferences({ rootDir: root, taskName: stubTwo.name }), [{ file: 'sub/root-only/hit.md', line: 1 }])
    const multiAudit = auditTaskRecords({ rootDir: root })
    assert.equal(multiAudit.placeholders.length, 2)
    assert.equal(multiAudit.placeholders.find(p => p.name === stubTwo.name)?.assessment.looksLikePlaceholder, false)

    // Shared context_records parser/executor contract.
    assert.equal(parseContextRecordsArgs({ action: 'create' }).ok, false)
    const parsedCreate = parseContextRecordsArgs({ action: 'create', slug: 'via-exec', date: '2026-12-24' })
    assert.ok(parsedCreate.ok)
    const execRes = executeContextRecords(parsedCreate.value, { rootDir: root, contextDir: 'tasks', placeholderByDefault: true })
    assert.ok(execRes.action === 'create' && execRes.nextStep?.includes('context_records'))
  })
})

test('arbitrary contextDir: nested relative with archiveRootDir and external absolute dir', () => {
  withTemp((root) => withTemp((externalBase) => {
    const externalCtx = join(externalBase, 'shared-context')
    const nested = createTaskRecord({ rootDir: root, contextDir: 'docs/context', archiveRootDir: 'old', slug: 'nested-demo', date: '2026-12-24' })
    mkdirSync(join(root, 'docs', 'guides'), { recursive: true })
    mkdirSync(join(root, 'src', 'feature'), { recursive: true })
    writeFileSync(
      join(root, 'docs', 'guides', 'overview.md'),
      '[r](../context/2026-12-24-nested-demo/README.md)\nold/docs/context/2026-12-24-nested-demo/README.md\ndocs/context/2026-12-24-nested-demo-other/README.md\n',
      'utf8',
    )
    writeFileSync(join(root, 'src', 'feature', 'NOTES.md'), '[t](../../docs/context/2026-12-24-nested-demo/)\n', 'utf8')
    writeFileSync(join(root, 'docs', 'guides', 'ref.md'), '[r]: ../context/2026-12-24-nested-demo/README.md\n', 'utf8')

    assert.deepEqual(
      findTaskReferences({ rootDir: root, contextDir: 'docs/context', archiveRootDir: 'old', taskName: nested.name }),
      [{ file: 'docs/guides/overview.md', line: 1 }, { file: 'docs/guides/ref.md', line: 1 }, { file: 'src/feature/NOTES.md', line: 1 }],
    )
    assert.equal(
      archiveTaskRecord({ rootDir: root, contextDir: 'docs/context', archiveRootDir: 'old', task: nested.name }).destination,
      'old/docs/context/2026/2026-12-24-nested-demo',
    )

    const extPaths = resolveContextPaths({ rootDir: root, contextDir: externalCtx })
    assert.equal(extPaths.insideRoot, false)
    assert.equal(extPaths.archiveBaseAbs, join(externalBase, 'archive', 'shared-context'))

    const ext = createTaskRecord({ rootDir: root, contextDir: externalCtx, slug: 'ext-work', date: '2026-12-24' })
    writeFileSync(join(externalCtx, ext.name, '100%-coverage.md'), '# 100%\n', 'utf8')
    writeFileSync(join(root, 'README.md'), `[ext](${join(externalCtx, ext.name, 'README.md')})\n`, 'utf8')
    assert.deepEqual(listTaskRecords({ rootDir: root, contextDir: externalCtx })[0]!.files, ['README.md', '100%-coverage.md'])
    assert.deepEqual(
      resolveHandoffTarget({ rootDir: root, contextDir: externalCtx, task: 'ext-work', locale: 'en' }).targets,
      [{ kind: 'directory', path: `${externalCtx}/${ext.name}/`, subpath: `${ext.name}/`, label: `${ext.name}/`, mention: `@${externalCtx}/${ext.name}/` }],
    )
    const extArchived = archiveTaskRecord({ rootDir: root, contextDir: externalCtx, task: ext.name })
    assert.equal(extArchived.externalReferences.length, 1)
    assert.equal(existsSync(join(externalBase, 'archive', 'shared-context', '2026', ext.name, '100%-coverage.md')), true)
  }, 'fbcc-ext-'))
})

test('resolveHandoffTarget and isPathWithinRoots enforce containment and reject symlinks', () => {
  withTemp((root) => withTemp((outside) => {
    const rec = createTaskRecord({ rootDir: root, slug: 'handoff', date: '2026-12-24' })
    writeFileSync(join(root, rec.taskDir, 'plan.md'), '# Next\n', 'utf8')
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8')
    symlinkSync(join(outside, 'secret.txt'), join(root, rec.taskDir, 'escape.txt'))

    const bySlug = resolveHandoffTarget({ rootDir: root, task: 'handoff', locale: 'en' })
    assert.deepEqual(bySlug.targets, [{ kind: 'directory', path: `${root}/tasks/${rec.name}/`, subpath: `${rec.name}/`, label: `${rec.name}/`, mention: `@${root}/tasks/${rec.name}/` }])
    assert.deepEqual(
      resolveHandoffTarget({ rootDir: root, paths: [join(root, rec.taskDir), `${join(root, rec.taskDir)}/`, join(root, rec.taskDir, 'plan.md')] }).targets.map(t => ({ kind: t.kind, label: t.label })),
      [{ kind: 'directory', label: `${rec.name}/` }, { kind: 'file', label: 'plan.md' }],
    )

    assert.throws(() => resolveHandoffTarget({ rootDir: root, paths: [join(outside, 'secret.txt')] }), /outside context directory/)
    assert.throws(() => resolveHandoffTarget({ rootDir: root, paths: ['tasks/'] }), /outside context directory/)
    assert.throws(() => resolveHandoffTarget({ rootDir: root, paths: [`${join(root, rec.taskDir, 'plan.md')}/`] }), /not a directory/)
    assert.throws(() => resolveHandoffTarget({ rootDir: root, paths: [join(root, rec.taskDir, 'escape.txt')] }), /outside context directory/)

    mkdirSync(join(outside, 'external-task'), { recursive: true })
    writeFileSync(join(outside, 'external-task', 'README.md'), '# External\n', 'utf8')
    symlinkSync(join(outside, 'external-task'), join(root, 'tasks', '2026-12-24-symlinked'))
    assert.throws(() => establishTaskRecord({ rootDir: root, task: '2026-12-24-symlinked' }), /does not exist/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: '2026-12-24-symlinked' }), /does not exist/)
    assert.throws(() => resolveHandoffTarget({ rootDir: root, task: '2026-12-24-symlinked' }), /not found/)

    const realRoot = join(root, 'real-ws')
    const linkRoot = join(root, 'link-ws')
    mkdirSync(realRoot, { recursive: true })
    symlinkSync(realRoot, linkRoot)
    symlinkSync(join(outside, 'secret.txt'), join(realRoot, 'escape.md'))
    assert.equal(isPathWithinRoots(join(realRoot, 'nested', 'new.md'), [linkRoot]), true)
    assert.equal(isPathWithinRoots(linkRoot, [realRoot]), true)
    assert.equal(isPathWithinRoots(join(root, 'real-ws-other', 'file.md'), [realRoot]), false)
    assert.equal(isPathWithinRoots(join(realRoot, 'escape.md'), [realRoot]), false)
    assert.equal(isPathWithinRoots(realRoot, []), false)
  }, 'fbcc-out-'))
})
