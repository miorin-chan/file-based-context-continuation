/**
 * The one application service behind the `fbcc` CLI, stdio MCP server, and DSH
 * plugin, with their shared request schemas, parsers, and text presenter.
 *
 * Every call locates its workspace, merges settings, asks for write permission
 * and runs here, so that adapters have no rule of their own to keep in step.
 */

import { realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  CONTAINED_LAYOUT,
  DEFAULT_ACTIVE_WARNING_THRESHOLD,
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_CONTEXT_DIR,
  WORKSPACE_HOME_DIR,
  exceedsActiveThreshold,
  isPlainObject,
  normalizeTemplateConfig,
  resolvePromptText,
  templateConfigFromOptionalString,
  validateContextDir,
  type TemplateConfig,
  type WorkspaceContextConfig,
  type WorkspaceContextPatch,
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
  DEFAULT_RECORDS_LIMIT,
  MAX_RECORDS_LIMIT,
  compileRecordQuery,
} from '../core/search.js'
import {
  LIST_RECORDS_SCOPES,
  archiveRecord,
  auditRecords,
  countRecords,
  createRecord,
  establishRecord,
  extractTargets,
  isPathWithinRoots,
  listRecords,
  resolveContextPaths,
  resolveHandoff,
  restoreRecord,
  searchRecords,
  type ArchiveTaskResult,
  type AuditReport,
  type CreateTaskResult,
  type EstablishTaskResult,
  type HandoffSource,
  type ListRecordsScope,
  type RecordCounts,
  type ResolvedContextPaths,
  type RestoreTaskResult,
  type SearchRecordHit,
  type TaskRecordSummary,
} from './records.js'
import { previewRecord, type RecordFilePreview } from './preview.js'
import {
  contextPathFrom,
  initWorkspaceContext,
  isWorkspaceRoot,
  locateWorkspace,
  readWorkspaceContextConfig,
  uninitWorkspaceContext,
  workspaceContextConfigPath,
  type InitWorkspaceResult,
  type LocatedWorkspace,
  type UninitWorkspaceResult,
} from './workspace-config.js'

/** Supported lifecycle actions exposed by the unified `context_records` tool. */
export const CONTEXT_RECORDS_ACTIONS = ['list', 'search', 'create', 'establish', 'archive', 'restore', 'audit'] as const

/** One lifecycle action identifier for `context_records`. */
export type ContextRecordsAction = (typeof CONTEXT_RECORDS_ACTIONS)[number]

/** Validated input union for `context_records`. `workspace` selects the project the call applies to. */
export type ParsedContextRecordsArgs = ContextRecordsActionArgs & { readonly workspace?: string }

type ContextRecordsActionArgs =
  | {
    readonly action: 'list'
    readonly scope?: ListRecordsScope
    readonly includeDeadbeef?: boolean
    readonly limit?: number
    readonly offset?: number
  }
  | {
    readonly action: 'search'
    readonly query: string
    readonly scope?: ListRecordsScope
    readonly includeDeadbeef?: boolean
    readonly limit?: number
    readonly offset?: number
  }
  | { readonly action: 'audit' }
  | ({
    readonly action: 'create'
    readonly slug: string
    readonly title?: string
    readonly date?: string
    readonly placeholder?: boolean
    readonly dryRun?: boolean
  } & ({ readonly body: string; readonly templatePath?: never } | { readonly templatePath?: string; readonly body?: never }))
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
  readonly enabled: boolean
  readonly contextDir: string
  readonly placeholderByDefault: boolean
  readonly prompt: string
}

/** Structured result union returned by `executeRecords`. Paths in it are relative to `workspace`. */
export type ContextRecordsExecutionResult = ContextRecordsActionResult & { readonly workspace: string }

type ContextRecordsActionResult =
  | {
    readonly ok: true
    readonly action: 'list'
    readonly activeWarning?: string
    readonly contextDir: string
    readonly archiveDir: string
    readonly scope: ListRecordsScope
    readonly includeDeadbeef: boolean
    readonly counts: RecordCounts
    readonly total: number
    readonly offset: number
    readonly limit?: number
    readonly nextOffset?: number
    readonly records: readonly TaskRecordSummary[]
  }
  | {
    readonly ok: true
    readonly action: 'search'
    readonly activeWarning?: string
    readonly contextDir: string
    readonly archiveDir: string
    readonly query: string
    readonly scope: ListRecordsScope
    readonly includeDeadbeef: boolean
    readonly counts: RecordCounts
    readonly total: number
    readonly offset: number
    readonly limit?: number
    readonly nextOffset?: number
    readonly records: readonly SearchRecordHit[]
  }
  | ({ readonly ok: true; readonly action: 'create'; readonly activeWarning?: string; readonly contextDir: string } & CreateTaskResult)
  | ({ readonly ok: true; readonly action: 'establish'; readonly contextDir: string } & EstablishTaskResult)
  | ({ readonly ok: true; readonly action: 'archive'; readonly contextDir: string } & ArchiveTaskResult)
  | ({ readonly ok: true; readonly action: 'restore'; readonly activeWarning?: string; readonly contextDir: string } & RestoreTaskResult)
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

