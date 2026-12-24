#!/usr/bin/env node
/**
 * `fbcc` CLI for file-based context continuation and task-record lifecycle.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  DEFAULT_CONTEXT_DIR,
  resolvePromptText,
  templateConfigFromOptionalString,
} from './core/config.js'
import { extractContextTargets } from './core/links.js'
import { attachMcpStreams } from './mcp/index.js'
import {
  archiveTaskRecord,
  auditTaskRecords,
  createTaskRecord,
  establishTaskRecord,
  listTaskRecords,
  nextStepForPlaceholderCreate,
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
  'Usage: fbcc <command> [options]',
  '',
  'Commands:',
  '  prompt                                    Print the resolved system-prompt section',
  '  extract [<markdown-file>] [--stdin] [--all] Extract links inside the context directory',
  '  handoff [<task-or-md-file>] [--stdin]       Build @path mentions and opening prompt',
  '  create <slug> [--title <t>] [--placeholder] Create a dated task record directory',
  '  establish <task> [--dry-run]              Promote a .deadbeef placeholder to active',
  '  list                                      List active dated task records',
  '  archive <task> [--drop-scratch]           Archive an active task directory',
  '  audit                                     Check duplicates, scratch/, and placeholders',
  '  mcp [--locale <lang>]                     Run the zero-dependency stdio MCP server',
  '',
  'Common options: --dir <dir> (default: tasks), --archive-dir <dir>, --cwd <dir>, --placeholder-by-default, --json, --dry-run',
  'Create options: --title <text>, --date YYYY-MM-DD, --placeholder, --no-placeholder, --require-template, --template <path>',
  'Archive options: --drop-scratch, --force-placeholder, --longer-than-usual-deadbeef, --audit',
  'Env: FBCC_PLACEHOLDER_BY_DEFAULT=1 enables placeholder-by-default mode',
].join('\n')

function writeLine(stream: Writable, text: string): void {
  stream.write(text.endsWith('\n') ? text : `${text}\n`)
}

function previewList(items: readonly string[], limit = 5): string {
  const shown = items.slice(0, limit).join(', ')
  return items.length > limit ? `${shown}, +${items.length - limit} more` : shown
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

function printAuditReport(
  report: ReturnType<typeof auditTaskRecords>,
  asJson: boolean,
  stdout: Writable,
  stderr: Writable,
): number {
  if (asJson) {
    writeLine(stdout, JSON.stringify(report, null, 2))
  } else {
    for (const dup of report.duplicates) {
      writeLine(stderr, `duplicate: ${dup.taskDir} also exists at ${dup.archiveDir}`)
    }
    for (const item of report.nonEmptyScratch) {
      writeLine(stderr, `non-empty scratch: ${item.scratchDir} (${item.entries.length} entries: ${previewList(item.entries)})`)
    }
    for (const item of report.placeholders) {
      const state = item.assessment.looksLikePlaceholder
        ? `unestablished (${item.assessment.substantiveLines} line(s), ${item.assessment.substantiveChars} char(s) beyond template)`
        : `established: ${item.assessment.reasons.join('; ')}`
      writeLine(stderr, `warning: placeholder ${item.taskDir} (${state})`)
    }
    if (report.duplicates.length > 0 || report.nonEmptyScratch.length > 0) {
      writeLine(
        stderr,
        `audit failed: ${report.duplicates.length} duplicate(s), ${report.nonEmptyScratch.length} non-empty scratch dir(s), ${report.placeholders.length} placeholder warning(s)`,
      )
    } else {
      writeLine(
        stdout,
        `ok: 0 duplicate(s), 0 non-empty scratch dir(s), ${report.placeholders.length} placeholder warning(s)`,
      )
    }
  }
  return report.duplicates.length > 0 || report.nonEmptyScratch.length > 0 ? 1 : 0
}

/** Run the `fbcc` CLI and return its process exit code. */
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
        'archive-dir': { type: 'string' },
        cwd: { type: 'string' },
        title: { type: 'string' },
        date: { type: 'string' },
        template: { type: 'string' },
        opening: { type: 'string' },
        locale: { type: 'string' },
        stdin: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        placeholder: { type: 'boolean', default: false },
        'no-placeholder': { type: 'boolean', default: false },
        'placeholder-by-default': { type: 'boolean', default: false },
        'require-template': { type: 'boolean', default: false },
        'drop-scratch': { type: 'boolean', default: false },
        'force-placeholder': { type: 'boolean', default: false },
        'longer-than-usual-deadbeef': { type: 'boolean', default: false },
        audit: { type: 'boolean', default: false },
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
  const archiveRootDir = asString(values['archive-dir'])
  const defaultPlaceholder = Boolean(values['placeholder-by-default'])
    || /^(?:1|true)$/i.test(process.env.FBCC_PLACEHOLDER_BY_DEFAULT ?? '')
  const asJson = Boolean(values.json)

  try {
    switch (command) {
      case 'prompt': {
        const text = resolvePromptText({ contextDir, placeholderByDefault: defaultPlaceholder })
        writeLine(stdout, asJson ? JSON.stringify({ contextDir, placeholderByDefault: defaultPlaceholder, prompt: text }, null, 2) : text)
        return 0
      }

      case 'extract': {
        const markdown = values.stdin || positionals.length === 0
          ? await readStreamText(stdin)
          : readFileSync(resolve(rootDir, positionals[0]!), 'utf8')
        const targets = extractContextTargets({
          markdown,
          contextDir,
          cwd: rootDir,
          scope: values.all ? 'all' : 'trailing',
        })
        if (asJson) {
          writeLine(stdout, JSON.stringify({ contextDir, targets }, null, 2))
        } else {
          for (const target of targets) writeLine(stdout, target.mention)
        }
        return 0
      }

      case 'handoff': {
        const opening = templateConfigFromOptionalString(asString(values.opening))
        const baseHandoff = {
          rootDir,
          contextDir,
          opening,
          locale: asString(values.locale),
          scope: values.all ? 'all' as const : 'trailing' as const,
        }
        const arg = positionals[0]
        const source = values.stdin || arg === undefined
          ? { markdown: await readStreamText(stdin) }
          : existsSync(resolve(rootDir, arg)) && /\.mdx?$|\.markdown$|\.txt$/i.test(arg)
            ? { markdown: readFileSync(resolve(rootDir, arg), 'utf8') }
            : { task: arg }
        const result = resolveHandoffTarget({ ...baseHandoff, ...source })
        writeLine(stdout, asJson ? JSON.stringify(result, null, 2) : result.promptText)
        return 0
      }

      case 'create': {
        if (positionals.length !== 1) {
          throw new Error('Usage: fbcc create <slug> [--title <title>] [--date YYYY-MM-DD] [--placeholder] [--require-template] [--template <path>]')
        }
        const result = createTaskRecord({
          rootDir,
          contextDir,
          archiveRootDir,
          slug: positionals[0]!,
          title: asString(values.title),
          date: asString(values.date),
          placeholder: values['no-placeholder']
            ? false
            : (Boolean(values.placeholder) || defaultPlaceholder),
          requireTemplate: Boolean(values['require-template']),
          templatePath: asString(values.template),
          dryRun: Boolean(values['dry-run']),
        })
        if (asJson) {
          writeLine(stdout, JSON.stringify(result, null, 2))
        } else {
          const prefix = result.dryRun ? '[dry-run] ' : ''
          const marker = result.placeholderPath ? ` (placeholder: ${result.placeholderPath})` : ''
          writeLine(stdout, `${prefix}created ${result.readmePath}${marker}`)
          if (result.placeholderPath !== undefined) {
            writeLine(
              stdout,
              `${prefix}next: ${nextStepForPlaceholderCreate(result.taskDir, 'cli', result.placeholderPath)}`,
            )
          }
        }
        return 0
      }

      case 'establish': {
        if (positionals.length !== 1) {
          throw new Error('Usage: fbcc establish <task> [--dry-run]')
        }
        const result = establishTaskRecord({
          rootDir,
          contextDir,
          task: positionals[0]!,
          dryRun: Boolean(values['dry-run']),
        })
        if (asJson) {
          writeLine(stdout, JSON.stringify(result, null, 2))
        } else {
          const prefix = result.dryRun ? '[dry-run] ' : ''
          const notes = [
            result.hadPlaceholder ? 'removed .deadbeef' : 'no .deadbeef marker',
            result.updatedStatus ? 'status promoted' : 'status unchanged',
          ].join(', ')
          writeLine(stdout, `${prefix}established ${result.taskDir} (${notes})`)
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
        if (values.audit) {
          if (
            positionals.length > 0
            || values['drop-scratch']
            || values['force-placeholder']
            || values['longer-than-usual-deadbeef']
            || values['dry-run']
          ) {
            throw new Error('--audit cannot be combined with task arguments or archive mutation flags.')
          }
          const report = auditTaskRecords({ rootDir, contextDir, archiveRootDir })
          return printAuditReport(report, asJson, stdout, stderr)
        }
        if (positionals.length !== 1) {
          throw new Error('Usage: fbcc archive <task> [--drop-scratch] [--force-placeholder] [--longer-than-usual-deadbeef] [--dry-run]')
        }
        const result = archiveTaskRecord({
          rootDir,
          contextDir,
          archiveRootDir,
          task: positionals[0]!,
          dropScratch: Boolean(values['drop-scratch']),
          forcePlaceholder: Boolean(values['force-placeholder']),
          longerThanUsualDeadbeef: Boolean(values['longer-than-usual-deadbeef']),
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
        const report = auditTaskRecords({ rootDir, contextDir, archiveRootDir })
        return printAuditReport(report, asJson, stdout, stderr)
      }

      case 'mcp': {
        await attachMcpStreams(stdin, stdout, {
          rootDir,
          contextDir,
          placeholderByDefault: defaultPlaceholder,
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
