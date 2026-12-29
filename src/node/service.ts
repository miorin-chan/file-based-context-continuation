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
  countRecords,
  createRecord,
  establishRecord,
  extractTargets,
  listRecords,
  resolveContextPaths,
  resolveHandoff,
  restoreRecord,
  type ArchiveTaskResult,
  type AuditReport,
  type CreateTaskResult,
  type EstablishTaskResult,
  type HandoffSource,
  type ListRecordsScope,
  type RecordCounts,
  type RestoreTaskResult,
  type TaskRecordSummary,
} from './records.js'
export { LIST_RECORDS_SCOPES, type ListRecordsScope }
import { readWorkspaceContextConfig } from './workspace-config.js'

/** Supported lifecycle actions exposed by the unified `context_records` tool. */
export const CONTEXT_RECORDS_ACTIONS = ['list', 'create', 'establish', 'archive', 'restore', 'audit'] as const

/** One lifecycle action identifier for `context_records`. */
export type ContextRecordsAction = (typeof CONTEXT_RECORDS_ACTIONS)[number]

/** Validated input union for `context_records`. */
export type ParsedContextRecordsArgs =
  | { readonly action: 'list'; readonly scope?: ListRecordsScope; readonly includeDeadbeef?: boolean }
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
    readonly establish?: boolean
    readonly forcePlaceholder?: boolean
    readonly dryRun?: boolean
  }
  | {
    readonly action: 'restore'
    readonly task: string
    readonly establish?: boolean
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
    readonly includeDeadbeef: boolean
    readonly counts: RecordCounts
    readonly records: readonly TaskRecordSummary[]
  }
  | ({ readonly ok: true; readonly action: 'create'; readonly contextDir: string } & CreateTaskResult)
  | ({ readonly ok: true; readonly action: 'establish'; readonly contextDir: string } & EstablishTaskResult)
  | ({ readonly ok: true; readonly action: 'archive'; readonly contextDir: string } & ArchiveTaskResult)
  | ({ readonly ok: true; readonly action: 'restore'; readonly contextDir: string } & RestoreTaskResult)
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
  readonly archiveRootDir?: string
  readonly placeholderByDefault: boolean
  readonly requireTemplate: boolean
  readonly opening: TemplateConfig
}

type PathOverrides = { readonly rootDir?: string; readonly contextDir?: string; readonly archiveRootDir?: string }
type PromptOverrides = { readonly rootDir?: string; readonly contextDir?: string; readonly placeholderByDefault?: boolean; readonly prompt?: TemplateConfig }
type RecordsOverrides = PathOverrides & { readonly placeholderByDefault?: boolean; readonly requireTemplate?: boolean }
type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ContextErrorCode; readonly message: string }

