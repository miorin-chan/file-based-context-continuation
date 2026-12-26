/**
 * Unified four-operation application service, shared request schemas/parsers,
 * and dual-modal text presenter consumed by the `fbcc` CLI, stdio MCP server,
 * and DSH Plugin Host adapter.
 */

import {
  DEFAULT_CONTEXT_DIR,
  isPlainObject,
  normalizeTemplateConfig,
  resolvePromptText,
  templateConfigFromOptionalString,
  validateContextDir,
  type TemplateConfig,
  type WorkspaceContextConfig,
} from '../core/config.js'
import {
  ContextContinuationError,
  isContextContinuationError,
  type ContextErrorCode,
} from '../core/errors.js'
import type { HandoffPayload } from '../core/handoff.js'
import { previewList } from '../core/lifecycle.js'
import type { ExtractLinksScope, MatchedContextTarget } from '../core/links.js'
import {
  LIST_RECORDS_SCOPES,
  archiveRecord,
  auditRecords,
  createRecord,
  establishRecord,
  extractTargets,
  listRecords,
  resolveContextPaths,
  resolveHandoff,
  type ArchiveTaskResult,
  type AuditReport,
  type CreateTaskResult,
  type EstablishTaskResult,
  type HandoffSource,
  type ListRecordsScope,
  type TaskRecordSummary,
} from './records.js'
export { LIST_RECORDS_SCOPES, type ListRecordsScope }
import { readWorkspaceContextConfig } from './workspace-config.js'

/** Supported lifecycle actions exposed by the unified `context_records` tool. */
export const CONTEXT_RECORDS_ACTIONS = ['list', 'create', 'establish', 'archive', 'audit'] as const

/** One lifecycle action identifier for `context_records`. */
export type ContextRecordsAction = (typeof CONTEXT_RECORDS_ACTIONS)[number]

/** Validated input union for `context_records`. */
export type ParsedContextRecordsArgs =
  | { readonly action: 'list'; readonly scope?: ListRecordsScope; readonly limit?: number }
  | { readonly action: 'audit' }
  | {
    readonly action: 'create'
    readonly slug: string
    readonly title?: string
    readonly date?: string
    readonly placeholder?: boolean
    readonly requireTemplate?: boolean
    readonly templatePath?: string
    readonly dryRun?: boolean
  }
  | { readonly action: 'establish'; readonly task: string; readonly dryRun?: boolean }
  | {
    readonly action: 'archive'
    readonly task: string
    readonly dropScratch?: boolean
    readonly forcePlaceholder?: boolean
    readonly dryRun?: boolean
  }

/** Validated input for link extraction. */
export interface ParsedExtractLinksArgs {
  readonly markdown: string
  readonly scope?: ExtractLinksScope
  readonly verifyOnDisk?: boolean
}

/** Validated input for handoff preparation. */
export interface ParsedHandoffArgs {
  readonly source: HandoffSource
  readonly opening?: TemplateConfig
  readonly locale?: string
}

/** Structured result returned by `getPrompt`. */
export interface PromptExecutionResult {
  readonly ok: true
  readonly action: 'prompt'
  readonly contextDir: string
  readonly placeholderByDefault: boolean
  readonly prompt: string
}

/** Structured result union returned by `executeRecords`. */
export type ContextRecordsExecutionResult =
  | {
    readonly ok: true
    readonly action: 'list'
    readonly contextDir: string
    readonly archiveDir: string
    readonly scope: ListRecordsScope
    readonly records: readonly TaskRecordSummary[]
    readonly truncatedArchived?: number
  }
  | ({ readonly ok: true; readonly action: 'create'; readonly contextDir: string; readonly nextStep?: string } & CreateTaskResult)
  | ({ readonly ok: true; readonly action: 'establish'; readonly contextDir: string } & EstablishTaskResult)
  | ({ readonly ok: true; readonly action: 'archive'; readonly contextDir: string } & ArchiveTaskResult)
  | ({ readonly ok: true; readonly action: 'audit'; readonly contextDir: string } & AuditReport)

