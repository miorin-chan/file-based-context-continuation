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
  listTaskRecords,
  readContextFile,
  resolveHandoffTarget,
} from '../dist/node/index.js'

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'fbcs-node-'))
}

test('createTaskRecord uses workspace template when present and prevents collisions', () => {
  const root = makeRoot()
  try {
    mkdirSync(join(root, 'tasks', '_template'), { recursive: true })
    writeFileSync(
      join(root, 'tasks', '_template', 'README.md'),
      '# <任务名>\n\n- 状态：占位\n- 开始日期：YYYY-MM-DD\n',
      'utf8',
    )

    const dry = createTaskRecord({ rootDir: root, slug: 'alpha', title: 'Alpha', date: '2026-12-24', dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(existsSync(join(root, dry.taskDir)), false)

    const created = createTaskRecord({ rootDir: root, slug: 'alpha', title: 'Alpha', date: '2026-12-24' })
    assert.equal(created.name, '2026-12-24-alpha')
    assert.equal(created.placeholderPath, undefined)
    assert.equal(existsSync(join(root, created.taskDir, PLACEHOLDER_MARKER)), false)
    const readme = readFileSync(join(root, created.readmePath), 'utf8')
    assert.ok(readme.includes('# Alpha'))
    assert.ok(readme.includes('- 状态：进行中'))
    assert.ok(readme.includes('- 开始日期：2026-12-24'))

    assert.throws(
      () => createTaskRecord({ rootDir: root, slug: '2026-12-24-beta' }),
      /without a YYYY-MM-DD prefix/,
    )
    assert.throws(
      () => createTaskRecord({ rootDir: root, slug: 'Bad_Slug' }),
      /Invalid task slug/,
    )
    assert.throws(
      () => createTaskRecord({ rootDir: root, slug: 'beta', date: '2026-02-30' }),
      /Invalid calendar date/,
    )
    assert.throws(
      () => createTaskRecord({ rootDir: root, slug: 'alpha', date: '2026-12-24' }),
      /already exists/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listTaskRecords, archiveTaskRecord, and auditTaskRecords handle scratch, deadbeef, and refs', () => {
  const root = makeRoot()
  try {
    const active = createTaskRecord({ rootDir: root, slug: 'feature', title: 'Feature work', date: '2026-12-24' })
    writeFileSync(join(root, active.taskDir, 'plan.md'), '# Plan\n', 'utf8')
    mkdirSync(join(root, active.taskDir, 'scratch'), { recursive: true })
    writeFileSync(join(root, active.taskDir, 'scratch', 'tmp.log'), 'noise', 'utf8')
    writeFileSync(join(root, 'README.md'), `See tasks/${active.name}/README.md\n`, 'utf8')

    const ph = createTaskRecord({ rootDir: root, slug: 'idea', title: 'Quick idea', date: '2026-12-24', placeholder: true })
    const establishedPh = createTaskRecord({ rootDir: root, slug: 'heavy', title: 'Heavy', date: '2026-12-24', placeholder: true })
    writeFileSync(join(root, establishedPh.taskDir, 'notes.md'), 'extra work\n', 'utf8')

    const list = listTaskRecords({ rootDir: root })
    assert.equal(list.length, 3)
    const featureSummary = list.find(item => item.name === active.name)!
    assert.deepEqual(featureSummary.files, ['README.md', 'plan.md'])
    assert.equal(featureSummary.scratchEntries, 1)
    assert.equal(featureSummary.title, 'Feature work')

    const auditBefore = auditTaskRecords({ rootDir: root })
    assert.equal(auditBefore.duplicates.length, 0)
    assert.equal(auditBefore.nonEmptyScratch.length, 1)
    assert.equal(auditBefore.placeholders.length, 2)

    assert.throws(() => archiveTaskRecord({ rootDir: root, task: active.name }), /Non-empty scratch/)
    assert.throws(() => archiveTaskRecord({ rootDir: root, task: establishedPh.name }), /Refusing to route/)

    const archivedPh = archiveTaskRecord({ rootDir: root, task: ph.name })
    assert.equal(archivedPh.bucket, 'deadbeef')
    assert.equal(archivedPh.destination, `archive/tasks/deadbeef/${ph.name}`)

    const archivedFeature = archiveTaskRecord({ rootDir: root, task: active.taskDir, dropScratch: true })
    assert.equal(archivedFeature.bucket, 'formal')
    assert.equal(archivedFeature.destination, `archive/tasks/2026/${active.name}`)
    assert.deepEqual(archivedFeature.droppedScratchEntries, ['tmp.log'])
    assert.deepEqual(archivedFeature.externalReferences, [{ file: 'README.md', line: 1 }])

    const forced = archiveTaskRecord({ rootDir: root, task: establishedPh.name, forcePlaceholder: true })
    assert.equal(forced.bucket, 'deadbeef')
    assert.equal(forced.forcedPlaceholder, true)

    assert.throws(
      () => createTaskRecord({ rootDir: root, slug: 'feature', date: '2026-12-24' }),
      /Archived task already exists/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveHandoffTarget and readContextFile enforce contextDir containment including symlinks', () => {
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
      includeContents: true,
    })
    assert.equal(bySlug.files.length, 2)
    assert.deepEqual(bySlug.files.map(f => f.label), ['README.md', 'plan.md'])
    assert.equal(bySlug.fileContents?.length, 2)
    assert.ok(bySlug.fileContents![1]!.text.includes('# Next'))

    assert.throws(
      () => resolveHandoffTarget({ rootDir: root, files: [join(outside, 'secret.txt')] }),
      /outside context directory/,
    )
    assert.throws(
      () => readContextFile({ rootDir: root, uriOrPath: join(root, rec.taskDir, 'escape.txt') }),
      /outside context directory/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
