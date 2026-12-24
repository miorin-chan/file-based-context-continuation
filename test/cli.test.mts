import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  if (stdinText !== '') stdin.end(stdinText)
  else stdin.end()
  const code = await runCli(argv, { stdin, stdout, stderr, cwd })
  return { code, out, err }
}

test('runCli covers prompt, new, list, extract, handoff, archive, and audit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-cli-'))
  try {
    const promptRes = await invoke(['prompt', '--dir', 'records'], root)
    assert.equal(promptRes.code, 0)
    assert.ok(promptRes.out.includes('records/'))
    assert.ok(!promptRes.out.includes('.deadbeef'))

    const placeholderPrompt = await invoke(['prompt', '--dir', 'records', '--placeholder-by-default'], root)
    assert.equal(placeholderPrompt.code, 0)
    assert.ok(placeholderPrompt.out.includes('.deadbeef'))

    const defaultPlaceholderCreate = await invoke(['new', 'opt-in', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default', '--json'], root)
    assert.equal(defaultPlaceholderCreate.code, 0)
    assert.ok((JSON.parse(defaultPlaceholderCreate.out) as { placeholderPath?: string }).placeholderPath?.endsWith('.deadbeef'))

    const textPlaceholderCreate = await invoke(['new', 'opt-in-text', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default'], root)
    assert.equal(textPlaceholderCreate.code, 0)
    assert.ok(textPlaceholderCreate.out.includes('next: keep'))
    assert.ok(textPlaceholderCreate.out.includes('fbcc establish'))

    const overriddenActiveCreate = await invoke(['new', 'opt-out', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default', '--no-placeholder', '--json'], root)
    assert.equal(overriddenActiveCreate.code, 0)
    assert.equal((JSON.parse(overriddenActiveCreate.out) as { placeholderPath?: string }).placeholderPath, undefined)

    const newRes = await invoke(['new', 'alpha', '--title', 'Alpha Work', '--date', '2026-12-24', '--dir', 'records', '--placeholder', '--json'], root)
    assert.equal(newRes.code, 0)
    const created = JSON.parse(newRes.out) as { name: string; readmePath: string; placeholderPath: string }
    assert.equal(created.name, '2026-12-24-alpha')
    assert.ok(created.placeholderPath.endsWith('.deadbeef'))
    writeFileSync(join(root, 'records', created.name, 'plan.md'), '# Plan\n', 'utf8')

    const estRes = await invoke(['establish', 'alpha', '--dir', 'records'], root)
    assert.equal(estRes.code, 0)
    assert.ok(estRes.out.includes('removed .deadbeef'))

    const requireTplRes = await invoke(['new', 'missing-tpl', '--dir', 'records', '--require-template'], root)
    assert.equal(requireTplRes.code, 1)
    assert.ok(requireTplRes.err.includes('Task template is missing'))

    const badAuditCombo = await invoke(['archive', '--audit', 'alpha', '--dir', 'records'], root)
    assert.equal(badAuditCombo.code, 1)
    assert.ok(badAuditCombo.err.includes('--audit cannot be combined'))

    const listRes = await invoke(['list', '--dir', 'records'], root)
    assert.equal(listRes.code, 0)
    assert.ok(listRes.out.includes('2026-12-24-alpha'))
    assert.ok(listRes.out.includes('Alpha Work'))

    const extractRes = await invoke(['extract', '--stdin', '--dir', 'records', '--json'], root, '[Dir](records/2026-12-24-alpha/) [Plan](records/2026-12-24-alpha/plan.md) [Out](other/x.md)')
    assert.equal(extractRes.code, 0)
    assert.deepEqual(
      (JSON.parse(extractRes.out) as { targets: { kind: string; label: string }[] }).targets.map(t => ({ kind: t.kind, label: t.label })),
      [
        { kind: 'directory', label: '2026-12-24-alpha/' },
        { kind: 'file', label: 'plan.md' },
      ],
    )

    const handoffRes = await invoke(['handoff', 'alpha', '--dir', 'records', '--locale', 'en'], root)
    assert.equal(handoffRes.code, 0)
    assert.equal(
      handoffRes.out.trim(),
      `@${root}/records/2026-12-24-alpha/\n\nRead the referenced context above to pick up the goal, confirmed decisions, and remaining items, then continue.`,
    )

    const auditRes = await invoke(['archive', '--audit', '--dir', 'records', '--archive-dir', 'old'], root)
    assert.equal(auditRes.code, 0)
    assert.ok(auditRes.out.includes('ok: 0 duplicate(s)'))

    const archiveRes = await invoke(['archive', created.name, '--dir', 'records', '--archive-dir', 'old', '--json'], root)
    assert.equal(archiveRes.code, 0)
    assert.equal((JSON.parse(archiveRes.out) as { destination: string }).destination, 'old/records/2026/2026-12-24-alpha')

    const heavy = await invoke(['new', 'heavy', '--date', '2026-12-24', '--dir', 'records', '--placeholder', '--json'], root)
    assert.equal(heavy.code, 0)
    writeFileSync(join(root, 'records', '2026-12-24-heavy', 'extra.md'), 'extra', 'utf8')
    const blocked = await invoke(['archive', '2026-12-24-heavy', '--dir', 'records', '--archive-dir', 'old'], root)
    assert.equal(blocked.code, 1)
    assert.ok(blocked.err.includes('--longer-than-usual-deadbeef'))
    const forced = await invoke(['archive', '2026-12-24-heavy', '--dir', 'records', '--archive-dir', 'old', '--longer-than-usual-deadbeef', '--json'], root)
    assert.equal(forced.code, 0)
    assert.equal((JSON.parse(forced.out) as { forcedPlaceholder: boolean }).forcedPlaceholder, true)

    const badRes = await invoke(['unknown-cmd'], root)
    assert.equal(badRes.code, 1)
    assert.ok(badRes.err.includes('Unknown command'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dist/cli.js runs directly as a Node executable', () => {
  const output = execFileSync(process.execPath, [CLI_BIN, 'prompt', '--dir', 'tasks'], { encoding: 'utf8' })
  assert.ok(output.includes('File-based context continuation (`tasks/`)'))
})