/** Structured result returned by `extractLinks`. */
export interface ExtractLinksExecutionResult {
  readonly ok: true
  readonly action: 'extract'
  readonly contextDir: string
  readonly scope: ExtractLinksScope
  readonly targets: readonly MatchedContextTarget[]
}

/** Structured result returned by `prepareHandoff`. */
export interface HandoffExecutionResult extends HandoffPayload {
  readonly ok: true
  readonly action: 'handoff'
}

/** Discriminated union of all structured outputs across the four service operations. */
export type ContextExecutionResult =
  | PromptExecutionResult
  | ContextRecordsExecutionResult
  | ExtractLinksExecutionResult
  | HandoffExecutionResult

/** Dual-modal formatted representation consumed by CLI, MCP, and DSH tool rendering. */
export interface FormattedContextOutput {
  readonly lines: readonly string[]
  readonly warnings: readonly string[]
  readonly exitCode: 0 | 1
  readonly text: string
}

/** Configuration bound to a {@link ContextContinuationService} instance. */
export interface ContextServiceConfig {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly ignoreWorkspaceConfig?: boolean
  readonly prompt?: TemplateConfig
  readonly opening?: TemplateConfig
  readonly locale?: string
  readonly surface?: 'tool' | 'cli'
}

/** Resolved effective configuration combining overrides, workspace `.dsh/context-continuation.json`, global config, and defaults. */
export interface EffectiveContextConfig {
  readonly workspaceConfig: WorkspaceContextConfig
  readonly contextDir: string
  readonly placeholderByDefault: boolean
  readonly requireTemplate: boolean
  readonly opening: TemplateConfig
}

type PathOverrides = { readonly rootDir?: string; readonly contextDir?: string }
type PromptOverrides = { readonly rootDir?: string; readonly contextDir?: string; readonly placeholderByDefault?: boolean; readonly prompt?: TemplateConfig }
type RecordsOverrides = PathOverrides & { readonly archiveRootDir?: string; readonly placeholderByDefault?: boolean; readonly requireTemplate?: boolean }
type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ContextErrorCode; readonly message: string }

/** Resolve effective configuration using explicit overrides > `.dsh/context-continuation.json` > global config > defaults. */
export function resolveEffectiveContextConfig(params: {
  readonly rootDir: string
  readonly global?: ContextServiceConfig
  readonly overrides?: {
    readonly contextDir?: string
    readonly placeholderByDefault?: boolean
    readonly requireTemplate?: boolean
    readonly opening?: TemplateConfig
  }
}): EffectiveContextConfig {
  const global = params.global ?? {}
  const overrides = params.overrides ?? {}
  const workspaceConfig = global.ignoreWorkspaceConfig ? {} : readWorkspaceContextConfig(params.rootDir)
  return {
    workspaceConfig,
    contextDir: overrides.contextDir ?? workspaceConfig.contextDir ?? global.contextDir ?? DEFAULT_CONTEXT_DIR,
    placeholderByDefault: overrides.placeholderByDefault ?? workspaceConfig.placeholderByDefault ?? (global.placeholderByDefault === true),
    requireTemplate: overrides.requireTemplate ?? workspaceConfig.requireTemplate ?? (global.requireTemplate === true),
    opening: normalizeTemplateConfig(overrides.opening ?? workspaceConfig.opening ?? global.opening),
  }
}

