import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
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

test('runCli wires flags and output formats across prompt, lifecycle, extract, handoff, and audit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fbcc-cli-'))
  try {
    const promptDefault = await invoke(['prompt', '--dir', 'records'], root)
    assert.ok(promptDefault.code === 0 && promptDefault.out.includes('records/') && !promptDefault.out.includes('.deadbeef'))
    const promptCustom = await invoke(['prompt', '--dir', 'records', '--prompt', 'Custom rule {{dir}}/', '--json'], root)
    assert.equal(promptCustom.code, 0)
    assert.deepEqual(JSON.parse(promptCustom.out), {
      ok: true,
      action: 'prompt',
      contextDir: 'records',
      placeholderByDefault: false,
      prompt: 'Custom rule records/',
    })
    const promptStub = await invoke(['prompt', '--dir', 'records', '--placeholder-by-default'], root)
    assert.ok(promptStub.code === 0 && promptStub.out.includes('.deadbeef'))

    const stubText = await invoke(['create', 'alpha', '--title', 'Alpha Work', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default'], root)
    assert.ok(stubText.code === 0 && stubText.out.includes('Next: Keep') && stubText.out.includes('fbcc establish'))
    const activeJson = await invoke(['create', 'opt-out', '--date', '2026-12-24', '--dir', 'records', '--placeholder-by-default', '--no-placeholder', '--json'], root)
    assert.equal(activeJson.code, 0)
    const activePayload = JSON.parse(activeJson.out) as { ok: boolean; action: string; contextDir: string; placeholderPath?: string }
    assert.equal(activePayload.ok, true)
    assert.equal(activePayload.action, 'create')
    assert.equal(activePayload.contextDir, 'records')
    assert.equal(activePayload.placeholderPath, undefined)

    const est = await invoke(['establish', 'alpha', '--dir', 'records'], root)
    assert.ok(est.code === 0 && est.out.includes('removed .deadbeef'))
    const list = await invoke(['list', '--dir', 'records'], root)
    assert.ok(list.code === 0 && list.out.includes('2026-12-24-alpha') && list.out.includes('Alpha Work'))

    const sampleMd = 'Earlier [Old](records/2026-01-01-old/README.md).\n\nMiddle note.\n\n[Dir](records/2026-12-24-alpha/) [Plan](records/2026-12-24-alpha/plan.md) [Out](other/x.md)'
    const extract = await invoke(['extract', '--stdin', '--dir', 'records', '--json'], root, sampleMd)
    assert.equal(extract.code, 0)
    assert.deepEqual(
      (JSON.parse(extract.out) as { targets: { kind: string; label: string }[] }).targets.map(t => ({ kind: t.kind, label: t.label })),
      [{ kind: 'directory', label: '2026-12-24-alpha/' }, { kind: 'file', label: 'plan.md' }],
    )
    const extractAll = await invoke(['extract', '--stdin', '--all', '--dir', 'records', '--json'], root, sampleMd)
    assert.equal((JSON.parse(extractAll.out) as { targets: unknown[] }).targets.length, 3)
    const handoff = await invoke(['handoff', 'alpha', '--dir', 'records', '--locale', 'en'], root)
    assert.equal(handoff.out.trim(), `@${root}/records/2026-12-24-alpha/\n\nRead the referenced context above to pick up the goal, confirmed decisions, and remaining items, then continue.`)
    const handoffPath = await invoke(['handoff', '--path', 'records/2026-12-24-alpha', '--dir', 'records', '--locale', 'en', '--json'], root)
    assert.equal(handoffPath.code, 0)
    const handoffPayload = JSON.parse(handoffPath.out) as { ok: boolean; action: string; targets: { kind: string; label: string }[] }
    assert.equal(handoffPayload.ok, true)
    assert.equal(handoffPayload.action, 'handoff')
    assert.deepEqual(handoffPayload.targets.map(t => ({ kind: t.kind, label: t.label })), [{ kind: 'directory', label: '2026-12-24-alpha/' }])

    const badAudit = await invoke(['archive', '--audit', 'alpha', '--dir', 'records'], root)
    assert.ok(badAudit.code === 1 && badAudit.err.includes('--audit cannot be combined'))
    const audit = await invoke(['archive', '--audit', '--dir', 'records', '--archive-dir', 'old'], root)
    assert.ok(audit.code === 0 && audit.out.includes('ok: 0 duplicate(s)'))
    const archived = await invoke(['archive', '2026-12-24-alpha', '--dir', 'records', '--archive-dir', 'old', '--json'], root)
    assert.equal((JSON.parse(archived.out) as { destination: string }).destination, 'old/records/2026/2026-12-24-alpha')

    const badCmd = await invoke(['unknown-cmd'], root)
    assert.ok(badCmd.code === 1 && badCmd.err.includes('Unknown command'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dist/cli.js runs directly as a Node executable', () => {
  assert.ok(execFileSync(process.execPath, [CLI_BIN, 'prompt', '--dir', 'tasks'], { encoding: 'utf8' }).includes('File-based context continuation (`tasks/`)'))
})
