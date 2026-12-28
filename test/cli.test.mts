import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runCli } from '../dist/cli.js'

const CLI_BIN = resolve(import.meta.dirname, '..', 'dist', 'cli.js')

async function invoke(argv: string[], cwd: string, stdinText = '') {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let out = ''
  let err = ''
  stdout.setEncoding('utf8')
  stderr.setEncoding('utf8')
  stdout.on('data', c => { out += c })
  stderr.on('data', c => { err += c })
  stdin.end(stdinText)
  return { code: await runCli(argv, { stdin, stdout, stderr, cwd }), out, err }
}

test('runCli wires flags, stdout/stderr routing, exit codes, and guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-cli-'))
  try {
    const promptCustom = await invoke(['prompt', '--dir', 'records', '--prompt', 'Rule {{dir}}/', '--json'], root)
    assert.equal(promptCustom.code, 0)
    assert.equal((JSON.parse(promptCustom.out) as { prompt: string }).prompt, 'Rule records/')

    const stub = await invoke(['create', 'alpha', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default'], root)
    assert.ok(stub.code === 0 && stub.out.includes('[placeholder]') && !stub.out.includes('Next:'))

    const optOut = await invoke(['create', 'opt-out', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default', '--no-placeholder', '--json'], root)
    assert.equal((JSON.parse(optOut.out) as { placeholderPath?: string }).placeholderPath, undefined)

    const extractRaw = await invoke(['extract', '--stdin', '--all', '--no-verify', '--dir', 'records', '--json'], root, '[a](records/2026-12-24-alpha)\n\n[b](records/2026-12-24-opt-out/)')
    assert.deepEqual(
      (JSON.parse(extractRaw.out) as { targets: { kind: string }[] }).targets.map(t => t.kind),
      ['file', 'directory'],
    )

    const handoffConflict = await invoke(['handoff', '--stdin', '--task', 'alpha', '--dir', 'records'], root, 'md')
    assert.ok(handoffConflict.code === 1 && handoffConflict.err.includes('exactly one'))
    const handoffPath = await invoke(['handoff', '--path', 'records/2026-12-24-alpha', '--dir', 'records', '--locale', 'en', '--json'], root)
    assert.deepEqual((JSON.parse(handoffPath.out) as { targets: { kind: string }[] }).targets.map(t => t.kind), ['directory'])

    mkdirSync(join(root, 'records', '2026-12-24-alpha', 'scratch'), { recursive: true })
    writeFileSync(join(root, 'records', '2026-12-24-alpha', 'scratch', 'tmp.log'), 'x', 'utf8')
    const dirtyAudit = await invoke(['audit', '--dir', 'records'], root)
    assert.ok(dirtyAudit.code === 1 && dirtyAudit.out === '' && dirtyAudit.err.includes('non-empty scratch'))
    assert.ok((await invoke(['archive', '--audit', '--dir', 'records'], root)).code === 1)
    assert.ok((await invoke(['archive', '--audit', 'alpha', '--dir', 'records'], root)).code === 1)
    assert.ok((await invoke(['archive', 'alpha', '--longer-than-usual-deadbeef', '--dir', 'records'], root)).code === 1)

    // Archived listing flags and cross-archive handoff.
    const arcRes = await invoke(['archive', 'opt-out', '--dir', 'records'], root)
    assert.equal(arcRes.code, 0)
    const listArchived = await invoke(['list', '--archived', '--dir', 'records', '--json'], root)
    assert.equal(listArchived.code, 0)
    assert.deepEqual(
      (JSON.parse(listArchived.out) as { scope: string; archiveDir: string; records: { name: string; state: string }[] }),
      {
        ...(JSON.parse(listArchived.out) as object),
        scope: 'archived',
        archiveDir: 'archive/records',
        records: (JSON.parse(listArchived.out) as { records: { name: string; state: string }[] }).records.map(r => ({ ...r })),
      },
    )
    assert.deepEqual(
      (JSON.parse(listArchived.out) as { records: { name: string; state: string }[] }).records.map(r => [r.name, r.state]),
      [['2026-12-24-opt-out', 'archived']],
    )
    const listAll = await invoke(['list', '--all', '--dir', 'records'], root)
    assert.equal(listAll.code, 0)
    assert.ok(listAll.out.includes('archive: archive/records/') && listAll.out.includes('[archived') && !listAll.out.includes('files: README.md'))
    assert.ok((await invoke(['list', '--archived', '--all', '--dir', 'records'], root)).code === 1)
    assert.ok((await invoke(['list', '--scope', 'archived', '--dir', 'records'], root)).code === 1)
    assert.ok((await invoke(['list', '--include-deadbeef', '--dir', 'records'], root)).code === 1)

    // CLI restore, archive --establish, and list --include-deadbeef.
    const restored = await invoke(['restore', 'opt-out', '--dir', 'records', '--json'], root)
    assert.equal(restored.code, 0)
    assert.equal((JSON.parse(restored.out) as { destination: string }).destination, 'records/2026-12-24-opt-out')
    assert.ok((await invoke(['archive', 'opt-out', '--establish', '--force-placeholder', '--dir', 'records'], root)).code === 1)
    const arcBack = await invoke(['archive', 'opt-out', '--dir', 'records'], root)
    assert.equal(arcBack.code, 0)
    writeFileSync(join(root, 'records', '2026-12-24-alpha', 'extra.md'), '# Extra\n', 'utf8')
    const estArc = await invoke(['archive', 'alpha', '--drop-scratch', '--establish', '--dir', 'records', '--json'], root)
    assert.equal(estArc.code, 0)
    assert.equal((JSON.parse(estArc.out) as { establishedPlaceholder: boolean; bucket: string }).establishedPlaceholder, true)
    assert.equal((JSON.parse(estArc.out) as { bucket: string }).bucket, 'formal')
    const deadCreate = await invoke(['create', 'discard-me', '--date', '2026-12-24', '--dir', 'records', '--placeholder'], root)
    assert.equal(deadCreate.code, 0)
    assert.equal((await invoke(['archive', 'discard-me', '--dir', 'records'], root)).code, 0)
    const deadList = await invoke(['list', '--archived', '--include-deadbeef', '--dir', 'records', '--json'], root)
    assert.equal(deadList.code, 0)
    assert.ok((JSON.parse(deadList.out) as { records: { name: string; archiveBucket: string }[] }).records.some(r => r.name === '2026-12-24-discard-me' && r.archiveBucket === 'deadbeef'))
    const dryRestoreDead = await invoke(['restore', 'discard-me', '--establish', '--dry-run', '--dir', 'records', '--json'], root)
    assert.equal(dryRestoreDead.code, 0)
    assert.equal((JSON.parse(dryRestoreDead.out) as { establishedPlaceholder: boolean; dryRun: boolean }).dryRun, true)
    const restoreDead = await invoke(['restore', 'discard-me', '--establish', '--dir', 'records', '--json'], root)
    assert.equal(restoreDead.code, 0)
    assert.equal((JSON.parse(restoreDead.out) as { destination: string; establishedPlaceholder: boolean }).establishedPlaceholder, true)
    const handoffArchived = await invoke(['handoff', '--task', 'opt-out', '--dir', 'records', '--locale', 'en', '--json'], root)
    assert.equal(handoffArchived.code, 0)
    const handoffArchivedJson = JSON.parse(handoffArchived.out) as {
      openingText: string
      targets: { kind: string; subpath: string }[]
    }
    assert.equal('archived' in handoffArchivedJson, false)
    assert.ok(handoffArchivedJson.openingText.includes('Read the referenced context above'))
    assert.deepEqual(
      handoffArchivedJson.targets.map(t => ({ kind: t.kind, subpath: t.subpath })),
      [{ kind: 'directory', subpath: '2026/2026-12-24-opt-out/' }],
    )
    assert.ok((await invoke(['unknown-cmd'], root)).code === 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dist/cli.js runs directly as a Node executable', () => {
  assert.ok(execFileSync(process.execPath, [CLI_BIN, 'prompt', '--dir', 'tasks'], { encoding: 'utf8' }).includes('File-based context continuation (`tasks/`)'))
})

test('runCli applies .dsh/context-continuation.json defaults and lets explicit flags override them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-cli-ws-'))
  try {
    mkdirSync(join(root, '.dsh'), { recursive: true })
    writeFileSync(join(root, '.dsh', 'context-continuation.json'), JSON.stringify({
      contextDir: 'ws-notes',
      archiveRootDir: 'ws-history',
      placeholderByDefault: true,
      requireTemplate: true,
      opening: { mode: 'custom', template: 'Resume {{dir}}/' },
    }), 'utf8')

    const promptWs = await invoke(['prompt', '--json'], root)
    const promptJson = JSON.parse(promptWs.out) as { contextDir: string; placeholderByDefault: boolean; prompt: string }
    assert.equal(promptJson.contextDir, 'ws-notes')
    assert.equal(promptJson.placeholderByDefault, true)
    assert.ok(promptJson.prompt.includes('ws-notes/') && promptJson.prompt.includes('.deadbeef'))

    // requireTemplate from workspace config rejects create without _template/README.md.
    const blocked = await invoke(['create', 'missing-tpl', '--date', '2026-12-25'], root)
    assert.ok(blocked.code === 1 && blocked.err.includes('Task template is missing'))

    mkdirSync(join(root, 'ws-notes', '_template'), { recursive: true })
    writeFileSync(join(root, 'ws-notes', '_template', 'README.md'), '# {{title}}\n- Status: {{status}}\n', 'utf8')
    const created = await invoke(['create', 'ws-item', '--date', '2026-12-25', '--json'], root)
    assert.equal(created.code, 0)
    assert.equal((JSON.parse(created.out) as { placeholderPath?: string }).placeholderPath, 'ws-notes/2026-12-25-ws-item/.deadbeef')

    const handoffWs = await invoke(['handoff', '--task', 'ws-item', '--json'], root)
    assert.equal((JSON.parse(handoffWs.out) as { openingText: string }).openingText, 'Resume ws-notes/')

    const wsList = await invoke(['list', '--json'], root)
    assert.equal((JSON.parse(wsList.out) as { archiveDir: string }).archiveDir, 'ws-history/ws-notes')

    // Explicit flags override workspace config (including --archive-dir) while unspecified requireTemplate remains inherited.
    const overrideBlocked = await invoke(['create', 'flag-win', '--dir', 'alt', '--no-placeholder', '--date', '2026-12-25', '--json'], root)
    assert.ok(overrideBlocked.code === 1 && overrideBlocked.err.includes('Task template is missing'))
    mkdirSync(join(root, 'alt', '_template'), { recursive: true })
    writeFileSync(join(root, 'alt', '_template', 'README.md'), '# {{title}}\n- Status: {{status}}\n', 'utf8')
    const override = await invoke(['create', 'flag-win', '--dir', 'alt', '--no-placeholder', '--date', '2026-12-25', '--json'], root)
    assert.equal(override.code, 0)
    const overrideJson = JSON.parse(override.out) as { contextDir: string; placeholderPath?: string }
    assert.equal(overrideJson.contextDir, 'alt')
    assert.equal(overrideJson.placeholderPath, undefined)
    const arcOverride = await invoke(['archive', 'flag-win', '--dir', 'alt', '--archive-dir', 'cli-arc', '--json'], root)
    assert.equal(arcOverride.code, 0)
    assert.equal((JSON.parse(arcOverride.out) as { destination: string }).destination, 'cli-arc/alt/2026/2026-12-25-flag-win')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
