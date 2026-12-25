#!/usr/bin/env node
/**
 * `fbcc` CLI as a thin adapter over {@link ContextContinuationService}.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  DEFAULT_CONTEXT_DIR,
  templateConfigFromOptionalString,
} from './core/config.js'
import { ContextContinuationError } from './core/errors.js'
import { attachMcpStreams } from './mcp/index.js'
import { parseContextRecordsArgs } from './node/records.js'
import {
  createContextContinuationService,
  formatContextResult,
  parseExtractLinksArgs,
  parseHandoffArgs,
  type ContextExecutionResult,
} from './node/service.js'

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
  '  prompt [--prompt <template>]                          Print the resolved system-prompt section',
  '  extract [<markdown-file>] [--stdin] [--all] [--no-verify] Extract links inside the context directory',
  '  handoff [<task-or-md-file>] [--task <t>] [--path <p>...] [--stdin] Build @path mentions and opening prompt',
  '  create <slug> [--title <t>] [--placeholder]           Create a dated task record directory',
  '  establish <task> [--dry-run]                          Promote a .deadbeef placeholder to active',
  '  list                                                  List active dated task records',
  '  archive <task> [--drop-scratch]                       Archive an active task directory',
  '  audit                                                 Check duplicates, scratch/, and placeholders',
  '  mcp [--locale <lang>]                                 Run the zero-dependency stdio MCP server',
  '',
  'Common options: --dir <dir> (default: tasks), --archive-dir <dir>, --cwd <dir>, --placeholder-by-default, --prompt <template>, --opening <template>, --json, --dry-run',
  'Create options: --title <text>, --date YYYY-MM-DD, --placeholder, --no-placeholder, --require-template, --template <path>',
  'Archive options: --drop-scratch, --force-placeholder, --longer-than-usual-deadbeef, --audit',
  'Env: FBCC_PLACEHOLDER_BY_DEFAULT=1 enables placeholder-by-default mode',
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

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string')
  return items.length > 0 ? items : undefined
}

function emitCliResult(
  result: ContextExecutionResult,
  asJson: boolean,
  stdout: Writable,
  stderr: Writable,
): number {
  const formatted = formatContextResult(result)
  if (asJson) {
    writeLine(stdout, JSON.stringify(result, null, 2))
    return formatted.exitCode
  }
  for (const line of formatted.lines) writeLine(stdout, line)
  for (const warning of formatted.warnings) writeLine(stderr, warning)
  return formatted.exitCode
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
        prompt: { type: 'string' },
        opening: { type: 'string' },
        task: { type: 'string' },
        path: { type: 'string', multiple: true },
        locale: { type: 'string' },
        stdin: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        'no-verify': { type: 'boolean', default: false },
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
  const prompt = values.prompt !== undefined
    ? templateConfigFromOptionalString(asString(values.prompt))
    : undefined
  const opening = values.opening !== undefined
    ? templateConfigFromOptionalString(asString(values.opening))
    : undefined
  const locale = asString(values.locale)
  const asJson = Boolean(values.json)

  const service = createContextContinuationService({
    rootDir,
    contextDir,
    archiveRootDir,
    placeholderByDefault: defaultPlaceholder,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(opening !== undefined ? { opening } : {}),
    ...(locale !== undefined ? { locale } : {}),
    surface: 'cli',
  })

  try {
    switch (command) {
      case 'prompt':
        return emitCliResult(service.getPrompt(), asJson, stdout, stderr)

      case 'extract': {
        const markdown = values.stdin || positionals.length === 0
          ? await readStreamText(stdin)
          : readFileSync(resolve(rootDir, positionals[0]!), 'utf8')
        const parsedExtract = parseExtractLinksArgs({
          markdown,
          scope: values.all ? 'all' : 'trailing',
          verifyOnDisk: !values['no-verify'],
        })
        if (!parsedExtract.ok) throw new ContextContinuationError(parsedExtract.code, parsedExtract.message)
        return emitCliResult(service.extractLinks(parsedExtract.value), asJson, stdout, stderr)
      }

      case 'handoff': {
        const explicitTask = asString(values.task)
        const explicitPaths = asStringArray(values.path)
        const arg = positionals[0]
        const base: Record<string, unknown> = {
          ...(opening !== undefined ? { opening } : {}),
          ...(locale !== undefined ? { locale } : {}),
          ...(values.all ? { scope: 'all' } : {}),
        }
        let rawHandoff: Record<string, unknown>
        if (values.stdin) {
          if (positionals.length > 0) {
            throw new ContextContinuationError('invalid-input', '--stdin cannot be combined with positional arguments.')
          }
          rawHandoff = {
            ...base,
            markdown: await readStreamText(stdin),
            ...(explicitTask !== undefined ? { task: explicitTask } : {}),
            ...(explicitPaths !== undefined ? { paths: explicitPaths } : {}),
          }
        } else if (explicitTask !== undefined || explicitPaths !== undefined) {
          if (positionals.length > 0) {
            throw new ContextContinuationError('invalid-input', '--task/--path cannot be combined with positional arguments.')
          }
          rawHandoff = {
            ...base,
            ...(explicitTask !== undefined ? { task: explicitTask } : {}),
            ...(explicitPaths !== undefined ? { paths: explicitPaths } : {}),
          }
        } else if (arg === undefined) {
          rawHandoff = { ...base, markdown: await readStreamText(stdin) }
        } else if (positionals.length > 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc handoff [<task-or-md-file>] [--task <task>] [--path <path>...] [--stdin]')
        } else if (existsSync(resolve(rootDir, arg)) && /\.mdx?$|\.markdown$|\.txt$/i.test(arg)) {
          rawHandoff = { ...base, markdown: readFileSync(resolve(rootDir, arg), 'utf8') }
        } else {
          rawHandoff = { ...base, task: arg }
        }
        const parsedHandoff = parseHandoffArgs(rawHandoff)
        if (!parsedHandoff.ok) throw new ContextContinuationError(parsedHandoff.code, parsedHandoff.message)
        return emitCliResult(service.prepareHandoff(parsedHandoff.value), asJson, stdout, stderr)
      }

      case 'create': {
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc create <slug> [--title <title>] [--date YYYY-MM-DD] [--placeholder] [--require-template] [--template <path>]')
        }
        const parsedArgs = parseContextRecordsArgs({
          action: 'create',
          slug: positionals[0],
          title: asString(values.title),
          date: asString(values.date),
          placeholder: values['no-placeholder']
            ? false
            : (values.placeholder ? true : undefined),
          requireTemplate: values['require-template'] ? true : undefined,
          templatePath: asString(values.template),
          dryRun: values['dry-run'] ? true : undefined,
        }, { allowTemplatePath: true })
        if (!parsedArgs.ok) throw new ContextContinuationError(parsedArgs.code, parsedArgs.message)
        return emitCliResult(service.executeRecords(parsedArgs.value), asJson, stdout, stderr)
      }

      case 'establish': {
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc establish <task> [--dry-run]')
        }
        const parsedArgs = parseContextRecordsArgs({
          action: 'establish',
          task: positionals[0],
          dryRun: values['dry-run'] ? true : undefined,
        })
        if (!parsedArgs.ok) throw new ContextContinuationError(parsedArgs.code, parsedArgs.message)
        return emitCliResult(service.executeRecords(parsedArgs.value), asJson, stdout, stderr)
      }

      case 'list':
        return emitCliResult(service.executeRecords({ action: 'list' }), asJson, stdout, stderr)

      case 'archive': {
        if (values.audit) {
          if (
            positionals.length > 0
            || values['drop-scratch']
            || values['force-placeholder']
            || values['longer-than-usual-deadbeef']
            || values['dry-run']
          ) {
            throw new ContextContinuationError('invalid-input', '--audit cannot be combined with task arguments or archive mutation flags.')
          }
          return emitCliResult(service.executeRecords({ action: 'audit' }), asJson, stdout, stderr)
        }
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc archive <task> [--drop-scratch] [--force-placeholder] [--longer-than-usual-deadbeef] [--dry-run]')
        }
        const parsedArgs = parseContextRecordsArgs({
          action: 'archive',
          task: positionals[0],
          dropScratch: values['drop-scratch'] ? true : undefined,
          forcePlaceholder: values['force-placeholder'] ? true : undefined,
          longerThanUsualDeadbeef: values['longer-than-usual-deadbeef'] ? true : undefined,
          dryRun: values['dry-run'] ? true : undefined,
        })
        if (!parsedArgs.ok) throw new ContextContinuationError(parsedArgs.code, parsedArgs.message)
        return emitCliResult(service.executeRecords(parsedArgs.value), asJson, stdout, stderr)
      }

      case 'audit':
        return emitCliResult(service.executeRecords({ action: 'audit' }), asJson, stdout, stderr)

      case 'mcp': {
        await attachMcpStreams(stdin, stdout, {
          rootDir,
          contextDir,
          archiveRootDir,
          placeholderByDefault: defaultPlaceholder,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(opening !== undefined ? { opening } : {}),
          ...(locale !== undefined ? { locale } : {}),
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
