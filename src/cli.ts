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
  templateConfigFromOptionalString,
} from './core/config.js'
import { ContextContinuationError } from './core/errors.js'
import { attachMcpStreams } from './mcp/index.js'
import type { HandoffSource } from './node/records.js'
import {
  createContextContinuationService,
  formatContextResult,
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
  '  list [--archived | --all] [--include-deadbeef]        List active or archived dated records',
  '  archive <task> [--drop-scratch] [--establish]         Archive an active task directory',
  '  restore <task> [--establish] [--dry-run]              Restore an archived task directory',
  '  audit                                                 Check duplicates, scratch/, and placeholders',
  '  mcp [--locale <lang>]                                 Run the zero-dependency stdio MCP server',
  '',
  'Common options: --dir <dir> (default: tasks), --archive-dir <dir>, --cwd <dir>, --placeholder-by-default, --prompt <template>, --opening <template>, --json, --dry-run',
  'Create options: --title <text>, --date YYYY-MM-DD, --placeholder, --no-placeholder, --require-template, --template <path>',
  'Archive/restore options: --drop-scratch, --establish, --force-placeholder',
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

function emitCliResult(result: ContextExecutionResult, asJson: boolean, stdout: Writable, stderr: Writable): number {
  const formatted = formatContextResult(result)
  if (asJson) {
    writeLine(stdout, JSON.stringify(result, null, 2))
    return formatted.exitCode
  }
  for (const line of formatted.lines) writeLine(stdout, line)
  for (const warning of formatted.warnings) writeLine(stderr, warning)
  return formatted.exitCode
}

async function resolveCliHandoffSource(params: {
  readonly rootDir: string
  readonly stdin: Readable
  readonly useStdin: boolean
  readonly task?: string
  readonly paths?: readonly string[]
  readonly positionals: readonly string[]
  readonly scope: 'trailing' | 'all'
}): Promise<HandoffSource> {
  const sources: HandoffSource[] = []
  if (params.useStdin) sources.push({ kind: 'markdown', markdown: await readStreamText(params.stdin), scope: params.scope })
  if (params.task !== undefined) sources.push({ kind: 'task', task: params.task })
  if (params.paths !== undefined && params.paths.length > 0) sources.push({ kind: 'paths', paths: params.paths })
  if (params.positionals.length > 0) {
    if (sources.length > 0) {
      throw new ContextContinuationError('invalid-input', 'Positional arguments cannot be combined with --stdin, --task, or --path.')
    }
    if (params.positionals.length > 1) {
      throw new ContextContinuationError('invalid-input', 'Usage: fbcc handoff [<task-or-md-file>] [--task <task>] [--path <path>...] [--stdin]')
    }
    const arg = params.positionals[0]!
    return existsSync(resolve(params.rootDir, arg)) && /\.mdx?$|\.markdown$|\.txt$/i.test(arg)
      ? { kind: 'markdown', markdown: readFileSync(resolve(params.rootDir, arg), 'utf8'), scope: params.scope }
      : { kind: 'task', task: arg }
  }
  if (sources.length === 0) {
    return { kind: 'markdown', markdown: await readStreamText(params.stdin), scope: params.scope }
  }
  if (sources.length > 1) {
    throw new ContextContinuationError('invalid-input', 'Specify exactly one of --stdin, --task, or --path.')
  }
  return sources[0]!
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
        archived: { type: 'boolean', default: false },
        'include-deadbeef': { type: 'boolean', default: false },
        'no-verify': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        placeholder: { type: 'boolean', default: false },
        'no-placeholder': { type: 'boolean', default: false },
        'placeholder-by-default': { type: 'boolean', default: false },
        'require-template': { type: 'boolean', default: false },
        'drop-scratch': { type: 'boolean', default: false },
        establish: { type: 'boolean', default: false },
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
  const explicitDir = asString(values.dir)
  const archiveRootDir = asString(values['archive-dir'])
  const envPlaceholder = process.env.FBCC_PLACEHOLDER_BY_DEFAULT
  const explicitPlaceholderDefault = values['placeholder-by-default']
    ? true
    : (envPlaceholder !== undefined && envPlaceholder.trim() !== ''
      ? /^(?:1|true)$/i.test(envPlaceholder)
      : undefined)
  const prompt = values.prompt !== undefined ? templateConfigFromOptionalString(asString(values.prompt)) : undefined
  const opening = values.opening !== undefined ? templateConfigFromOptionalString(asString(values.opening)) : undefined
  const locale = asString(values.locale)
  const asJson = Boolean(values.json)
  const scope = values.all ? 'all' : 'trailing'
  const paths = Array.isArray(values.path) ? values.path.filter((p): p is string => typeof p === 'string') : undefined
  const cliOverrides = {
    ...(explicitDir !== undefined ? { contextDir: explicitDir } : {}),
    ...(archiveRootDir !== undefined ? { archiveRootDir } : {}),
    ...(explicitPlaceholderDefault !== undefined ? { placeholderByDefault: explicitPlaceholderDefault } : {}),
  }

  const service = createContextContinuationService({
    rootDir,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(locale !== undefined ? { locale } : {}),
    surface: 'cli',
  })

  try {
    switch (command) {
      case 'prompt':
        return emitCliResult(service.getPrompt(cliOverrides), asJson, stdout, stderr)

      case 'extract': {
        const markdown = values.stdin || positionals.length === 0
          ? await readStreamText(stdin)
          : readFileSync(resolve(rootDir, positionals[0]!), 'utf8')
        return emitCliResult(
          service.extractLinks({ markdown, scope, verifyOnDisk: !values['no-verify'] }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'handoff': {
        const source = await resolveCliHandoffSource({
          rootDir,
          stdin,
          useStdin: Boolean(values.stdin),
          task: asString(values.task),
          paths,
          positionals,
          scope,
        })
        return emitCliResult(
          service.prepareHandoff({ source, ...(opening !== undefined ? { opening } : {}) }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'create': {
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc create <slug> [--title <title>] [--date YYYY-MM-DD] [--placeholder] [--require-template] [--template <path>]')
        }
        return emitCliResult(
          await service.executeRecords({
            action: 'create',
            slug: positionals[0]!,
            title: asString(values.title),
            date: asString(values.date),
            placeholder: values['no-placeholder'] ? false : (values.placeholder ? true : undefined),
            requireTemplate: values['require-template'] ? true : undefined,
            templatePath: asString(values.template),
            dryRun: Boolean(values['dry-run']),
          }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'establish': {
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc establish <task> [--dry-run]')
        }
        return emitCliResult(
          await service.executeRecords({ action: 'establish', task: positionals[0]!, dryRun: Boolean(values['dry-run']) }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'list': {
        if (values.archived && values.all) {
          throw new ContextContinuationError('invalid-input', 'Specify at most one of --archived or --all.')
        }
        const listScope = values.archived ? 'archived' : values.all ? 'all' : undefined
        if (values['include-deadbeef'] && listScope === undefined) {
          throw new ContextContinuationError('invalid-input', '--include-deadbeef requires --archived or --all.')
        }
        return emitCliResult(
          await service.executeRecords({
            action: 'list',
            ...(listScope !== undefined ? { scope: listScope } : {}),
            ...(values['include-deadbeef'] ? { includeDeadbeef: true } : {}),
          }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'archive': {
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc archive <task> [--drop-scratch] [--establish] [--force-placeholder] [--dry-run]')
        }
        if (values.establish && values['force-placeholder']) {
          throw new ContextContinuationError('invalid-input', 'Cannot combine --establish and --force-placeholder on archive.')
        }
        return emitCliResult(
          await service.executeRecords({
            action: 'archive',
            task: positionals[0]!,
            dropScratch: Boolean(values['drop-scratch']),
            establish: Boolean(values.establish),
            forcePlaceholder: Boolean(values['force-placeholder']),
            dryRun: Boolean(values['dry-run']),
          }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'restore': {
        if (positionals.length !== 1) {
          throw new ContextContinuationError('invalid-input', 'Usage: fbcc restore <task> [--establish] [--dry-run]')
        }
        return emitCliResult(
          await service.executeRecords({
            action: 'restore',
            task: positionals[0]!,
            establish: Boolean(values.establish),
            dryRun: Boolean(values['dry-run']),
          }, cliOverrides),
          asJson,
          stdout,
          stderr,
        )
      }

      case 'audit':
        return emitCliResult(await service.executeRecords({ action: 'audit' }, cliOverrides), asJson, stdout, stderr)

      case 'mcp':
        await attachMcpStreams(stdin, stdout, {
          rootDir,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(locale !== undefined ? { locale } : {}),
          defaultOverrides: {
            ...cliOverrides,
            ...(opening !== undefined ? { opening } : {}),
          },
        })
        return 0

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