/** Resolve effective configuration using explicit overrides > `.dsh/context-continuation.json` > global config > defaults. */
export function resolveEffectiveContextConfig(params: {
  readonly rootDir: string
  readonly global?: ContextServiceConfig
  readonly overrides?: {
    readonly contextDir?: string
    readonly archiveRootDir?: string
    readonly placeholderByDefault?: boolean
    readonly requireTemplate?: boolean
    readonly opening?: TemplateConfig
  }
}): EffectiveContextConfig {
  const global = params.global ?? {}
  const overrides = params.overrides ?? {}
  const workspaceConfig = global.ignoreWorkspaceConfig ? {} : readWorkspaceContextConfig(params.rootDir)
  const archiveRootDir = overrides.archiveRootDir ?? workspaceConfig.archiveRootDir ?? global.archiveRootDir
  return {
    workspaceConfig,
    contextDir: overrides.contextDir ?? workspaceConfig.contextDir ?? global.contextDir ?? DEFAULT_CONTEXT_DIR,
    ...(archiveRootDir !== undefined ? { archiveRootDir } : {}),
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

/** Shared model-facing tool description for `context_records`. */
export const CONTEXT_RECORDS_TOOL_DESCRIPTION = 'Manage dated working-record directories in the configured context folder (list, create, establish, archive, restore, or audit). Pass only parameters valid for the chosen action; list returns bounded durable file excerpts per record (up to 32 files at depth <= 2, reporting omittedFiles and omittedDirs when truncated or skipped) and omits discarded deadbeef/ placeholders.'

/** Shared JSON Schema for `context_records` parameters. */
export const CONTEXT_RECORDS_PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: CONTEXT_RECORDS_ACTIONS,
      description: 'Lifecycle action: list, create, establish, archive, restore, or audit records.',
    },
    scope: {
      type: 'string',
      enum: LIST_RECORDS_SCOPES,
      description: 'For list only: active (default), archived, or all. Discarded deadbeef/ placeholders are omitted.',
    },
    slug: { type: 'string', description: 'For create only: ASCII kebab-case slug without YYYY-MM-DD prefix.' },
    title: { type: 'string', description: 'For create only: optional display title.' },
    date: { type: 'string', description: 'For create only: optional YYYY-MM-DD date (defaults to local today).' },
    placeholder: { type: 'boolean', description: 'For create only: write .deadbeef placeholder on create; defaults to placeholderByDefault.' },
    requireTemplate: { type: 'boolean', description: 'For create only: fail when _template/README.md is missing.' },
    task: { type: 'string', description: 'For establish, archive, and restore only: record name, slug, or path (restore also accepts deadbeef/ records).' },
    dropScratch: { type: 'boolean', description: 'For archive only: allow deleting non-empty scratch/.' },
    establish: { type: 'boolean', description: 'For archive and restore only: promote a .deadbeef placeholder to a formal record.' },
    forcePlaceholder: { type: 'boolean', description: 'For archive only: allow routing a substantive .deadbeef record into deadbeef/.' },
    dryRun: { type: 'boolean', description: 'For create, establish, archive, and restore only: preview without writing.' },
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
  list: new Set(['action', 'scope', 'includeDeadbeef']),
  audit: new Set(['action']),
  create: new Set(['action', 'slug', 'title', 'date', 'placeholder', 'requireTemplate', 'templatePath', 'dryRun']),
  establish: new Set(['action', 'task', 'dryRun']),
  archive: new Set(['action', 'task', 'dropScratch', 'establish', 'forcePlaceholder', 'dryRun']),
  restore: new Set(['action', 'task', 'establish', 'dryRun']),
}

const CONTEXT_RECORDS_PATH_OVERRIDE_KEYS = new Set(['contextDir', 'archiveRootDir'])

