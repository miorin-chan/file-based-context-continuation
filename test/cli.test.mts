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
  const root = mkdtempSync(join(tmpdir(), 'fbcs-cli-'))
  try {
    const promptRes = await invoke(['prompt', '--dir', 'records'], root)
    assert.equal(promptRes.code, 0)
    assert.ok(promptRes.out.includes('records/'))

    const newRes = await invoke(['new', 'alpha', '--title', 'Alpha Work', '--date', '2026-12-24', '--dir', 'records', '--json'], root)
    assert.equal(newRes.code, 0)
    const created = JSON.parse(newRes.out) as { name: string; readmePath: string }
    assert.equal(created.name, '2026-12-24-alpha')
    writeFileSync(join(root, 'records', created.name, 'plan.md'), '# Plan\n', 'utf8')

    const listRes = await invoke(['list', '--dir', 'records'], root)
    assert.equal(listRes.code, 0)
    assert.ok(listRes.out.includes('2026-12-24-alpha'))
    assert.ok(listRes.out.includes('Alpha Work'))

    const extractRes = await invoke(['extract', '--stdin', '--dir', 'records', '--json'], root, '[Plan](records/2026-12-24-alpha/plan.md) [Out](other/x.md)')
    assert.equal(extractRes.code, 0)
    assert.equal((JSON.parse(extractRes.out) as { files: unknown[] }).files.length, 1)

    const handoffRes = await invoke(['handoff', 'alpha', '--dir', 'records', '--locale', 'en'], root)
    assert.equal(handoffRes.code, 0)
    assert.ok(handoffRes.out.includes('README.md'))
    assert.ok(handoffRes.out.includes('plan.md'))
    assert.ok(handoffRes.out.includes('Read the referenced context files'))

    const auditRes = await invoke(['audit', '--dir', 'records'], root)
    assert.equal(auditRes.code, 0)
    assert.ok(auditRes.out.includes('ok: 0 duplicate(s)'))

    const archiveRes = await invoke(['archive', created.name, '--dir', 'records', '--json'], root)
    assert.equal(archiveRes.code, 0)
    assert.equal((JSON.parse(archiveRes.out) as { destination: string }).destination, 'archive/records/2026/2026-12-24-alpha')

    const badRes = await invoke(['unknown-cmd'], root)
    assert.equal(badRes.code, 1)
    assert.ok(badRes.err.includes('Unknown command'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dist/cli.js runs directly as a Node executable', () => {
  const output = execFileSync(process.execPath, [CLI_BIN, 'prompt', '--dir', 'tasks'], { encoding: 'utf8' })
  assert.ok(output.includes('File-based context switching (`tasks/`)'))
})
