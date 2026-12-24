#!/usr/bin/env node
/**
 * `fbcs` CLI for file-based context switching and task-record lifecycle.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DEFAULT_CONTEXT_DIR, resolvePromptText } from './core/config.js'
import { extractContextFiles } from './core/links.js'
import { attachMcpStreams } from './mcp/index.js'
import {
  archiveTaskRecord,
  auditTaskRecords,
  createTaskRecord,
  listTaskRecords,
  resolveHandoffTarget,
} from './node/records.js'

/** I/O overrides accepted by {@link runCli} for programmatic execution and testing. */
export interface CliIo {
  readonly stdin?: Readable
  readonly stdout?: Writable
  readonly stderr?: Writable
  readonly cwd?: string
}

const USAGE = [
  'Usage: fbcs <command> [options]',
  '',
  'Commands:',
  '  prompt                                    Print the resolved system-prompt section',
  '  extract [<markdown-file>] [--stdin]       Extract links inside the context directory',
  '  handoff [<task-or-md-file>] [--stdin]     Build @file mentions and opening prompt',
  '  new <slug> [--title <t>] [--placeholder]  Create a dated task record directory',
  '  list                                      List active dated task records',
  '  archive <task> [--drop-scratch]           Archive an active task directory',
  '  audit                                     Check duplicates, scratch/, and placeholders',
  '  mcp [--locale <lang>]                     Run the zero-dependency stdio MCP server',
  '',
  'Common options: --dir <dir> (default: tasks), --cwd <dir>, --json, --dry-run',
].join('\n')

function writeLine(stream: Writable, text: string): void {
  stream.write(text.endsWith('\n') ? text : `${text}\n`)
}