/** Unified four-operation application interface over Node filesystem primitives. */
export interface ContextContinuationService {
  getPrompt(overrides?: PromptOverrides): PromptExecutionResult
  executeRecords(
    args: ParsedContextRecordsArgs,
    overrides?: RecordsOverrides,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ContextRecordsExecutionResult>
  extractLinks(args: ParsedExtractLinksArgs, overrides?: PathOverrides): ExtractLinksExecutionResult
  prepareHandoff(args: ParsedHandoffArgs, overrides?: PathOverrides): HandoffExecutionResult
}

/** Shared JSON Schema for `context_records` parameters. */
export const CONTEXT_RECORDS_PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: CONTEXT_RECORDS_ACTIONS,
      description: 'Lifecycle action: list active/archived records, create a dated record, establish a confirmed .deadbeef placeholder, archive a completed or unestablished record, or audit duplicates/scratch/placeholders.',
    },
    scope: {
      type: 'string',
      enum: LIST_RECORDS_SCOPES,
      description: 'Record listing scope for list: active (default), archived (formal year buckets, excluding deadbeef/), or all.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of most-recent archived records to include when scope is archived or all.',
    },
    slug: { type: 'string', description: 'ASCII kebab-case slug without a YYYY-MM-DD prefix. Required for create.' },
    title: { type: 'string', description: 'Optional display title for create.' },
    date: { type: 'string', description: 'Optional YYYY-MM-DD calendar date for create (defaults to local today).' },
    placeholder: { type: 'boolean', description: 'Write an empty .deadbeef placeholder marker on create. When omitted, follows placeholderByDefault.' },
    requireTemplate: { type: 'boolean', description: 'Fail instead of falling back to the built-in template when _template/README.md is missing.' },
    task: { type: 'string', description: 'Dated record name, active slug, or path under the context folder. Required for establish and archive.' },
    dropScratch: { type: 'boolean', description: 'Allow archive to remove non-empty scratch/ contents.' },
    forcePlaceholder: { type: 'boolean', description: 'Allow archive to route a heavy .deadbeef directory into deadbeef/.' },
    dryRun: { type: 'boolean', description: 'Preview create, establish, or archive without modifying disk.' },
  },
} as const

function optString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ContextContinuationError('invalid-input', `Argument "${key}" must be a string.`)
  return value
}

function optBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new ContextContinuationError('invalid-input', `Argument "${key}" must be a boolean.`)
  return value
}

function optScope(obj: Record<string, unknown>): ExtractLinksScope | undefined {
  const value = obj.scope
  if (value === undefined) return undefined
  if (value === 'trailing' || value === 'all') return value
  throw new ContextContinuationError('invalid-input', 'Argument "scope" must be "trailing" or "all".')
}

function optPositiveInt(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ContextContinuationError('invalid-input', `Argument "${key}" must be a positive integer.`)
  }
  return value
}

function optListScope(obj: Record<string, unknown>): ListRecordsScope | undefined {
  const value = obj.scope
  if (value === undefined) return undefined
  if (value === 'active' || value === 'archived' || value === 'all') return value
  throw new ContextContinuationError('invalid-input', 'Argument "scope" must be "active", "archived", or "all".')
}