/** Discriminated union of all structured outputs across the four service operations and workspace setup. */
export type ContextExecutionResult =
  | PromptExecutionResult
  | ContextRecordsExecutionResult
  | ExtractLinksExecutionResult
  | HandoffExecutionResult
  | InitWorkspaceResult
  | UninitWorkspaceResult

/** Dual-modal formatted representation consumed by CLI, MCP, and DSH tool rendering. */
export interface FormattedContextOutput {
  readonly lines: readonly string[]
  readonly warnings: readonly string[]
  readonly exitCode: 0 | 1
  readonly text: string
}

/** Configuration bound to a {@link ContextContinuationService} instance. */
export interface ContextServiceConfig {
  /**
   * Directory the session runs in. The workspace is located from here unless `lockRoot` is set.
   * Without one, `getPrompt` uses the global settings and every other operation fails.
   */
  readonly rootDir?: string
  /** Use exactly `rootDir`: no lookup in parent directories and no per-call `workspace`. */
  readonly lockRoot?: boolean
  /** Reject record folders and settings that lead out of the workspace, for callers that act without asking. */
  readonly confineToWorkspace?: boolean
  /** Override the user home directory used to cap upward workspace lookup (defaults to `os.homedir()`). */
  readonly homedir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly activeWarningThreshold?: number
  readonly prompt?: TemplateConfig
  readonly opening?: TemplateConfig
  readonly locale?: string
  readonly surface?: 'tool' | 'cli' | 'ui'
}

/** Resolved effective configuration combining overrides, workspace `.fbcc/config.json`, global config, and defaults. */
export interface EffectiveContextConfig {
  readonly workspaceConfig: WorkspaceContextConfig
  readonly contextDir: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault: boolean
  readonly requireTemplate: boolean
  readonly opening: TemplateConfig
}

type PathOverrides = { readonly workspace?: string; readonly contextDir?: string; readonly archiveRootDir?: string }
type PromptOverrides = { readonly workspace?: string; readonly contextDir?: string; readonly placeholderByDefault?: boolean; readonly prompt?: TemplateConfig }
type RecordsOverrides = Omit<PathOverrides, 'workspace'> & {
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly activeWarningThreshold?: number
  readonly unbounded?: boolean
}
type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ContextErrorCode; readonly message: string }