async function readStreamText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Run the `fbcs` CLI and return its process exit code. */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdin = io.stdin ?? process.stdin
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const baseCwd = io.cwd ?? process.cwd()

  const [command, ...rest] = argv
  if (command === undefined || command === '-h' || command === '--help' || command === 'help') {
    writeLine(stdout, USAGE)
    return 0
  }

  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        dir: { type: 'string' },
        cwd: { type: 'string' },
        title: { type: 'string' },
        date: { type: 'string' },
        opening: { type: 'string' },
        locale: { type: 'string' },
        stdin: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        placeholder: { type: 'boolean', default: false },
        'drop-scratch': { type: 'boolean', default: false },
        'force-placeholder': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
    })
  } catch (error) {
    writeLine(stderr, error instanceof Error ? error.message : String(error))
    writeLine(stderr, USAGE)
    return 1
  }

  const { values, positionals } = parsed
  if (values.help) {
    writeLine(stdout, USAGE)
    return 0
  }

  const rootDir = resolve(baseCwd, asString(values.cwd) ?? '.')
  const contextDir = asString(values.dir) ?? DEFAULT_CONTEXT_DIR
  const asJson = Boolean(values.json)

  try {
    switch (command) {
      case 'prompt': {
        const text = resolvePromptText({ contextDir })
        writeLine(stdout, asJson ? JSON.stringify({ contextDir, prompt: text }, null, 2) : text)
        return 0
      }

      case 'extract': {
        const markdown = values.stdin || positionals.length === 0
          ? await readStreamText(stdin)
          : readFileSync(resolve(rootDir, positionals[0]!), 'utf8')
        const files = extractContextFiles({ markdown, contextDir, cwd: rootDir })
        if (asJson) {
          writeLine(stdout, JSON.stringify({ contextDir, files }, null, 2))
        } else {
          for (const file of files) writeLine(stdout, file.mention)
        }
        return 0
      }

      case 'handoff': {
        const opening = asString(values.opening)
        const locale = asString(values.locale)
        let targetOpts: Parameters<typeof resolveHandoffTarget>[0]
        if (values.stdin || positionals.length === 0) {
          targetOpts = {
            rootDir,
            contextDir,
            markdown: await readStreamText(stdin),
            openingTemplate: opening,
            hasOpeningOverride: opening !== undefined,
            locale,
          }
        } else {
          const arg = positionals[0]!
          const maybeFile = resolve(rootDir, arg)
          if (existsSync(maybeFile) && /\.mdx?$|\.markdown$|\.txt$/i.test(arg)) {
            targetOpts = {
              rootDir,
              contextDir,
              markdown: readFileSync(maybeFile, 'utf8'),
              openingTemplate: opening,
              hasOpeningOverride: opening !== undefined,
              locale,
            }
          } else {
            targetOpts = {
              rootDir,
              contextDir,
              task: arg,
              openingTemplate: opening,
              hasOpeningOverride: opening !== undefined,
              locale,
            }
          }
        }
        const result = resolveHandoffTarget(targetOpts)
        writeLine(stdout, asJson ? JSON.stringify(result, null, 2) : result.promptText)
        return 0
      }

      case 'new': {
        if (positionals.length !== 1) {
          throw new Error('Usage: fbcs new <slug> [--title <title>] [--date YYYY-MM-DD] [--placeholder]')
        }
        const result = createTaskRecord({
          rootDir,
          contextDir,
          slug: positionals[0]!,
          title: asString(values.title),
          date: asString(values.date),
          placeholder: Boolean(values.placeholder),
          dryRun: Boolean(values['dry-run']),
        })
        if (asJson) {
          writeLine(stdout, JSON.stringify(result, null, 2))
        } else {
          const prefix = result.dryRun ? '[dry-run] ' : ''
          const marker = result.placeholderPath ? ` (placeholder: ${result.placeholderPath})` : ''
          writeLine(stdout, `${prefix}created ${result.readmePath}${marker}`)
        }
        return 0
      }

      case 'list': {
        const records = listTaskRecords({ rootDir, contextDir })
        if (asJson) {
          writeLine(stdout, JSON.stringify({ contextDir, records }, null, 2))
        } else if (records.length === 0) {
          writeLine(stdout, `No active task records under ${contextDir}/.`)
        } else {
          for (const record of records) {
            const meta = [record.status, record.hasPlaceholder ? 'placeholder' : '', record.scratchEntries > 0 ? `scratch=${record.scratchEntries}` : '']
              .filter(Boolean)
              .join(', ')
            writeLine(stdout, `${record.name}${meta ? ` [${meta}]` : ''} — ${record.title}`)
          }
        }
        return 0
      }

      case 'archive': {
        if (positionals.length !== 1) {
          throw new Error('Usage: fbcs archive <task> [--drop-scratch] [--force-placeholder] [--dry-run]')
        }
        const result = archiveTaskRecord({
          rootDir,
          contextDir,
          task: positionals[0]!,
          dropScratch: Boolean(values['drop-scratch']),
          forcePlaceholder: Boolean(values['force-placeholder']),
          dryRun: Boolean(values['dry-run']),
        })
        if (asJson) {
          writeLine(stdout, JSON.stringify(result, null, 2))
        } else {
          const prefix = result.dryRun ? '[dry-run] ' : ''
          const label = result.bucket === 'deadbeef' ? 'archived placeholder' : 'archived'
          writeLine(stdout, `${prefix}${label} ${result.source} -> ${result.destination}`)
          if (result.droppedScratchEntries.length > 0) {
            writeLine(stdout, `${prefix}dropped ${result.droppedScratchEntries.length} scratch entries`)
          }
          for (const ref of result.externalReferences) {
            writeLine(stderr, `${prefix}warning: external reference to ${result.source} at ${ref.file}:${ref.line} (update to ${result.destination})`)
          }
        }
        return 0
      }

      case 'audit': {
        const report = auditTaskRecords({ rootDir, contextDir })
        if (asJson) {
          writeLine(stdout, JSON.stringify(report, null, 2))
        } else {
          for (const dup of report.duplicates) {
            writeLine(stderr, `duplicate: ${dup.taskDir} also exists at ${dup.archiveDir}`)
          }
          for (const item of report.nonEmptyScratch) {
            writeLine(stderr, `non-empty scratch: ${item.scratchDir} (${item.entries.length} entries)`)
          }
          for (const item of report.placeholders) {
            const state = item.assessment.looksLikePlaceholder ? 'unestablished' : `established: ${item.assessment.reasons.join('; ')}`
            writeLine(stderr, `warning: placeholder ${item.taskDir} (${state})`)
          }
          if (report.duplicates.length === 0 && report.nonEmptyScratch.length === 0) {
            writeLine(stdout, `ok: 0 duplicate(s), 0 non-empty scratch dir(s), ${report.placeholders.length} placeholder warning(s)`)
          }
        }
        return report.duplicates.length > 0 || report.nonEmptyScratch.length > 0 ? 1 : 0
      }

      case 'mcp': {
        await attachMcpStreams(stdin, stdout, {
          rootDir,
          contextDir,
          locale: asString(values.locale),
        })
        return 0
      }

      default:
        writeLine(stderr, `Unknown command: ${command}`)
        writeLine(stderr, USAGE)
        return 1
    }
  } catch (error) {
    writeLine(stderr, error instanceof Error ? error.message : String(error))
    return 1
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectEntry()) {
  const code = await runCli(process.argv.slice(2))
  if (code !== 0) process.exitCode = code
}