function parseWith<T>(raw: unknown, fn: (obj: Record<string, unknown>) => T): ParseResult<T> {
  if (!isPlainObject(raw)) return { ok: false, code: 'invalid-input', message: 'Arguments must be an object.' }
  try {
    return { ok: true, value: fn(raw) }
  } catch (error) {
    return {
      ok: false,
      code: isContextContinuationError(error) ? error.code : 'invalid-input',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

const ALLOWED_KEYS_BY_ACTION: Readonly<Record<ContextRecordsAction, ReadonlySet<string>>> = {
  list: new Set(['action', 'scope', 'limit']),
  audit: new Set(['action']),
  create: new Set(['action', 'slug', 'title', 'date', 'placeholder', 'requireTemplate', 'templatePath', 'dryRun']),
  establish: new Set(['action', 'task', 'dryRun']),
  archive: new Set(['action', 'task', 'dropScratch', 'forcePlaceholder', 'dryRun']),
}

const CONTEXT_RECORDS_PATH_OVERRIDE_KEYS = new Set(['contextDir', 'archiveRootDir'])

/** Validate and narrow untrusted `context_records` arguments. */
export function parseContextRecordsArgs(
  raw: unknown,
  options?: { readonly allowTemplatePath?: boolean; readonly allowPathOverrides?: boolean },
): ParseResult<ParsedContextRecordsArgs> {
  return parseWith(raw, (obj) => {
    if (typeof obj.action !== 'string' || !Object.hasOwn(ALLOWED_KEYS_BY_ACTION, obj.action)) {
      throw new ContextContinuationError('invalid-input', 'action must be "list", "create", "establish", "archive", or "audit".')
    }
    const action = obj.action as ContextRecordsAction
    const allowedKeys = ALLOWED_KEYS_BY_ACTION[action]
    for (const key of Object.keys(obj)) {
      if (CONTEXT_RECORDS_PATH_OVERRIDE_KEYS.has(key)) {
        if (options?.allowPathOverrides !== true) {
          throw new ContextContinuationError('invalid-input', `Unsupported argument "${key}".`)
        }
        optString(obj, key)
        continue
      }
      if (!allowedKeys.has(key)) {
        throw new ContextContinuationError('invalid-input', `Unsupported argument "${key}" for action "${action}".`)
      }
    }
    switch (action) {
      case 'list': {
        const scope = optListScope(obj)
        const limit = optPositiveInt(obj, 'limit')
        return {
          action: 'list',
          ...(scope !== undefined ? { scope } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }
      }
      case 'audit':
        return { action: 'audit' }
      case 'create': {
        const slug = optString(obj, 'slug')?.trim()
        if (!slug) throw new ContextContinuationError('invalid-input', 'create requires a non-empty "slug".')
        const templatePath = optString(obj, 'templatePath')
        if (templatePath !== undefined && options?.allowTemplatePath !== true) {
          throw new ContextContinuationError('invalid-input', '"templatePath" is not allowed in this context.')
        }
        return {
          action: 'create',
          slug,
          title: optString(obj, 'title'),
          date: optString(obj, 'date'),
          placeholder: optBoolean(obj, 'placeholder'),
          requireTemplate: optBoolean(obj, 'requireTemplate'),
          templatePath,
          dryRun: optBoolean(obj, 'dryRun'),
        }
      }
      case 'establish': {
        const task = optString(obj, 'task')?.trim()
        if (!task) throw new ContextContinuationError('invalid-input', 'establish requires a non-empty "task".')
        return { action: 'establish', task, dryRun: optBoolean(obj, 'dryRun') }
      }
      case 'archive': {
        const task = optString(obj, 'task')?.trim()
        if (!task) throw new ContextContinuationError('invalid-input', 'archive requires a non-empty "task".')
        return {
          action: 'archive',
          task,
          dropScratch: optBoolean(obj, 'dropScratch'),
          forcePlaceholder: optBoolean(obj, 'forcePlaceholder'),
          dryRun: optBoolean(obj, 'dryRun'),
        }
      }
      default:
        throw new ContextContinuationError('invalid-input', 'action must be "list", "create", "establish", "archive", or "audit".')
    }
  })
}

/** Validate and narrow untrusted `prepareHandoff` arguments. */
export function parseHandoffArgs(
  raw: unknown,
  options?: {
    readonly allowedSources?: readonly HandoffSource['kind'][]
    readonly allowDelimitedPathsString?: boolean
  },
): ParseResult<ParsedHandoffArgs> {
  return parseWith(raw, (obj) => {
    const allowedSources = options?.allowedSources ?? (['markdown', 'task', 'paths'] as const)
    const allowedLabel = allowedSources.map(kind => `"${kind}"`).join(', ')
    const scope = optScope(obj)
    const locale = optString(obj, 'locale')
    const openingTemplate = optString(obj, 'openingTemplate')

    const candidates: HandoffSource[] = []
    if (obj.markdown !== undefined) {
      const markdown = optString(obj, 'markdown')!
      candidates.push({ kind: 'markdown', markdown, ...(scope !== undefined ? { scope } : {}) })
    }
    if (obj.task !== undefined) {
      const task = optString(obj, 'task')?.trim()
      if (!task) throw new ContextContinuationError('invalid-input', 'handoff "task" must be a non-empty string.')
      candidates.push({ kind: 'task', task })
    }
    if (obj.paths !== undefined) {
      let paths: string[]
      if (Array.isArray(obj.paths)) {
        if (obj.paths.length === 0 || !obj.paths.every(item => typeof item === 'string' && item.trim() !== '')) {
          throw new ContextContinuationError('invalid-input', 'handoff "paths" must be a non-empty string array.')
        }
        paths = obj.paths.map(item => (item as string).trim())
      } else if (options?.allowDelimitedPathsString && typeof obj.paths === 'string') {
        paths = obj.paths.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
        if (paths.length === 0) throw new ContextContinuationError('invalid-input', 'handoff "paths" must contain at least one path.')
      } else {
        throw new ContextContinuationError('invalid-input', 'handoff "paths" must be a non-empty string array.')
      }
      candidates.push({ kind: 'paths', paths })
    }

    if (candidates.length !== 1) {
      throw new ContextContinuationError('invalid-input', `handoff requires exactly one of ${allowedLabel}.`)
    }
    const source = candidates[0]!
    if (!allowedSources.includes(source.kind)) {
      throw new ContextContinuationError('invalid-input', `handoff source "${source.kind}" is not allowed; expected one of ${allowedLabel}.`)
    }
    return {
      source,
      ...(openingTemplate !== undefined ? { opening: templateConfigFromOptionalString(openingTemplate) } : {}),
      ...(locale !== undefined ? { locale } : {}),
    }
  })
}

function nextStepForPlaceholderCreate(target: string, surface: 'tool' | 'cli', placeholderPath: string): string {
  if (surface === 'cli') {
    return `Keep ${placeholderPath} while exploring; run \`fbcc establish ${target}\` once confirmed, or \`fbcc archive ${target}\` to route into deadbeef/`
  }
  return `Keep .deadbeef while exploring; call context_records {"action":"establish","task":${JSON.stringify(target)}} once active work is confirmed, or {"action":"archive","task":${JSON.stringify(target)}} to route an unestablished placeholder into deadbeef/.`
}

/** Format any structured service result into lines, stderr warnings, exit code, and combined text. */
export function formatContextResult(result: ContextExecutionResult): FormattedContextOutput {
  const finish = (lines: readonly string[], warnings: readonly string[] = [], exitCode: 0 | 1 = 0): FormattedContextOutput => ({
    lines,
    warnings,
    exitCode,
    text: [...lines, ...warnings].join('\n'),
  })

  switch (result.action) {
    case 'prompt':
      return finish(result.prompt === '' ? [] : [result.prompt])
    case 'extract':
      return finish(result.targets.map(target => target.mention))
    case 'handoff':
      return finish(result.promptText === '' ? [] : [result.promptText])
    case 'list': {
      if (result.records.length === 0) {
        if (result.scope === 'archived') {
          return finish([`No archived context records under ${result.archiveDir}/.`])
        }
        if (result.scope === 'all') {
          return finish([`No active or archived context records under ${result.contextDir}/ or ${result.archiveDir}/.`])
        }
        return finish([`No active context records under ${result.contextDir}/ (archive: ${result.archiveDir}/).`])
      }
      const shownArchived = result.records.filter(record => record.state === 'archived').length
      const archivedNote = result.truncatedArchived !== undefined && result.truncatedArchived > 0
        ? `showing ${shownArchived} of ${shownArchived + result.truncatedArchived}`
        : undefined
      const header = result.scope === 'archived'
        ? `Archived records under ${result.archiveDir}/${archivedNote !== undefined ? ` (${archivedNote})` : ''}:`
        : result.scope === 'all'
          ? `Context records (active: ${result.contextDir}/, archive: ${result.archiveDir}/${archivedNote !== undefined ? `, ${archivedNote} archived` : ''}):`
          : `Active records under ${result.contextDir}/ (archive: ${result.archiveDir}/):`
      return finish([
        header,
        ...result.records.map((record) => {
          const flags = [
            record.state === 'archived' ? 'archived' : '',
            record.status,
            record.hasPlaceholder ? 'placeholder' : '',
            record.scratchEntries > 0 ? `scratch=${record.scratchEntries}` : '',
          ].filter(Boolean).join(', ')
          const filesSummary = record.files.length === 0 ? '0 files' : `files: ${previewList(record.files, 3)}`
          return `- ${record.taskDir}${flags ? ` [${flags}]` : ''} — ${record.title} (${filesSummary})`
        }),
      ])
    }
    case 'create': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const marker = result.placeholderPath !== undefined ? ` (placeholder: ${result.placeholderPath})` : ''
      const lines = [`${prefix}Created ${result.readmePath}${marker}`]
      if (result.nextStep !== undefined) lines.push(`${prefix}Next: ${result.nextStep}`)
      return finish(lines)
    }
    case 'establish': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const notes = [
        result.hadPlaceholder ? 'removed .deadbeef' : 'no .deadbeef marker',
        result.updatedStatus ? 'status promoted' : 'status unchanged',
      ].join(', ')
      return finish([`${prefix}Established ${result.taskDir} (${notes})`])
    }
    case 'archive': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const lines = [`${prefix}${result.bucket === 'deadbeef' ? 'Archived placeholder' : 'Archived'} ${result.source} -> ${result.destination} (${result.bucket})`]
      if (result.droppedScratchEntries.length > 0) lines.push(`${prefix}Dropped ${result.droppedScratchEntries.length} scratch entry(ies).`)
      const warnings = result.externalReferences.map(
        ref => `${prefix}warning: external reference to ${result.source} at ${ref.file}:${ref.line} (update to ${result.destination})`,
      )
      return finish(lines, warnings)
    }
    case 'audit': {
      const warnings = [
        ...result.duplicates.map(dup => `duplicate: ${dup.taskDir} also exists at ${dup.archiveDir}`),
        ...result.nonEmptyScratch.map(item => `non-empty scratch: ${item.scratchDir} (${item.entries.length} entries: ${previewList(item.entries)})`),
        ...result.placeholders.map((item) => {
          const state = item.assessment.looksLikePlaceholder
            ? `unestablished (${item.assessment.substantiveLines} line(s), ${item.assessment.substantiveChars} char(s) beyond template)`
            : `established: ${item.assessment.reasons.join('; ')}`
          return `warning: placeholder ${item.taskDir} (${state})`
        }),
      ]
      if (result.duplicates.length > 0 || result.nonEmptyScratch.length > 0) {
        warnings.push(`audit failed (${result.contextDir}/): ${result.duplicates.length} duplicate(s), ${result.nonEmptyScratch.length} non-empty scratch dir(s), ${result.placeholders.length} placeholder warning(s)`)
        return finish([], warnings, 1)
      }
      return finish(
        [`ok: 0 duplicate(s), 0 non-empty scratch dir(s), ${result.placeholders.length} placeholder warning(s) (${result.contextDir}/)`],
        warnings,
      )
    }
  }
}

/** Create a unified {@link ContextContinuationService} bound to static or dynamic config. */
export function createContextContinuationService(
  configOrGetter: ContextServiceConfig | (() => ContextServiceConfig) = {},
): ContextContinuationService {
  const readConfig = (): ContextServiceConfig => (typeof configOrGetter === 'function' ? configOrGetter() : configOrGetter)
  const effectiveFor = (cfg: ContextServiceConfig, overrides?: RecordsOverrides & { readonly opening?: TemplateConfig }) => {
    const rootDir = overrides?.rootDir ?? cfg.rootDir ?? process.cwd()
    return {
      rootDir,
      effective: resolveEffectiveContextConfig({
        rootDir,
        global: cfg,
        overrides: {
          ...(overrides?.contextDir !== undefined ? { contextDir: overrides.contextDir } : {}),
          ...(overrides?.placeholderByDefault !== undefined ? { placeholderByDefault: overrides.placeholderByDefault } : {}),
          ...(overrides?.requireTemplate !== undefined ? { requireTemplate: overrides.requireTemplate } : {}),
          ...(overrides?.opening !== undefined ? { opening: overrides.opening } : {}),
        },
      }),
    }
  }
  const pathsFor = (cfg: ContextServiceConfig, overrides?: RecordsOverrides) => {
    const { rootDir, effective } = effectiveFor(cfg, overrides)
    return {
      effective,
      paths: resolveContextPaths({
        rootDir,
        contextDir: effective.contextDir,
        archiveRootDir: overrides?.archiveRootDir ?? cfg.archiveRootDir,
      }),
    }
  }

  return {
    getPrompt(overrides) {
      const cfg = readConfig()
      const { effective } = effectiveFor(cfg, overrides)
      const checked = validateContextDir(effective.contextDir)
      if (!checked.ok) {
        throw new ContextContinuationError('invalid-input', `Invalid context directory "${effective.contextDir}": ${checked.reason}`)
      }
      return {
        ok: true,
        action: 'prompt',
        contextDir: checked.normalized,
        placeholderByDefault: effective.placeholderByDefault,
        prompt: resolvePromptText({
          contextDir: checked.normalized,
          placeholderByDefault: effective.placeholderByDefault,
          prompt: overrides?.prompt ?? cfg.prompt,
        }),
      }
    },

    async executeRecords(args, overrides, options) {
      options?.signal?.throwIfAborted()
      const cfg = readConfig()
      const { paths, effective } = pathsFor(cfg, overrides)
      const surface = cfg.surface ?? 'tool'
      switch (args.action) {
        case 'list': {
          const scope: ListRecordsScope = args.scope ?? 'active'
          const { records, truncatedArchived } = await listRecords(paths, { scope, limit: args.limit, signal: options?.signal })
          return {
            ok: true,
            action: 'list',
            contextDir: paths.contextDir,
            archiveDir: paths.archiveBaseRef,
            scope,
            records,
            ...(truncatedArchived > 0 ? { truncatedArchived } : {}),
          }
        }
        case 'audit':
          return { ok: true, action: 'audit', contextDir: paths.contextDir, ...await auditRecords(paths, options?.signal) }
        case 'create': {
          const created = createRecord(paths, {
            slug: args.slug,
            title: args.title,
            date: args.date,
            placeholder: args.placeholder ?? effective.placeholderByDefault,
            requireTemplate: args.requireTemplate ?? effective.requireTemplate,
            templatePath: args.templatePath,
            dryRun: args.dryRun,
          })
          return {
            ok: true,
            action: 'create',
            contextDir: paths.contextDir,
            ...created,
            ...(created.placeholderPath !== undefined
              ? { nextStep: nextStepForPlaceholderCreate(surface === 'cli' ? created.taskDir : created.name, surface, created.placeholderPath) }
              : {}),
          }
        }
        case 'establish':
          return { ok: true, action: 'establish', contextDir: paths.contextDir, ...establishRecord(paths, args) }
        case 'archive':
          return { ok: true, action: 'archive', contextDir: paths.contextDir, ...await archiveRecord(paths, args, options?.signal) }
      }
    },

    extractLinks(args, overrides) {
      const { paths } = pathsFor(readConfig(), overrides)
      const scope = args.scope ?? 'trailing'
      return {
        ok: true,
        action: 'extract',
        contextDir: paths.contextDir,
        scope,
        targets: extractTargets(paths, { markdown: args.markdown, scope, verifyOnDisk: args.verifyOnDisk ?? true }),
      }
    },

    prepareHandoff(args, overrides) {
      const cfg = readConfig()
      const { paths, effective } = pathsFor(cfg, {
        ...overrides,
        ...(args.opening !== undefined ? { opening: args.opening } : {}),
      } as RecordsOverrides & { readonly opening?: TemplateConfig })
      return {
        ok: true,
        action: 'handoff',
        ...resolveHandoff(paths, args.source, {
          opening: effective.opening,
          locale: args.locale ?? cfg.locale,
        }),
      }
    },
  }
}
