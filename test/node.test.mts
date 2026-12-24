import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  PLACEHOLDER_LIMITS,
  PLACEHOLDER_MARKER,
  archiveTaskRecord,
  assessPlaceholderTask,
  auditTaskRecords,
  createTaskRecord,
  establishTaskRecord,
  findTaskReferences,
  isPathWithinRoots,
  listTaskRecords,
  resolveContextPaths,
  resolveHandoffTarget,
} from '../dist/node/index.js'

const ZH_TEMPLATE = [
  '# <任务名>',
  '',
  '- 状态：占位 / 进行中 / 待确认 / 已完成',
  '- 开始日期：YYYY-MM-DD',
  '- 相关会话/负责人：',
  '- 项目设计入口（如适用）：',
  '',
  '## 目标',
  '',
  '（一句话：这次要回答/交付什么）',
  '',
  '## 完成标准',
  '',
  '- [ ]',
].join('\n')

function makeRoot(prefix = 'fbcc-node-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('createTaskRecord supports workspace template, requireTemplate, templatePath, and collision checks', () => {
  const root = makeRoot()
  try {
    assert.throws(
      () => createTaskRecord({ rootDir: root, slug: 'no-tpl', date: '2026-12-24', requireTemplate: true }),
      /Task template is missing/,
    )
    assert.equal(existsSync(join(root, 'tasks', '2026-12-24-no-tpl')), false)

    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')

    const dry = createTaskRecord({ rootDir: root, slug: 'alpha', title: '示例任务', date: '2026-12-24', placeholder: true, dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.placeholderPath, `tasks/2026-12-24-alpha/${PLACEHOLDER_MARKER}`)
    assert.equal(existsSync(join(root, dry.taskDir)), false)

    const created = createTaskRecord({ rootDir: root, slug: 'alpha', title: '示例任务', date: '2026-12-24', placeholder: true })
    assert.equal(created.name, '2026-12-24-alpha')
    assert.equal(readFileSync(join(root, created.placeholderPath!), 'utf8'), '')
    const readme = readFileSync(join(root, created.readmePath), 'utf8')
    assert.match(readme, /^# 示例任务$/m)
    assert.match(readme, /^- 状态：占位$/m)
    assert.match(readme, /^- 开始日期：2026-12-24$/m)

    const customTpl = join(root, 'custom-tpl.md')
    writeFileSync(customTpl, '# {{title}}\n- Status: {{status}}\n- Started: {{date}}\n- Dir: {{dir}}\n', 'utf8')
    const fromCustom = createTaskRecord({
      rootDir: root,
      contextDir: 'notes',
      slug: 'beta',
      date: '2026-12-24',
      templatePath: customTpl,
    })
    const betaReadme = readFileSync(join(root, fromCustom.readmePath), 'utf8')
    assert.ok(betaReadme.includes('# beta'))
    assert.ok(betaReadme.includes('- Status: in-progress'))
    assert.ok(betaReadme.includes('- Dir: notes'))

    assert.throws(() => createTaskRecord({ rootDir: root, slug: 'alpha', date: '2026-12-24' }), /already exists/)
    mkdirSync(join(root, 'archive', 'tasks', 'deadbeef', '2026-12-24-binned'), { recursive: true })
    assert.throws(() => createTaskRecord({ rootDir: root, slug: 'binned', date: '2026-12-24' }), /Archived task already exists/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('establishTaskRecord removes .deadbeef and promotes placeholder status', () => {
  const root = makeRoot()
  try {
    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')
    const created = createTaskRecord({ rootDir: root, slug: 'idea', title: 'Idea', date: '2026-12-24', placeholder: true })

    const dry = establishTaskRecord({ rootDir: root, task: 'idea', dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.hadPlaceholder, true)
    assert.equal(dry.updatedStatus, true)
    assert.equal(existsSync(join(root, created.placeholderPath!)), true)

    const done = establishTaskRecord({ rootDir: root, task: 'idea' })
    assert.equal(done.hadPlaceholder, true)
    assert.equal(done.updatedStatus, true)
    assert.equal(existsSync(join(root, created.placeholderPath!)), false)
    assert.match(readFileSync(join(root, created.readmePath), 'utf8'), /^- 状态：进行中$/m)

    const again = establishTaskRecord({ rootDir: root, task: created.name })
    assert.equal(again.hadPlaceholder, false)
    assert.equal(again.updatedStatus, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archiveTaskRecord, assessPlaceholderTask, and auditTaskRecords preserve full task-script semantics', () => {
  const root = makeRoot()
  try {
    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(join(root, 'tasks', '_template', 'README.md'), ZH_TEMPLATE, 'utf8')

    // Light placeholder within 8 lines / 400 chars auto-routes to deadbeef/.
    const light = createTaskRecord({ rootDir: root, slug: 'light-stub', title: '顺手记', date: '2026-12-21', placeholder: true })
    writeFileSync(
      join(root, light.readmePath),
      ['# 顺手记', '- 状态：占位', '- 开始日期：2026-12-21', '- 相关会话/负责人：lead', '- 项目设计入口（如适用）：无', '一句想法。', '- 备选一', '- 备选二'].join('\n'),
      'utf8',
    )
    const lightAssessment = assessPlaceholderTask(join(root, 'tasks'), join(root, light.taskDir))
    assert.equal(lightAssessment.looksLikePlaceholder, true)
    assert.equal(lightAssessment.substantiveLines, 3)
    assert.ok(lightAssessment.substantiveChars < PLACEHOLDER_LIMITS.maxSubstantiveChars)

    const archivedLight = archiveTaskRecord({ rootDir: root, task: light.taskDir })
    assert.equal(archivedLight.bucket, 'deadbeef')
    assert.equal(archivedLight.destination, `archive/tasks/deadbeef/${light.name}`)
    assert.equal(existsSync(join(root, archivedLight.destination, PLACEHOLDER_MARKER)), true)

    // Heavy placeholder blocked unless longerThanUsualDeadbeef / forcePlaceholder is set.
    const heavy = createTaskRecord({ rootDir: root, slug: 'heavy-stub', title: 'Heavy', date: '2026-12-21', placeholder: true })
    mkdirSync(join(root, heavy.taskDir, 'evidence'), { recursive: true })
    writeFileSync(join(root, heavy.taskDir, 'evidence', 'note.txt'), 'ok\n', 'utf8')
    assert.throws(
      () => archiveTaskRecord({ rootDir: root, task: heavy.taskDir }),
      /extra files present[\s\S]*establish[\s\S]*--longer-than-usual-deadbeef/,
    )
    const forced = archiveTaskRecord({ rootDir: root, task: heavy.taskDir, longerThanUsualDeadbeef: true })
    assert.equal(forced.bucket, 'deadbeef')
    assert.equal(forced.forcedPlaceholder, true)

    // Non-empty scratch blocks unless dropScratch is set.
    const active = createTaskRecord({ rootDir: root, slug: 'feature', title: 'Feature work', date: '2026-12-24' })
    mkdirSync(join(root, active.taskDir, 'scratch'), { recursive: true })
    writeFileSync(join(root, active.taskDir, 'scratch', 'temp.log'), 'noise', 'utf8')
    writeFileSync(join(root, 'README.md'), `See tasks/${active.name}/README.md\nArchive: archive/tasks/2026/${active.name}/README.md\n`, 'utf8')
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: active.name }), /Non-empty scratch/)
    const dryArchive = archiveTaskRecord({ rootDir: root, task: active.name, dropScratch: true, dryRun: true })
    assert.deepEqual(dryArchive.droppedScratchEntries, ['temp.log'])
    assert.equal(existsSync(join(root, active.taskDir)), true)

    // Audit reports duplicate in year and deadbeef, non-empty scratch, and placeholder warning.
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

    // Reserved names, invalid names, and already-archived hints.
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'tasks/_template' }), /reserved directory/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'tasks/_archive' }), /reserved directory/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: 'tasks/not-dated' }), /YYYY-MM-DD/)
    assert.throws(
      () => archiveTaskRecord({ rootDir: root, task: active.taskDir }),
      /already archived at archive\/tasks\/2026\/2026-12-24-feature/,
    )
    assert.throws(
      () => archiveTaskRecord({ rootDir: root, task: 'feature' }),
      /already archived at archive\/tasks\/2026\/2026-12-24-feature/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('arbitrary contextDir: nested relative, custom archiveRootDir, sibling relative links, and external absolute dir', () => {
  const root = makeRoot('fbcc-ws-')
  const externalBase = makeRoot('fbcc-ext-')
  const externalCtx = join(externalBase, 'shared-context')
  try {
    // 1. Nested relative contextDir with custom archiveRootDir and general Markdown tree.
    const nested = createTaskRecord({
      rootDir: root,
      contextDir: 'docs/context',
      archiveRootDir: 'old',
      slug: 'nested-demo',
      title: 'Nested Demo',
      date: '2026-12-24',
    })
    assert.equal(nested.taskDir, 'docs/context/2026-12-24-nested-demo')
    mkdirSync(join(root, 'docs', 'guides'), { recursive: true })
    mkdirSync(join(root, 'src', 'feature'), { recursive: true })
    writeFileSync(
      join(root, 'docs', 'guides', 'overview.md'),
      [
        'Sibling link: [record](../context/2026-12-24-nested-demo/README.md).',
        'Archived: old/docs/context/2026-12-24-nested-demo/README.md.',
        'Different prefix: docs/context/2026-12-24-nested-demo-other/README.md.',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(root, 'src', 'feature', 'NOTES.md'),
      'Directory link: [task](../../docs/context/2026-12-24-nested-demo/).\n',
      'utf8',
    )
    writeFileSync(
      join(root, 'docs', 'guides', 'ref.md'),
      '[r]: ../context/2026-12-24-nested-demo/README.md\n',
      'utf8',
    )

    const refs = findTaskReferences({
      rootDir: root,
      contextDir: 'docs/context',
      archiveRootDir: 'old',
      taskName: nested.name,
    })
    assert.deepEqual(refs, [
      { file: 'docs/guides/overview.md', line: 1 },
      { file: 'docs/guides/ref.md', line: 1 },
      { file: 'src/feature/NOTES.md', line: 1 },
    ])

    const archivedNested = archiveTaskRecord({
      rootDir: root,
      contextDir: 'docs/context',
      archiveRootDir: 'old',
      task: nested.name,
    })
    assert.equal(archivedNested.destination, 'old/docs/context/2026/2026-12-24-nested-demo')

    // 2. External absolute contextDir outside workspace root.
    const extPaths = resolveContextPaths({ rootDir: root, contextDir: externalCtx })
    assert.equal(extPaths.insideRoot, false)
    assert.equal(extPaths.archiveBaseAbs, join(externalBase, 'archive', 'shared-context'))

    const extCreated = createTaskRecord({
      rootDir: root,
      contextDir: externalCtx,
      slug: 'ext-work',
      title: 'External Work',
      date: '2026-12-24',
    })
    writeFileSync(join(externalCtx, extCreated.name, '100%-coverage.md'), '# 100%\n', 'utf8')
    writeFileSync(
      join(root, 'README.md'),
      `External ref: [ext](${join(externalCtx, extCreated.name, 'README.md')})\n`,
      'utf8',
    )

    const extList = listTaskRecords({ rootDir: root, contextDir: externalCtx })
    assert.equal(extList.length, 1)
    assert.deepEqual(extList[0]!.files, ['README.md', '100%-coverage.md'])

    const extHandoff = resolveHandoffTarget({
      rootDir: root,
      contextDir: externalCtx,
      task: 'ext-work',
      locale: 'en',
    })
    assert.deepEqual(extHandoff.targets, [{
      kind: 'directory',
      path: `${externalCtx}/${extCreated.name}/`,
      subpath: `${extCreated.name}/`,
      label: `${extCreated.name}/`,
      mention: `@${externalCtx}/${extCreated.name}/`,
    }])

    const extPercent = resolveHandoffTarget({
      rootDir: root,
      contextDir: externalCtx,
      paths: [join(externalCtx, extCreated.name, '100%-coverage.md')],
      locale: 'en',
    })
    assert.deepEqual(extPercent.targets.map(t => ({ kind: t.kind, label: t.label })), [
      { kind: 'file', label: '100%-coverage.md' },
    ])

    const extArchived = archiveTaskRecord({ rootDir: root, contextDir: externalCtx, task: extCreated.name })
    assert.equal(extArchived.bucket, 'formal')
    assert.equal(extArchived.externalReferences.length, 1)
    assert.equal(existsSync(join(externalBase, 'archive', 'shared-context', '2026', extCreated.name, '100%-coverage.md')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(externalBase, { recursive: true, force: true })
  }
})

test('resolveHandoffTarget returns directory targets for tasks and enforces containment including symlinks', () => {
  const root = makeRoot()
  const outside = makeRoot()
  try {
    const rec = createTaskRecord({ rootDir: root, slug: 'handoff', title: 'Handoff', date: '2026-12-24' })
    writeFileSync(join(root, rec.taskDir, 'plan.md'), '# Next\n', 'utf8')
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8')
    symlinkSync(join(outside, 'secret.txt'), join(root, rec.taskDir, 'escape.txt'))

    const bySlug = resolveHandoffTarget({
      rootDir: root,
      task: 'handoff',
      locale: 'en',
    })
    assert.deepEqual(bySlug.targets, [{
      kind: 'directory',
      path: `${root}/tasks/${rec.name}/`,
      subpath: `${rec.name}/`,
      label: `${rec.name}/`,
      mention: `@${root}/tasks/${rec.name}/`,
    }])
    assert.equal(bySlug.promptText, `@${root}/tasks/${rec.name}/\n\nRead the referenced context above to pick up the goal, confirmed decisions, and remaining items, then continue.`)

    const byPaths = resolveHandoffTarget({
      rootDir: root,
      paths: [join(root, rec.taskDir), `${join(root, rec.taskDir)}/`, join(root, rec.taskDir, 'plan.md')],
      locale: 'en',
    })
    assert.deepEqual(byPaths.targets.map(t => ({ kind: t.kind, label: t.label })), [
      { kind: 'directory', label: `${rec.name}/` },
      { kind: 'file', label: 'plan.md' },
    ])

    assert.throws(
      () => resolveHandoffTarget({ rootDir: root, paths: [join(outside, 'secret.txt')] }),
      /outside context directory/,
    )
    assert.throws(
      () => resolveHandoffTarget({ rootDir: root, paths: ['tasks/'] }),
      /outside context directory/,
    )
    assert.throws(
      () => resolveHandoffTarget({ rootDir: root, paths: [`${join(root, rec.taskDir, 'plan.md')}/`] }),
      /not a directory/,
    )
    assert.throws(
      () => resolveHandoffTarget({ rootDir: root, paths: [join(root, rec.taskDir, 'escape.txt')] }),
      /outside context directory/,
    )

    // Symlinked task directories must be rejected by establish, archive, and task handoff.
    const linkedTaskDir = join(root, 'tasks', '2026-12-24-symlinked')
    mkdirSync(join(outside, 'external-task'), { recursive: true })
    writeFileSync(join(outside, 'external-task', 'README.md'), '# External\n', 'utf8')
    symlinkSync(join(outside, 'external-task'), linkedTaskDir)
    assert.throws(
      () => establishTaskRecord({ rootDir: root, task: '2026-12-24-symlinked' }),
      /does not exist/,
    )
    assert.throws(
      () => archiveTaskRecord({ rootDir: root, task: '2026-12-24-symlinked' }),
      /does not exist/,
    )
    assert.throws(
      () => resolveHandoffTarget({ rootDir: root, task: '2026-12-24-symlinked' }),
      /not found/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('isPathWithinRoots handles non-existent descendants, symlinked roots, sibling prefixes, and escaping symlinks', () => {
  const base = makeRoot('fbcc-roots-')
  const outside = makeRoot('fbcc-roots-out-')
  try {
    const realRoot = join(base, 'real-ws')
    const linkRoot = join(base, 'link-ws')
    const sibling = join(base, 'real-ws-other', 'file.md')
    mkdirSync(realRoot, { recursive: true })
    symlinkSync(realRoot, linkRoot)
    writeFileSync(join(outside, 'secret.md'), 'secret', 'utf8')
    symlinkSync(join(outside, 'secret.md'), join(realRoot, 'escape.md'))

    assert.equal(isPathWithinRoots(join(realRoot, 'nested', 'new-file.md'), [linkRoot]), true)
    assert.equal(isPathWithinRoots(linkRoot, [realRoot]), true)
    assert.equal(isPathWithinRoots(sibling, [realRoot]), false)
    assert.equal(isPathWithinRoots(join(realRoot, 'escape.md'), [realRoot]), false)
    assert.equal(isPathWithinRoots(realRoot, []), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