/** Validate and narrow untrusted `context_records` arguments. */
export function parseContextRecordsArgs(
  raw: unknown,
  options?: {
    readonly allowTemplatePath?: boolean
    readonly allowPathOverrides?: boolean
    readonly allowIncludeDeadbeef?: boolean
  },
): ParseResult<ParsedContextRecordsArgs> {
  return parseWith(raw, (obj) => {
    if (typeof obj.action !== 'string' || !Object.hasOwn(ALLOWED_KEYS_BY_ACTION, obj.action)) {
      throw new ContextContinuationError('invalid-input', 'action must be "list", "create", "establish", "archive", "restore", or "audit".')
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
        const includeDeadbeef = optBoolean(obj, 'includeDeadbeef')
        if (includeDeadbeef !== undefined && options?.allowIncludeDeadbeef !== true) {
          throw new ContextContinuationError('invalid-input', '"includeDeadbeef" is not allowed in this context. context_records list omits discarded deadbeef/ placeholders, while restore accepts deadbeef/ records by name, slug, or path.')
        }
        if (includeDeadbeef === true && (scope ?? 'active') === 'active') {
          throw new ContextContinuationError('invalid-input', '"includeDeadbeef" requires scope "archived" or "all".')
        }
        return {
          action: 'list',
          ...(scope !== undefined ? { scope } : {}),
          ...(includeDeadbeef !== undefined ? { includeDeadbeef } : {}),
        }
      }
      case 'audit':
        return { action: 'audit' }
      case 'create': {
        const slug = optString(obj, 'slug')?.trim()
        if (!slug) throw new ContextContinuationError('invalid-input', 'create requires a non-empty "slug".')
        const templatePath = optString(obj, 'templatePath')
        if (templatePath !== undefined && options?.allowTemplatePath !== true) {
          throw new ContextContinuationError('invalid-input', '"templatePath" is not allowed in this context. Use _template/README.md inside the context directory or omit templatePath.')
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
        const establish = optBoolean(obj, 'establish')
        const forcePlaceholder = optBoolean(obj, 'forcePlaceholder')
        if (establish === true && forcePlaceholder === true) {
          throw new ContextContinuationError('invalid-input', 'Cannot combine "establish" and "forcePlaceholder" on archive.')
        }
        return {
          action: 'archive',
          task,
          dropScratch: optBoolean(obj, 'dropScratch'),
          establish,
          forcePlaceholder,
          dryRun: optBoolean(obj, 'dryRun'),
        }
      }
      case 'restore': {
        const task = optString(obj, 'task')?.trim()
        if (!task) throw new ContextContinuationError('invalid-input', 'restore requires a non-empty "task".')
        return {
          action: 'restore',
          task,
          establish: optBoolean(obj, 'establish'),
          dryRun: optBoolean(obj, 'dryRun'),
        }
      }
      default:
        throw new ContextContinuationError('invalid-input', 'action must be "list", "create", "establish", "archive", "restore", or "audit".')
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
      if (result.targets.length === 0) {
        return finish([], [`No matching context links found under ${result.contextDir}/.`], 1)
      }
      return finish(result.promptText === '' ? [] : [result.promptText])
    case 'list': {
      const deadbeefOmittedNote = !result.includeDeadbeef && result.counts.archivedDeadbeef > 0
        ? `${result.counts.archivedDeadbeef} discarded placeholder record(s) in ${result.archiveDir}/deadbeef/ omitted`
        : ''
      if (result.records.length === 0) {
        if (result.scope === 'archived') {
          return finish([deadbeefOmittedNote
            ? `No formal archived context records under ${result.archiveDir}/ (${deadbeefOmittedNote}).`
            : `No archived context records under ${result.archiveDir}/.`])
        }
        if (result.scope === 'all') {
          return finish([deadbeefOmittedNote
            ? `No active or formal archived context records under ${result.contextDir}/ or ${result.archiveDir}/ (${deadbeefOmittedNote}).`
            : `No active or archived context records under ${result.contextDir}/ or ${result.archiveDir}/.`])
        }
        if (result.counts.archivedFormal > 0) {
          return finish([`No active context records under ${result.contextDir}/ (${result.counts.archivedFormal} formal archived record(s) under ${result.archiveDir}/; use scope "archived" to list).`])
        }
        return finish([`No active context records under ${result.contextDir}/.`])
      }
      const header = result.scope === 'archived'
        ? `Archived records under ${result.archiveDir}/:`
        : result.scope === 'all'
          ? `Context records (active: ${result.contextDir}/, archive: ${result.archiveDir}/):`
          : `Active records under ${result.contextDir}/:`
      const rows = result.records.map((record) => {
        const labelPath = result.scope === 'active' ? record.name : record.taskDir
        const rawFlags = [
          record.state === 'archived' ? (record.archiveBucket === 'deadbeef' ? 'deadbeef' : 'archived') : '',
          record.status,
          record.hasPlaceholder ? 'placeholder' : '',
          record.placeholderEstablished === true ? 'established' : '',
          record.scratchEntries > 0 ? `scratch=${record.scratchEntries}` : '',
        ]
        const seenFlags = new Set<string>()
        const dedupedFlags: string[] = []
        for (const flag of rawFlags) {
          if (!flag) continue
          const key = flag.toLowerCase()
          if (seenFlags.has(key)) continue
          seenFlags.add(key)
          dedupedFlags.push(flag)
        }
        const flags = dedupedFlags.join(', ')

        const details: string[] = []
        const hasReadme = record.readmePath !== undefined || record.files.includes('README.md')
        if (!hasReadme) details.push('no README.md')

        const extraFiles = record.files.filter(file => file !== 'README.md')
        const omittedFiles = record.omittedFiles ?? 0
        const totalExtraFiles = extraFiles.length + omittedFiles
        if (totalExtraFiles > 0) {
          if (totalExtraFiles <= 3 && omittedFiles === 0) {
            details.push(`files: ${extraFiles.join(', ')}`)
          } else {
            const shown = extraFiles.slice(0, 3)
            const remaining = totalExtraFiles - shown.length
            details.push(`files: ${shown.join(', ')}${shown.length > 0 ? ', ' : ''}+${remaining} more`)
          }
        }

        if (record.omittedDirs !== undefined && record.omittedDirs.length > 0) {
          if (record.omittedDirsTruncated === true) {
            const shown = record.omittedDirs.slice(0, 3)
            const remaining = record.omittedDirs.length - shown.length
            details.push(`omitted subdirs: ${shown.join(', ')}, +${remaining}+ more`)
          } else {
            details.push(`omitted subdirs: ${previewList(record.omittedDirs, 3)}`)
          }
        }

        const suffix = details.length > 0 ? ` (${details.join('; ')})` : ''
        return `- ${labelPath}${flags ? ` [${flags}]` : ''} — ${record.title}${suffix}`
      })
      const footer = (result.scope === 'archived' || result.scope === 'all') && deadbeefOmittedNote
        ? [`(${deadbeefOmittedNote})`]
        : []
      return finish([header, ...rows, ...footer])
    }
    case 'create': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const marker = result.placeholderPath !== undefined ? ' [placeholder]' : ''
      return finish([`${prefix}Created ${result.readmePath}${marker}`])
    }
    case 'establish': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const note = !result.hadPlaceholder && !result.updatedStatus ? ' (already active)' : ''
      return finish([`${prefix}Established ${result.taskDir}${note}`])
    }
    case 'archive': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const lines = [`${prefix}Archived ${result.source} -> ${result.destination}`]
      const warnings = result.externalReferences.map(
        ref => `${prefix}warning: external reference to ${result.source} at ${ref.file}:${ref.line} (update to ${result.destination})`,
      )
      return finish(lines, warnings)
    }
    case 'restore': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const lines = [`${prefix}Restored ${result.source} -> ${result.destination}`]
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
          ...(overrides?.archiveRootDir !== undefined ? { archiveRootDir: overrides.archiveRootDir } : {}),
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
        archiveRootDir: effective.archiveRootDir,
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
      switch (args.action) {
        case 'list': {
          const scope: ListRecordsScope = args.scope ?? 'active'
          const [records, counts] = await Promise.all([
            listRecords(paths, { scope, includeDeadbeef: args.includeDeadbeef, signal: options?.signal }),
            countRecords(paths, options?.signal),
          ])
          return {
            ok: true,
            action: 'list',
            contextDir: paths.contextDir,
            archiveDir: paths.archiveBaseRef,
            scope,
            includeDeadbeef: args.includeDeadbeef === true,
            counts,
            records,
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
          }
        }
        case 'establish':
          return { ok: true, action: 'establish', contextDir: paths.contextDir, ...establishRecord(paths, args) }
        case 'archive':
          return { ok: true, action: 'archive', contextDir: paths.contextDir, ...await archiveRecord(paths, args, options?.signal) }
        case 'restore':
          return { ok: true, action: 'restore', contextDir: paths.contextDir, ...await restoreRecord(paths, args, options?.signal) }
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