/** Resolve effective configuration using explicit overrides > `.fbcc/config.json` > global config > defaults. */
export function resolveEffectiveContextConfig(params: {
  /** Workspace whose config applies; `undefined` when there is no directory. */
  readonly rootDir: string | undefined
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
  const workspaceConfig = params.rootDir === undefined ? {} : readWorkspaceContextConfig(params.rootDir)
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

/** Actions that change files unless they are a dry run. */
export type RecordWriteAction = 'create' | 'establish' | 'archive' | 'restore'

/** What a call is about to write. The directories are absolute and are the ones the call then uses. */
export interface RecordWriteRequest {
  readonly action: RecordWriteAction
  readonly directories: readonly string[]
}

/** The action a call writes with, or `undefined` for reads and dry runs. */
export function writeActionOf(args: ParsedContextRecordsArgs): RecordWriteAction | undefined {
  switch (args.action) {
    case 'list':
    case 'search':
    case 'audit':
      return undefined
    case 'create':
    case 'establish':
    case 'archive':
    case 'restore':
      return args.dryRun === true ? undefined : args.action
  }
}

/** The located workspace and its settings, for hosts that show or edit them. */
export interface WorkspaceDescription {
  /** Real path of the located workspace, so that views opened through different folders recognise the same workspace. */
  readonly rootDir: string
  /** Real path of the directory this service was opened in. */
  readonly localRootDir: string
  /** Whether context continuation is enabled for this directory (locally or via an opted-in parent). */
  readonly enabled: boolean
  /** Whether the governing workspace lies above `localRootDir`. */
  readonly inherited: boolean
  /** Record folder as links in this session spell it; absolute when the workspace lies above the session. */
  readonly contextPath: string
  readonly workspaceConfig: WorkspaceContextConfig
  readonly effective: Omit<EffectiveContextConfig, 'workspaceConfig' | 'archiveRootDir'> & { readonly archiveRootDir: string }
}

/** The complete set of operations. Adapters call these and add nothing but input, permission and display. */
export interface ContextContinuationService {
  describeWorkspace(): WorkspaceDescription
  /** Enable context continuation in `cfg.rootDir` (optionally with the contained `.fbcc/` layout). */
  enableWorkspace(options?: { readonly contained?: boolean }): Promise<WorkspaceDescription>
  /** Disable context continuation in `cfg.rootDir`, leaving existing default records untouched. */
  disableWorkspace(): Promise<WorkspaceDescription>
  /** Change the given settings in `cfg.rootDir`, or clear all of them with `null`. Follows the rules of {@link initWorkspaceContext}. */
  configureWorkspace(patch: WorkspaceContextPatch | null): Promise<WorkspaceDescription>
  previewRecord(
    args: { readonly task: string; readonly file?: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<RecordFilePreview>
  getPrompt(overrides?: PromptOverrides): PromptExecutionResult
  executeRecords(
    args: ParsedContextRecordsArgs,
    overrides?: RecordsOverrides,
    options?: {
      readonly signal?: AbortSignal
      /** Called right before a call writes. Throw to refuse, preferably with the code `write-denied`. */
      readonly authorizeWrite?: (request: RecordWriteRequest) => void | Promise<void>
    },
  ): Promise<ContextRecordsExecutionResult>
  extractLinks(args: ParsedExtractLinksArgs, overrides?: PathOverrides): ExtractLinksExecutionResult
  prepareHandoff(args: ParsedHandoffArgs, overrides?: PathOverrides): HandoffExecutionResult
}

/** Shared model-facing tool description for `context_records`. */
export const CONTEXT_RECORDS_TOOL_DESCRIPTION = 'Manage dated work records. List and search omit discarded drafts; restore accepts them.'

/** Shared JSON Schema for `context_records` parameters. */
export const CONTEXT_RECORDS_PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: CONTEXT_RECORDS_ACTIONS },
    workspace: {
      type: 'string',
      description: 'Path in the target project (pass an absolute path over MCP, whose server cwd may not be the workspace). Uses the nearest .fbcc/ at or above it.',
    },
    scope: {
      type: 'string',
      enum: LIST_RECORDS_SCOPES,
      description: 'Defaults to active for list, all for search.',
    },
    query: {
      type: 'string',
      description: 'Search metadata and text (AND terms, quoted phrases).',
    },
    limit: { type: 'integer', description: `Page size 1..${MAX_RECORDS_LIMIT} (default ${DEFAULT_RECORDS_LIMIT}).` },
    offset: { type: 'integer', description: 'Page offset (>= 0).' },
    slug: { type: 'string', description: 'ASCII kebab-case without date (create).' },
    title: { type: 'string', description: 'Display title (create).' },
    body: { type: 'string', description: 'Verbatim README.md markdown; omit for template (create).' },
    date: { type: 'string', description: 'YYYY-MM-DD, default today (create).' },
    placeholder: { type: 'boolean', description: 'Draft (true) or established (false) on create.' },
    task: { type: 'string', description: 'Record name, slug or path (establish/archive/restore).' },
    dropScratch: { type: 'boolean', description: 'Delete scratch/ on archive.' },
    establish: { type: 'boolean', description: 'Promote draft on archive or restore.' },
    forcePlaceholder: { type: 'boolean', description: 'Discard protected draft on archive.' },
    dryRun: { type: 'boolean', description: 'Preview writes.' },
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

function optLimit(obj: Record<string, unknown>): number | undefined {
  const value = obj.limit
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_RECORDS_LIMIT) {
    throw new ContextContinuationError('invalid-input', `Argument "limit" must be an integer between 1 and ${MAX_RECORDS_LIMIT}.`)
  }
  return value
}

function optOffset(obj: Record<string, unknown>): number | undefined {
  const value = obj.offset
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContextContinuationError('invalid-input', 'Argument "offset" must be a non-negative integer.')
  }
  return value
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
  list: new Set(['action', 'scope', 'includeDeadbeef', 'limit', 'offset']),
  search: new Set(['action', 'query', 'scope', 'includeDeadbeef', 'limit', 'offset']),
  audit: new Set(['action']),
  create: new Set(['action', 'slug', 'title', 'body', 'date', 'placeholder', 'templatePath', 'dryRun']),
  establish: new Set(['action', 'task', 'dryRun']),
  archive: new Set(['action', 'task', 'dropScratch', 'establish', 'forcePlaceholder', 'dryRun']),
  restore: new Set(['action', 'task', 'establish', 'dryRun']),
}

interface ParseRecordsOptions {
  readonly allowTemplatePath?: boolean
  readonly allowIncludeDeadbeef?: boolean
  readonly allowWindow?: boolean
  /** Accept `workspace`. Off by default because callers that already fixed the root must reject it. */
  readonly allowWorkspace?: boolean
}

/** Validate and narrow untrusted `context_records` arguments. */
export function parseContextRecordsArgs(raw: unknown, options?: ParseRecordsOptions): ParseResult<ParsedContextRecordsArgs> {
  return parseWith(raw, ({ workspace: rawWorkspace, ...obj }) => {
    const args = parseActionArgs(obj, options)
    if (rawWorkspace === undefined) return args
    if (options?.allowWorkspace !== true) {
      throw new ContextContinuationError('invalid-input', 'Argument "workspace" is not supported here.')
    }
    if (typeof rawWorkspace !== 'string') {
      throw new ContextContinuationError('invalid-input', 'Argument "workspace" must be a string.')
    }
    return { ...args, workspace: rawWorkspace }
  })
}

function parseActionArgs(obj: Record<string, unknown>, options?: ParseRecordsOptions): ContextRecordsActionArgs {
  if (typeof obj.action !== 'string' || !Object.hasOwn(ALLOWED_KEYS_BY_ACTION, obj.action)) {
    throw new ContextContinuationError('invalid-input', 'action must be "list", "search", "create", "establish", "archive", "restore", or "audit".')
  }
  const action = obj.action as ContextRecordsAction
  const allowedKeys = ALLOWED_KEYS_BY_ACTION[action]
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new ContextContinuationError('invalid-input', `Unsupported argument "${key}" for action "${action}".`)
    }
  }
  if (options?.allowWindow === false && (obj.limit !== undefined || obj.offset !== undefined)) {
    const badKey = obj.limit !== undefined ? 'limit' : 'offset'
    throw new ContextContinuationError('invalid-input', `Unsupported argument "${badKey}" for action "${action}".`)
  }
  switch (action) {
    case 'list': {
      const scope = optListScope(obj)
      const includeDeadbeef = optBoolean(obj, 'includeDeadbeef')
      if (includeDeadbeef !== undefined && options?.allowIncludeDeadbeef !== true) {
        throw new ContextContinuationError('invalid-input', '"includeDeadbeef" is not allowed in this context. context_records list/search omit discarded deadbeef/ placeholders, while restore accepts deadbeef/ records by name, slug, or path.')
      }
      if (includeDeadbeef === true && (scope ?? 'active') === 'active') {
        throw new ContextContinuationError('invalid-input', '"includeDeadbeef" requires scope "archived" or "all".')
      }
      const limit = optLimit(obj)
      const offset = optOffset(obj)
      return {
        action: 'list',
        ...(scope !== undefined ? { scope } : {}),
        ...(includeDeadbeef !== undefined ? { includeDeadbeef } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
      }
    }
    case 'search': {
      const query = compileRecordQuery(optString(obj, 'query') ?? '').raw
      const scope = optListScope(obj)
      const includeDeadbeef = optBoolean(obj, 'includeDeadbeef')
      if (includeDeadbeef !== undefined && options?.allowIncludeDeadbeef !== true) {
        throw new ContextContinuationError('invalid-input', '"includeDeadbeef" is not allowed in this context. context_records list/search omit discarded deadbeef/ placeholders, while restore accepts deadbeef/ records by name, slug, or path.')
      }
      if (includeDeadbeef === true && scope === 'active') {
        throw new ContextContinuationError('invalid-input', '"includeDeadbeef" requires scope "archived" or "all".')
      }
      const limit = optLimit(obj)
      const offset = optOffset(obj)
      return {
        action: 'search',
        query,
        ...(scope !== undefined ? { scope } : {}),
        ...(includeDeadbeef !== undefined ? { includeDeadbeef } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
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
      const body = optString(obj, 'body')
      if (body !== undefined && templatePath !== undefined) {
        throw new ContextContinuationError('invalid-input', 'Cannot combine "body" and "templatePath" on create.')
      }
      return {
        action: 'create',
        slug,
        title: optString(obj, 'title'),
        ...(body === undefined ? { templatePath } : { body }),
        date: optString(obj, 'date'),
        placeholder: optBoolean(obj, 'placeholder'),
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
      throw new ContextContinuationError('invalid-input', 'action must be "list", "search", "create", "establish", "archive", "restore", or "audit".')
  }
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

function formatRecordSummaryRow(record: TaskRecordSummary, scope: ListRecordsScope): string {
  const labelPath = scope === 'active' ? record.name : record.taskDir
  const flags = [
    record.state === 'archived' ? (record.archiveBucket === 'deadbeef' ? 'deadbeef' : 'archived') : '',
    record.hasPlaceholder ? 'placeholder' : '',
    record.scratchEntries > 0 ? `scratch=${record.scratchEntries}` : '',
  ].filter(Boolean).join(', ')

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
}

/** Format any structured service result into lines, stderr warnings, exit code, and combined text. */
export function formatContextResult(result: ContextExecutionResult): FormattedContextOutput {
  const activeWarning = 'activeWarning' in result && typeof result.activeWarning === 'string'
    ? result.activeWarning
    : undefined
  const finish = (lines: readonly string[], warnings: readonly string[] = [], exitCode: 0 | 1 = 0): FormattedContextOutput => {
    const outputLines = [
      ...(activeWarning !== undefined ? [activeWarning] : []),
      ...('workspace' in result ? [`Workspace: ${result.workspace}`] : []),
      ...lines,
    ]
    return {
      lines: outputLines,
      warnings,
      exitCode,
      text: [...outputLines, ...warnings].join('\n'),
    }
  }

  switch (result.action) {
    case 'prompt':
      return finish(result.prompt === '' ? [] : [result.prompt])
    case 'extract':
      return finish(result.targets.map(target => target.mention))
    case 'init': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const verb = { created: 'Created', updated: 'Updated', unchanged: 'Unchanged' }[result.status]
      return finish([`${prefix}${verb} ${result.configPath} (records: ${result.contextDir}/, archive: ${result.archiveDir}/)`])
    }
    case 'uninit': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      return finish([`${prefix}${result.status === 'removed' ? 'Removed' : 'Unchanged'} ${result.configPath}`])
    }
    case 'handoff':
      if (result.targets.length === 0) {
        return finish([], [`No matching context links found under ${result.contextDir}/.`], 1)
      }
      return finish(result.promptText === '' ? [] : [result.promptText])
    case 'list': {
      const deadbeefOmittedNote = !result.includeDeadbeef && result.counts.archivedDeadbeef > 0
        ? `${result.counts.archivedDeadbeef} discarded placeholder record(s) in ${result.archiveDir}/deadbeef/ omitted`
        : ''
      if (result.total === 0) {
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
      if (result.records.length === 0) {
        return finish([`No context records at offset ${result.offset} (total matching records: ${result.total}; use offset < ${result.total}).`])
      }
      const header = result.scope === 'archived'
        ? `Archived records under ${result.archiveDir}/:`
        : result.scope === 'all'
          ? `Context records (active: ${result.contextDir}/, archive: ${result.archiveDir}/):`
          : `Active records under ${result.contextDir}/:`
      const rows = result.records.map(record => formatRecordSummaryRow(record, result.scope))
      const footers: string[] = []
      if (result.nextOffset !== undefined) {
        footers.push(`(showing ${result.offset + 1}-${result.offset + result.records.length} of ${result.total}; pass offset: ${result.nextOffset} for older records)`)
      } else if (result.offset > 0) {
        footers.push(`(showing ${result.offset + 1}-${result.offset + result.records.length} of ${result.total})`)
      }
      if ((result.scope === 'archived' || result.scope === 'all') && deadbeefOmittedNote) {
        footers.push(`(${deadbeefOmittedNote})`)
      }
      return finish([header, ...rows, ...footers])
    }
    case 'search': {
      const deadbeefOmittedNote = !result.includeDeadbeef && result.counts.archivedDeadbeef > 0
        ? `${result.counts.archivedDeadbeef} discarded placeholder record(s) in ${result.archiveDir}/deadbeef/ omitted`
        : ''
      if (result.total === 0) {
        if (result.scope === 'archived') {
          return finish([deadbeefOmittedNote
            ? `No archived context records matching "${result.query}" under ${result.archiveDir}/ (${deadbeefOmittedNote}).`
            : `No archived context records matching "${result.query}" under ${result.archiveDir}/.`])
        }
        if (result.scope === 'all') {
          return finish([deadbeefOmittedNote
            ? `No active or archived context records matching "${result.query}" under ${result.contextDir}/ or ${result.archiveDir}/ (${deadbeefOmittedNote}).`
            : `No active or archived context records matching "${result.query}" under ${result.contextDir}/ or ${result.archiveDir}/.`])
        }
        if (result.counts.archivedFormal > 0) {
          return finish([`No active context records matching "${result.query}" under ${result.contextDir}/ (${result.counts.archivedFormal} formal archived record(s) under ${result.archiveDir}/ not searched; use scope "all" or "archived").`])
        }
        return finish([`No active context records matching "${result.query}" under ${result.contextDir}/.`])
      }
      if (result.records.length === 0) {
        return finish([`No matching context records for "${result.query}" at offset ${result.offset} (total matching records: ${result.total}; use offset < ${result.total}).`])
      }
      const header = result.scope === 'archived'
        ? `Search results for "${result.query}" under ${result.archiveDir}/:`
        : result.scope === 'all'
          ? `Search results for "${result.query}" (active: ${result.contextDir}/, archive: ${result.archiveDir}/):`
          : `Search results for "${result.query}" under ${result.contextDir}/:`
      const rows = result.records.flatMap(record => [
        formatRecordSummaryRow(record, result.scope),
        ...record.matches.map(match => `  ${match.file}:${match.line}: ${match.preview}`),
      ])
      const footers: string[] = []
      if (result.nextOffset !== undefined) {
        footers.push(`(showing ${result.offset + 1}-${result.offset + result.records.length} of ${result.total} matching record(s); pass offset: ${result.nextOffset} for more)`)
      } else if (result.offset > 0) {
        footers.push(`(showing ${result.offset + 1}-${result.offset + result.records.length} of ${result.total} matching record(s))`)
      }
      if ((result.scope === 'archived' || result.scope === 'all') && deadbeefOmittedNote) {
        footers.push(`(${deadbeefOmittedNote})`)
      }
      return finish([header, ...rows, ...footers])
    }
    case 'create': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const marker = result.hasPlaceholder ? ' [placeholder]' : ''
      return finish([`${prefix}Created ${result.readmePath}${marker}`])
    }
    case 'establish': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const note = result.hadPlaceholder ? '' : ' (already active)'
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
          const protection = item.assessment.discardProtected
            ? ` (discard protected: ${item.assessment.reasons.join('; ')})`
            : ''
          return `warning: placeholder ${item.taskDir}${protection}`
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

async function maybeAttachActiveWarning(
  result: ContextRecordsExecutionResult,
  threshold: number,
  paths: ResolvedContextPaths,
  signal?: AbortSignal,
): Promise<ContextRecordsExecutionResult> {
  if (!Number.isSafeInteger(threshold) || threshold <= 0) return result
  let active: number
  if (result.action === 'list' || result.action === 'search') {
    active = result.counts.active
  } else if ((result.action === 'create' || result.action === 'restore') && !result.dryRun) {
    // A failed advisory read must never turn a committed mutation into a failed tool call.
    try {
      active = (await countRecords(paths, signal)).active
    } catch {
      return result
    }
  } else {
    return result
  }
  if (!exceedsActiveThreshold(active, threshold)) return result
  return {
    ...result,
    activeWarning: `Warning: ${active} active records exceed threshold ${threshold}; mention once and suggest archiving finished records (not authorization to archive).`,
  }
}

/** Create a unified {@link ContextContinuationService} bound to static or dynamic config. */
export function createContextContinuationService(
  configOrGetter: ContextServiceConfig | (() => ContextServiceConfig) = {},
): ContextContinuationService {
  const readConfig = (): ContextServiceConfig => (typeof configOrGetter === 'function' ? configOrGetter() : configOrGetter)
  const confine = (cfg: ContextServiceConfig, rootDir: string, directories: readonly string[]): void => {
    if (cfg.confineToWorkspace !== true || directories.every(directory => isPathWithinRoots(directory, [rootDir]))) return
    throw new ContextContinuationError('outside-context', 'Record paths must stay inside the workspace.')
  }
  const locate = (base: string, cfg: ContextServiceConfig, workspace: string | undefined): LocatedWorkspace => {
    if (!cfg.lockRoot) return locateWorkspace(base, { workspace, homedir: cfg.homedir })
    if (workspace !== undefined) {
      throw new ContextContinuationError('invalid-input', 'Argument "workspace" is not allowed when the workspace root is locked.')
    }
    // Skips the lookup, but a missing config must still be reported.
    return { rootDir: base, enabled: isWorkspaceRoot(base), inherited: false }
  }
  const locatedFor = (cfg: ContextServiceConfig, workspace?: string): LocatedWorkspace => {
    if (cfg.rootDir === undefined) throw new ContextContinuationError('invalid-input', 'No directory to locate the workspace from.')
    const located = locate(resolve(cfg.rootDir), cfg, workspace)
    const configPath = workspaceContextConfigPath(located.rootDir)
    // Settings are written to a temporary sibling first, so the folder counts as well as the file.
    confine(cfg, located.rootDir, [dirname(configPath), configPath])
    return located
  }
  const rootFor = (cfg: ContextServiceConfig, workspace?: string): string => locatedFor(cfg, workspace).rootDir
  const localDirFor = (cfg: ContextServiceConfig): string => {
    if (cfg.rootDir === undefined) throw new ContextContinuationError('invalid-input', 'No directory to locate the workspace from.')
    const localDir = resolve(cfg.rootDir)
    confine(cfg, localDir, [join(localDir, WORKSPACE_HOME_DIR), workspaceContextConfigPath(localDir)])
    return localDir
  }
  const pathsFor = (cfg: ContextServiceConfig, overrides?: RecordsOverrides & { readonly workspace?: string; readonly opening?: TemplateConfig }) => {
    const rootDir = rootFor(cfg, overrides?.workspace)
    const effective = resolveEffectiveContextConfig({ rootDir, global: cfg, overrides })
    const paths = resolveContextPaths({
      rootDir,
      contextDir: effective.contextDir,
      archiveRootDir: effective.archiveRootDir,
    })
    confine(cfg, rootDir, [paths.contextDirAbs, paths.archiveBaseAbs])
    return { effective, paths }
  }
  const describe = (cfg: ContextServiceConfig): WorkspaceDescription => {
    const located = locatedFor(cfg)
    const localDir = resolve(cfg.rootDir!)
    const { workspaceConfig, archiveRootDir = DEFAULT_ARCHIVE_DIR, ...effective } = resolveEffectiveContextConfig({ rootDir: located.rootDir, global: cfg })
    return {
      rootDir: realpathSync(located.rootDir),
      localRootDir: realpathSync(localDir),
      enabled: located.enabled,
      inherited: located.inherited,
      contextPath: contextPathFrom(localDir, located.rootDir, effective.contextDir),
      workspaceConfig,
      effective: { ...effective, archiveRootDir },
    }
  }

  return {
    describeWorkspace: () => describe(readConfig()),

    async enableWorkspace(options) {
      const cfg = readConfig()
      const localDir = localDirFor(cfg)
      await initWorkspaceContext({ rootDir: localDir, patch: options?.contained ? CONTAINED_LAYOUT : {} })
      pathsFor(readConfig())
      return describe(readConfig())
    },

    async disableWorkspace() {
      const cfg = readConfig()
      const localDir = localDirFor(cfg)
      const localEnabled = isWorkspaceRoot(localDir)
      if (!localEnabled) {
        const located = locate(localDir, cfg, undefined)
        if (located.enabled && located.inherited) {
          throw new ContextContinuationError(
            'invalid-input',
            `Context continuation is inherited from ${located.rootDir}; disable it there or enable separate records here.`,
          )
        }
      }
      await uninitWorkspaceContext({ rootDir: localDir, homedir: cfg.homedir })
      return describe(readConfig())
    },

    async configureWorkspace(patch) {
      const cfg = readConfig()
      const localDir = localDirFor(cfg)
      const localEnabled = isWorkspaceRoot(localDir)
      if (!localEnabled) {
        const located = locate(localDir, cfg, undefined)
        if (located.enabled && located.inherited) {
          throw new ContextContinuationError(
            'invalid-input',
            `Context continuation is inherited from ${located.rootDir}. Edit settings there or enable separate records in ${localDir} first.`,
          )
        }
        throw new ContextContinuationError(
          'not-found',
          `Context continuation is not enabled in ${localDir}. Enable it first.`,
        )
      }
      await initWorkspaceContext({ rootDir: localDir, patch })
      return describe(readConfig())
    },

    async previewRecord(args, options) {
      return previewRecord(pathsFor(readConfig()).paths, args.task, args.file, options?.signal)
    },

    getPrompt(overrides) {
      const cfg = readConfig()
      const located = cfg.rootDir === undefined ? undefined : locatedFor(cfg, overrides?.workspace)
      const rootDir = located?.rootDir
      const effective = resolveEffectiveContextConfig({ rootDir, global: cfg, overrides })
      const checked = validateContextDir(effective.contextDir)
      if (!checked.ok) {
        throw new ContextContinuationError('invalid-input', `Invalid context directory "${effective.contextDir}": ${checked.reason}`)
      }
      // The model follows this text from the session directory, which may lie below the workspace.
      const contextDir = cfg.rootDir === undefined || rootDir === undefined
        ? checked.normalized
        : contextPathFrom(cfg.rootDir, rootDir, checked.normalized)
      return {
        ok: true,
        action: 'prompt',
        enabled: cfg.rootDir !== undefined && located?.enabled === true,
        contextDir,
        placeholderByDefault: effective.placeholderByDefault,
        prompt: resolvePromptText({
          contextDir,
          placeholderByDefault: effective.placeholderByDefault,
          prompt: overrides?.prompt ?? cfg.prompt,
        }),
      }
    },

    async executeRecords(args, overrides, options) {
      options?.signal?.throwIfAborted()
      const cfg = readConfig()
      const { paths, effective } = pathsFor(cfg, { ...overrides, workspace: args.workspace })
      const where = { ok: true as const, workspace: paths.rootDir, contextDir: paths.contextDir }
      const threshold = overrides?.activeWarningThreshold
        ?? cfg.activeWarningThreshold
        ?? (cfg.surface === 'tool' ? DEFAULT_ACTIVE_WARNING_THRESHOLD : 0)
      const writeAction = writeActionOf(args)
      if (writeAction !== undefined && options?.authorizeWrite !== undefined) {
        await options.authorizeWrite({
          action: writeAction,
          directories: writeAction === 'archive' || writeAction === 'restore'
            ? [paths.contextDirAbs, paths.archiveBaseAbs]
            : [paths.contextDirAbs],
        })
        options.signal?.throwIfAborted()
      }
      switch (args.action) {
        case 'list':
        case 'search': {
          const scope = args.scope ?? (args.action === 'list' ? 'active' : 'all')
          const limit = args.limit ?? (overrides?.unbounded === true || cfg.surface === 'ui' ? undefined : DEFAULT_RECORDS_LIMIT)
          const includeDeadbeef = args.includeDeadbeef === true
          const queryOptions = { scope, includeDeadbeef, limit, offset: args.offset, signal: options?.signal }
          const common = {
            ...where,
            archiveDir: paths.archiveBaseRef,
            scope,
            includeDeadbeef,
          }
          const result: ContextRecordsExecutionResult = args.action === 'list'
            ? { ...common, action: 'list', ...await listRecords(paths, queryOptions) }
            : { ...common, action: 'search', ...await searchRecords(paths, { ...queryOptions, query: args.query }) }
          return maybeAttachActiveWarning(result, threshold, paths, options?.signal)
        }
        case 'audit':
          return { ...where, action: 'audit', ...await auditRecords(paths, options?.signal) }
        case 'create': {
          const created = createRecord(paths, {
            slug: args.slug,
            title: args.title,
            body: args.body,
            date: args.date,
            placeholder: args.placeholder ?? effective.placeholderByDefault,
            requireTemplate: effective.requireTemplate,
            templatePath: args.templatePath,
            dryRun: args.dryRun,
          })
          return maybeAttachActiveWarning({
            ...where,
            action: 'create',
            ...created,
          }, threshold, paths, options?.signal)
        }
        case 'establish':
          return { ...where, action: 'establish', ...establishRecord(paths, args) }
        case 'archive':
          return { ...where, action: 'archive', ...await archiveRecord(paths, args, options?.signal) }
        case 'restore':
          return maybeAttachActiveWarning(
            { ...where, action: 'restore', ...await restoreRecord(paths, args, options?.signal) },
            threshold,
            paths,
            options?.signal,
          )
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
      })
      const openingDir = cfg.rootDir === undefined
        ? paths.contextDir
        : contextPathFrom(cfg.rootDir, paths.rootDir, paths.contextDir)
      return {
        ok: true,
        action: 'handoff',
        ...resolveHandoff(paths, args.source, {
          opening: effective.opening,
          openingDir,
          locale: args.locale ?? cfg.locale,
        }),
      }
    },
  }
}
