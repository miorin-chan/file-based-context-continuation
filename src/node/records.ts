/**
 * Node.js filesystem lifecycle for dated record directories under any
 * configured context directory (`tasks/` by default), plus path-only handoff
 * target resolution.
 *
 * Pure naming, template rendering, metadata extraction, and placeholder
 * heuristics live in `../core/lifecycle.ts`; this module performs filesystem I/O
 * and symlink-safe containment checks.
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import {
  DEFAULT_CONTEXT_DIR,
  validateContextDir,
  type TemplateConfig,
} from '../core/config.js'
import {
  ContextContinuationError,
  isContextContinuationError,
  type ContextErrorCode,
} from '../core/errors.js'
import { composeHandoffPayload, type HandoffPayload } from '../core/handoff.js'
import {
  DEADBEEF_ARCHIVE_DIR,
  DEFAULT_ARCHIVE_DIR,
  EXTERNAL_ROOT_ARCHIVE_DIR,
  PLACEHOLDER_LIMITS,
  PLACEHOLDER_MARKER,
  RESERVED_RECORD_DIRS,
  SCRATCH_DIR_NAME,
  TEMPLATE_DIR_NAME,
  TEMPLATE_FILE_NAME,
  evaluatePlaceholderContent,
  extractRecordReadmeMeta,
  formatLocalDate,
  parseRecordName,
  promoteRecordReadmeStatus,
  renderDefaultRecordTemplate,
  renderRecordTemplate,
  validateRecordDate,
  validateRecordSlug,
  type ArchiveBucket,
  type ExternalTaskReference,
  type PlaceholderAssessment,
} from '../core/lifecycle.js'
import {
  extractContextTargets,
  matchContextTargets,
  parseMarkdownPathTarget,
  scanMarkdownLinkDestinations,
  type ExtractLinksScope,
  type MatchedContextTarget,
} from '../core/links.js'

export {
  DEADBEEF_ARCHIVE_DIR,
  DEFAULT_ARCHIVE_DIR,
  EXTERNAL_ROOT_ARCHIVE_DIR,
  PLACEHOLDER_LIMITS,
  PLACEHOLDER_MARKER,
  RESERVED_RECORD_DIRS,
  SCRATCH_DIR_NAME,
  TEMPLATE_DIR_NAME,
  TEMPLATE_FILE_NAME,
  formatLocalDate,
  type ArchiveBucket,
  type ExternalTaskReference,
  type PlaceholderAssessment,
}

const YEAR_PATTERN = /^\d{4}$/
const SLUG_TOKEN_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const MD_FILE_PATTERN = /\.(?:mdx?|markdown)$/i
const REF_DEF_DEST_RE = /^ {0,3}\[[^\]]+\]:[ \t]*(?:<([^>\n]+)>|([^\s\n]+))/
const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.pnpm-store',
  'raw',
  'snapshots',
  'vendor',
  'target',
])

/** Resolved filesystem and display paths for one context directory configuration. */
export interface ResolvedContextPaths {
  readonly rootDir: string
  readonly canonicalRootDir: string
  readonly contextDir: string
  readonly contextDirAbs: string
  readonly canonicalContextDirAbs: string
  readonly insideRoot: boolean
  readonly contextRef: string
  readonly archiveBaseAbs: string
  readonly canonicalArchiveBaseAbs: string
  readonly archiveBaseRef: string
}

/** Options for {@link createTaskRecord}. */
export interface CreateTaskOptions {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly slug: string
  readonly title?: string
  readonly date?: string
  readonly placeholder?: boolean
  readonly requireTemplate?: boolean
  readonly templatePath?: string
  readonly dryRun?: boolean
}

/** Output returned by {@link createTaskRecord}. */
export interface CreateTaskResult {
  readonly name: string
  readonly taskDir: string
  readonly readmePath: string
  readonly placeholderPath?: string
  readonly dryRun: boolean
}

/** Options for {@link establishTaskRecord}. */
export interface EstablishTaskOptions {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly task: string
  readonly dryRun?: boolean
}

/** Output returned by {@link establishTaskRecord}. */
export interface EstablishTaskResult {
  readonly name: string
  readonly taskDir: string
  readonly readmePath?: string
  readonly placeholderPath: string
  readonly hadPlaceholder: boolean
  readonly updatedStatus: boolean
  readonly dryRun: boolean
}

/** Active record summary returned by {@link listTaskRecords}. */
export interface TaskRecordSummary {
  readonly name: string
  readonly title: string
  readonly status?: string
  readonly taskDir: string
  readonly readmePath?: string
  readonly files: readonly string[]
  readonly hasPlaceholder: boolean
  readonly scratchEntries: number
}

/** Options for {@link archiveTaskRecord}. */
export interface ArchiveTaskOptions {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly task: string
  readonly dropScratch?: boolean
  readonly forcePlaceholder?: boolean
  readonly longerThanUsualDeadbeef?: boolean
  readonly dryRun?: boolean
}

/** Output returned by {@link archiveTaskRecord}. */
export interface ArchiveTaskResult {
  readonly name: string
  readonly source: string
  readonly destination: string
  readonly bucket: ArchiveBucket
  readonly forcedPlaceholder: boolean
  readonly droppedScratchEntries: readonly string[]
  readonly externalReferences: readonly ExternalTaskReference[]
  readonly dryRun: boolean
}

/** One placeholder warning returned by {@link auditTaskRecords}. */
export interface PlaceholderEntry {
  readonly name: string
  readonly taskDir: string
  readonly assessment: PlaceholderAssessment
}

/** Non-destructive report returned by {@link auditTaskRecords}. */
export interface AuditReport {
  readonly duplicates: readonly { readonly name: string; readonly taskDir: string; readonly archiveDir: string }[]
  readonly nonEmptyScratch: readonly { readonly name: string; readonly scratchDir: string; readonly entries: readonly string[] }[]
  readonly placeholders: readonly PlaceholderEntry[]
}

/** Options for {@link findTaskReferences}. */
export interface FindReferencesOptions {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly taskName: string
}

/** Options for {@link resolveHandoffTarget}. */
export interface HandoffTargetOptions {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly markdown?: string
  readonly task?: string
  readonly paths?: readonly string[]
  readonly opening?: TemplateConfig
  readonly locale?: string
  readonly scope?: ExtractLinksScope
}

/** Supported lifecycle actions exposed by the unified `context_records` tool. */
export const CONTEXT_RECORDS_ACTIONS = ['list', 'create', 'establish', 'archive', 'audit'] as const

/** One lifecycle action identifier for `context_records`. */
export type ContextRecordsAction = (typeof CONTEXT_RECORDS_ACTIONS)[number]

/** Validated input union shared by DSH and MCP `context_records` adapters. */
export type ParsedContextRecordsArgs =
  | { readonly action: 'list' | 'audit' }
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

/** Successful execution output returned by {@link executeContextRecords}. */
export type ContextRecordsExecutionResult =
  | { readonly ok: true; readonly action: 'list'; readonly contextDir: string; readonly records: readonly TaskRecordSummary[] }
  | ({ readonly ok: true; readonly action: 'create'; readonly contextDir: string; readonly nextStep?: string } & CreateTaskResult)
  | ({ readonly ok: true; readonly action: 'establish'; readonly contextDir: string } & EstablishTaskResult)
  | ({ readonly ok: true; readonly action: 'archive'; readonly contextDir: string } & ArchiveTaskResult)
  | ({ readonly ok: true; readonly action: 'audit'; readonly contextDir: string } & AuditReport)

/** Shared JSON Schema for the `context_records` lifecycle tool parameters. */
export const CONTEXT_RECORDS_PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: CONTEXT_RECORDS_ACTIONS,
      description: 'Lifecycle action: list active records, create a dated record, establish a confirmed .deadbeef placeholder, archive a completed or unestablished record, or audit duplicates/scratch/placeholders.',
    },
    slug: {
      type: 'string',
      description: 'ASCII kebab-case slug without a YYYY-MM-DD prefix. Required for create.',
    },
    title: {
      type: 'string',
      description: 'Optional display title for create.',
    },
    date: {
      type: 'string',
      description: 'Optional YYYY-MM-DD calendar date for create (defaults to local today).',
    },
    placeholder: {
      type: 'boolean',
      description: 'Write an empty .deadbeef placeholder marker on create. When omitted, follows the configured placeholderByDefault setting.',
    },
    requireTemplate: {
      type: 'boolean',
      description: 'Fail instead of falling back to the built-in template when _template/README.md is missing.',
    },
    task: {
      type: 'string',
      description: 'Dated record name, active slug, or path under the context folder. Required for establish and archive.',
    },
    dropScratch: {
      type: 'boolean',
      description: 'Allow archive to remove non-empty scratch/ contents.',
    },
    forcePlaceholder: {
      type: 'boolean',
      description: 'Allow archive to route a heavy .deadbeef directory into deadbeef/.',
    },
    dryRun: {
      type: 'boolean',
      description: 'Preview create, establish, or archive without modifying disk.',
    },
  },
} as const

/** Format the follow-up hint printed after creating a `.deadbeef` placeholder record. */
export function nextStepForPlaceholderCreate(
  target: string,
  surface: 'tool' | 'cli',
  placeholderPath = '.deadbeef',
): string {
  if (surface === 'cli') {
    return `Keep ${placeholderPath} while exploring; run \`fbcc establish ${target}\` once confirmed, or \`fbcc archive ${target}\` to route into deadbeef/`
  }
  return `Keep .deadbeef while exploring; call context_records {"action":"establish","task":${JSON.stringify(target)}} once active work is confirmed, or {"action":"archive","task":${JSON.stringify(target)}} to route an unestablished placeholder into deadbeef/.`
}

function readOptionalStringArg(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ContextContinuationError('invalid-input', `"${key}" must be a string.`)
  return value
}

function readOptionalBooleanArg(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new ContextContinuationError('invalid-input', `"${key}" must be a boolean.`)
  return value
}

/** Validate and narrow untrusted `context_records` arguments into {@link ParsedContextRecordsArgs}. */
export function parseContextRecordsArgs(
  raw: unknown,
  options?: { readonly allowTemplatePath?: boolean },
): { readonly ok: true; readonly value: ParsedContextRecordsArgs } | { readonly ok: false; readonly code: ContextErrorCode; readonly message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid-input', message: 'Arguments must be an object.' }
  }
  const obj = raw as Record<string, unknown>
  try {
    switch (obj.action) {
      case 'list':
      case 'audit':
        return { ok: true, value: { action: obj.action } }
      case 'create': {
        const slug = readOptionalStringArg(obj, 'slug')?.trim()
        if (!slug) return { ok: false, code: 'invalid-input', message: 'create requires a non-empty "slug".' }
        const templatePath = readOptionalStringArg(obj, 'templatePath')
        if (templatePath !== undefined && options?.allowTemplatePath !== true) {
          return { ok: false, code: 'invalid-input', message: '"templatePath" is not allowed in this context.' }
        }
        return {
          ok: true,
          value: {
            action: 'create',
            slug,
            title: readOptionalStringArg(obj, 'title'),
            date: readOptionalStringArg(obj, 'date'),
            placeholder: readOptionalBooleanArg(obj, 'placeholder'),
            requireTemplate: readOptionalBooleanArg(obj, 'requireTemplate'),
            templatePath,
            dryRun: readOptionalBooleanArg(obj, 'dryRun'),
          },
        }
      }
      case 'establish': {
        const task = readOptionalStringArg(obj, 'task')?.trim()
        if (!task) return { ok: false, code: 'invalid-input', message: 'establish requires a non-empty "task".' }
        return {
          ok: true,
          value: { action: 'establish', task, dryRun: readOptionalBooleanArg(obj, 'dryRun') },
        }
      }
      case 'archive': {
        const task = readOptionalStringArg(obj, 'task')?.trim()
        if (!task) return { ok: false, code: 'invalid-input', message: 'archive requires a non-empty "task".' }
        const forcePlaceholderArg = readOptionalBooleanArg(obj, 'forcePlaceholder')
        const longerArg = readOptionalBooleanArg(obj, 'longerThanUsualDeadbeef')
        const forcePlaceholder = forcePlaceholderArg === true || longerArg === true
          ? true
          : (forcePlaceholderArg === false || longerArg === false ? false : undefined)
        return {
          ok: true,
          value: {
            action: 'archive',
            task,
            dropScratch: readOptionalBooleanArg(obj, 'dropScratch'),
            forcePlaceholder,
            dryRun: readOptionalBooleanArg(obj, 'dryRun'),
          },
        }
      }
      default:
        return { ok: false, code: 'invalid-input', message: 'action must be "list", "create", "establish", "archive", or "audit".' }
    }
  } catch (error) {
    return {
      ok: false,
      code: isContextContinuationError(error) ? error.code : 'invalid-input',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Execute one parsed `context_records` lifecycle action against `options.rootDir` and `options.contextDir`. */
export function executeContextRecords(
  args: ParsedContextRecordsArgs,
  options: {
    readonly rootDir: string
    readonly contextDir: string
    readonly archiveRootDir?: string
    readonly placeholderByDefault?: boolean
    readonly surface?: 'tool' | 'cli'
  },
): ContextRecordsExecutionResult {
  const { rootDir, contextDir, archiveRootDir } = options
  const surface = options.surface ?? 'tool'
  switch (args.action) {
    case 'list':
      return { ok: true, action: 'list', contextDir, records: listTaskRecords({ rootDir, contextDir }) }
    case 'audit':
      return { ok: true, action: 'audit', contextDir, ...auditTaskRecords({ rootDir, contextDir, archiveRootDir }) }
    case 'create': {
      const created = createTaskRecord({
        rootDir,
        contextDir,
        archiveRootDir,
        slug: args.slug,
        title: args.title,
        date: args.date,
        placeholder: args.placeholder ?? (options.placeholderByDefault === true),
        requireTemplate: args.requireTemplate,
        templatePath: args.templatePath,
        dryRun: args.dryRun,
      })
      const target = surface === 'cli' ? created.taskDir : created.name
      return {
        ok: true,
        action: 'create',
        contextDir,
        ...created,
        ...(created.placeholderPath !== undefined
          ? { nextStep: nextStepForPlaceholderCreate(target, surface, created.placeholderPath) }
          : {}),
      }
    }
    case 'establish':
      return {
        ok: true,
        action: 'establish',
        contextDir,
        ...establishTaskRecord({ rootDir, contextDir, task: args.task, dryRun: args.dryRun }),
      }
    case 'archive':
      return {
        ok: true,
        action: 'archive',
        contextDir,
        ...archiveTaskRecord({
          rootDir,
          contextDir,
          archiveRootDir,
          task: args.task,
          dropScratch: args.dropScratch,
          forcePlaceholder: args.forcePlaceholder,
          dryRun: args.dryRun,
        }),
      }
  }
}

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function isAbsoluteAny(raw: string): boolean {
  return isAbsolute(raw) || /^[a-zA-Z]:\//.test(raw)
}

function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function canonicalizeNearest(absPath: string): string {
  let cursor = resolve(absPath)
  const tail: string[] = []
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) return resolve(absPath)
    tail.push(basename(cursor))
    cursor = parent
  }
  const realBase = realpathSync(cursor)
  return tail.length === 0 ? realBase : join(realBase, ...tail.reverse())
}

function displayPath(paths: Pick<ResolvedContextPaths, 'rootDir' | 'canonicalRootDir'>, absPath: string): string {
  const rel = relative(paths.rootDir, absPath)
  if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return toPosix(rel)
  const canonicalRel = relative(paths.canonicalRootDir, absPath)
  if (canonicalRel !== '' && !canonicalRel.startsWith('..') && !isAbsolute(canonicalRel)) {
    return toPosix(canonicalRel)
  }
  return toPosix(absPath)
}

/** Resolve active context and archive paths for any relative, nested, symlinked, or external directory. */
export function resolveContextPaths(options: {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
}): ResolvedContextPaths {
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const canonicalRootDir = canonicalizeNearest(rootDir)
  const rawDir = options.contextDir ?? DEFAULT_CONTEXT_DIR
  const checked = validateContextDir(rawDir)
  if (!checked.ok) {
    throw new ContextContinuationError('invalid-input', `Invalid context directory "${rawDir}": ${checked.reason}`)
  }
  const normalized = checked.normalized
  const contextDirAbs = isAbsoluteAny(normalized) ? resolve(normalized) : resolve(rootDir, normalized)
  const canonicalContextDirAbs = canonicalizeNearest(contextDirAbs)

  const lexicalInside = isInsidePath(rootDir, contextDirAbs)
  const canonicalInside = !lexicalInside && isInsidePath(canonicalRootDir, canonicalContextDirAbs)
  const insideRoot = lexicalInside || canonicalInside
  const contextRef = lexicalInside
    ? toPosix(relative(rootDir, contextDirAbs))
    : canonicalInside
      ? toPosix(relative(canonicalRootDir, canonicalContextDirAbs))
      : toPosix(contextDirAbs)

  let archiveBaseAbs: string
  if (options.archiveRootDir !== undefined) {
    const checkedArchive = validateContextDir(options.archiveRootDir)
    if (!checkedArchive.ok) {
      throw new ContextContinuationError('invalid-input', `Invalid archive directory "${options.archiveRootDir}": ${checkedArchive.reason}`)
    }
    const archiveRootAbs = isAbsoluteAny(checkedArchive.normalized)
      ? resolve(checkedArchive.normalized)
      : resolve(rootDir, checkedArchive.normalized)
    archiveBaseAbs = insideRoot
      ? resolve(archiveRootAbs, contextRef)
      : resolve(archiveRootAbs, basename(contextDirAbs))
  } else if (insideRoot) {
    archiveBaseAbs = resolve(rootDir, DEFAULT_ARCHIVE_DIR, contextRef)
  } else if (dirname(contextDirAbs) === parse(contextDirAbs).root) {
    archiveBaseAbs = resolve(contextDirAbs, EXTERNAL_ROOT_ARCHIVE_DIR)
  } else {
    archiveBaseAbs = resolve(dirname(contextDirAbs), DEFAULT_ARCHIVE_DIR, basename(contextDirAbs))
  }

  const canonicalArchiveBaseAbs = canonicalizeNearest(archiveBaseAbs)
  return {
    rootDir,
    canonicalRootDir,
    contextDir: normalized,
    contextDirAbs,
    canonicalContextDirAbs,
    insideRoot,
    contextRef,
    archiveBaseAbs,
    canonicalArchiveBaseAbs,
    archiveBaseRef: displayPath({ rootDir, canonicalRootDir }, archiveBaseAbs),
  }
}

function readSortedDir(dir: string) {
  return existsSync(dir) && statSync(dir).isDirectory()
    ? readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    : []
}

function previewList(items: readonly string[], limit = 5): string {
  const shown = items.slice(0, limit).join(', ')
  return items.length > limit ? `${shown}, +${items.length - limit} more` : shown
}

/** Check whether `targetPath` resolves inside or equal to at least one root in `rootPaths`, following existing symlinks. */
export function isPathWithinRoots(targetPath: string, rootPaths: readonly string[]): boolean {
  if (rootPaths.length === 0) return false
  const canonicalTarget = canonicalizeNearest(targetPath)
  return rootPaths.some((rootPath) => {
    const canonicalRoot = canonicalizeNearest(rootPath)
    return canonicalTarget === canonicalRoot || isInsidePath(canonicalRoot, canonicalTarget)
  })
}

function moveDirectoryAtomic(sourceAbs: string, destAbs: string): void {
  try {
    renameSync(sourceAbs, destAbs)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code !== 'EXDEV') throw error
    cpSync(sourceAbs, destAbs, { recursive: true, verbatimSymlinks: true })
    rmSync(sourceAbs, { recursive: true, force: true })
  }
}

/** Create a dated record directory under `contextDir`, reusing `_template/README.md` (or `templatePath`) when present. */
export function createTaskRecord(options: CreateTaskOptions): CreateTaskResult {
  const paths = resolveContextPaths(options)
  const slug = validateRecordSlug(options.slug)
  const { date, year } = validateRecordDate(options.date ?? formatLocalDate())
  const name = `${date}-${slug}`
  const placeholder = options.placeholder === true

  const explicitTemplate = options.templatePath !== undefined
    ? (isAbsoluteAny(options.templatePath) ? resolve(options.templatePath) : resolve(paths.rootDir, options.templatePath))
    : undefined
  const templateAbs = explicitTemplate ?? resolve(paths.contextDirAbs, TEMPLATE_DIR_NAME, TEMPLATE_FILE_NAME)
  const hasTemplate = existsSync(templateAbs) && statSync(templateAbs).isFile()
  if ((options.requireTemplate || explicitTemplate !== undefined) && !hasTemplate) {
    throw new ContextContinuationError('missing-template', `Task template is missing: ${displayPath(paths, templateAbs)}`)
  }

  const absTaskDir = resolve(paths.contextDirAbs, name)
  if (existsSync(absTaskDir)) {
    throw new ContextContinuationError('already-exists', `Task directory already exists: ${displayPath(paths, absTaskDir)}. Reuse it or choose another slug.`)
  }

  for (const absArchiveDir of [
    resolve(paths.archiveBaseAbs, year, name),
    resolve(paths.archiveBaseAbs, DEADBEEF_ARCHIVE_DIR, name),
  ]) {
    if (existsSync(absArchiveDir)) {
      throw new ContextContinuationError(
        'already-exists',
        `Archived task already exists at ${displayPath(paths, absArchiveDir)}. Choose another slug or date.`,
      )
    }
  }

  const title = options.title?.trim() || slug
  const rendered = hasTemplate
    ? renderRecordTemplate({
      template: readFileSync(templateAbs, 'utf8'),
      title,
      date,
      slug,
      name,
      contextDir: paths.contextRef,
      placeholder,
    })
    : renderDefaultRecordTemplate({ title, date, placeholder })

  const absReadme = join(absTaskDir, TEMPLATE_FILE_NAME)
  const absMarker = join(absTaskDir, PLACEHOLDER_MARKER)

  if (!options.dryRun) {
    mkdirSync(absTaskDir, { recursive: true })
    writeFileSync(absReadme, rendered, 'utf8')
    if (placeholder) writeFileSync(absMarker, '', 'utf8')
  }

  return {
    name,
    taskDir: displayPath(paths, absTaskDir),
    readmePath: displayPath(paths, absReadme),
    ...(placeholder ? { placeholderPath: displayPath(paths, absMarker) } : {}),
    dryRun: Boolean(options.dryRun),
  }
}

function collectDurableFiles(taskDir: string, currentDir: string, out: string[]): void {
  for (const entry of readSortedDir(currentDir)) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    if (currentDir === taskDir && entry.name === SCRATCH_DIR_NAME) continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      collectDurableFiles(taskDir, full, out)
    } else if (entry.isFile()) {
      out.push(toPosix(relative(taskDir, full)))
    }
  }
}

/** List active dated records inside `contextDir`. */
export function listTaskRecords(options: {
  readonly rootDir?: string
  readonly contextDir?: string
} = {}): readonly TaskRecordSummary[] {
  const paths = resolveContextPaths(options)
  const records: TaskRecordSummary[] = []
  for (const entry of readSortedDir(paths.contextDirAbs)) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || parseRecordName(entry.name) === undefined) continue
    const taskAbs = join(paths.contextDirAbs, entry.name)
    const files: string[] = []
    collectDurableFiles(taskAbs, taskAbs, files)
    files.sort((a, b) => {
      if (a === TEMPLATE_FILE_NAME) return -1
      if (b === TEMPLATE_FILE_NAME) return 1
      return a.localeCompare(b)
    })
    const readmeAbs = join(taskAbs, TEMPLATE_FILE_NAME)
    const hasReadme = existsSync(readmeAbs) && statSync(readmeAbs).isFile()
    const meta = hasReadme
      ? extractRecordReadmeMeta(readFileSync(readmeAbs, 'utf8'), entry.name)
      : { title: entry.name }
    const scratchAbs = join(taskAbs, SCRATCH_DIR_NAME)
    const scratchEntries = existsSync(scratchAbs) && statSync(scratchAbs).isDirectory()
      ? readdirSync(scratchAbs).length
      : 0
    records.push({
      name: entry.name,
      title: meta.title,
      ...(meta.status === undefined ? {} : { status: meta.status }),
      taskDir: displayPath(paths, taskAbs),
      ...(hasReadme ? { readmePath: displayPath(paths, readmeAbs) } : {}),
      files,
      hasPlaceholder: existsSync(join(taskAbs, PLACEHOLDER_MARKER)),
      scratchEntries,
    })
  }
  return records
}

function listArchivedEntries(paths: ResolvedContextPaths): readonly { readonly name: string; readonly archiveDir: string }[] {
  const entries: { name: string; archiveDir: string }[] = []
  for (const bucketEntry of readSortedDir(paths.archiveBaseAbs)) {
    if (!bucketEntry.isDirectory()) continue
    if (!YEAR_PATTERN.test(bucketEntry.name) && bucketEntry.name !== DEADBEEF_ARCHIVE_DIR) continue
    for (const taskEntry of readSortedDir(join(paths.archiveBaseAbs, bucketEntry.name))) {
      if (taskEntry.isDirectory()) {
        entries.push({
          name: taskEntry.name,
          archiveDir: displayPath(paths, join(paths.archiveBaseAbs, bucketEntry.name, taskEntry.name)),
        })
      }
    }
  }
  return entries
}

function listArchivedBySlug(paths: ResolvedContextPaths, slug: string): string[] {
  return listArchivedEntries(paths)
    .filter(entry => parseRecordName(entry.name)?.slug === slug)
    .map(entry => entry.archiveDir)
}

function findExistingArchive(paths: ResolvedContextPaths, year: string, name: string): string | undefined {
  for (const bucket of [year, DEADBEEF_ARCHIVE_DIR]) {
    const abs = resolve(paths.archiveBaseAbs, bucket, name)
    if (existsSync(abs)) return displayPath(paths, abs)
  }
  return undefined
}

function resolveTaskDirInput(
  paths: ResolvedContextPaths,
  taskInput: string,
): { readonly name: string; readonly year: string; readonly absDir: string } {
  const trimmed = taskInput.trim()
  if (trimmed === '') throw new ContextContinuationError('invalid-input', 'Task identifier cannot be empty.')

  const isExplicitPath = isAbsoluteAny(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed === '.'
    || trimmed === '..'

  if (!isExplicitPath) {
    if (RESERVED_RECORD_DIRS.has(trimmed)) {
      throw new ContextContinuationError('reserved-directory', `Cannot archive reserved directory: ${paths.contextRef}/${trimmed}`)
    }
    const parsed = parseRecordName(trimmed)
    if (parsed !== undefined) {
      return { name: parsed.name, year: parsed.year, absDir: resolve(paths.contextDirAbs, parsed.name) }
    }
    if (/^\d{4}-\d{2}-\d{2}-/.test(trimmed)) {
      throw new ContextContinuationError('invalid-input', `Task directory name must match YYYY-MM-DD-<kebab-case>: ${trimmed}`)
    }
    if (SLUG_TOKEN_PATTERN.test(trimmed)) {
      const activeMatches = readSortedDir(paths.contextDirAbs)
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => parseRecordName(entry.name))
        .filter((item): item is NonNullable<typeof item> => item !== undefined && item.slug === trimmed)
      if (activeMatches.length === 1) {
        const hit = activeMatches[0]!
        return { name: hit.name, year: hit.year, absDir: resolve(paths.contextDirAbs, hit.name) }
      }
      if (activeMatches.length > 1) {
        throw new ContextContinuationError('invalid-input', `Ambiguous task slug "${trimmed}": matches ${activeMatches.map(item => item.name).join(', ')}`)
      }
      const archivedMatches = listArchivedBySlug(paths, trimmed)
      if (archivedMatches.length === 1) {
        throw new ContextContinuationError('not-found', `Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}" (already archived at ${archivedMatches[0]})`)
      }
      if (archivedMatches.length > 1) {
        throw new ContextContinuationError('not-found', `Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}" (archived at: ${archivedMatches.join(', ')})`)
      }
      throw new ContextContinuationError('not-found', `Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}"`)
    }
    throw new ContextContinuationError('invalid-input', `Task directory name must match YYYY-MM-DD-<kebab-case> or an active slug: ${trimmed}`)
  }

  const candidate = isAbsoluteAny(trimmed) ? resolve(trimmed) : resolve(paths.rootDir, trimmed)
  const lexicalRel = relative(paths.contextDirAbs, candidate)
  const canonicalCandidate = canonicalizeNearest(candidate)
  const canonicalRel = relative(paths.canonicalContextDirAbs, canonicalCandidate)

  const useLexical = lexicalRel !== '' && !lexicalRel.startsWith('..') && !isAbsolute(lexicalRel)
  const rel = useLexical ? lexicalRel : canonicalRel
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep) || rel.includes('/')) {
    throw new ContextContinuationError('outside-context', `Task path must be a direct subdirectory of ${paths.contextRef}/: ${taskInput}`)
  }
  if (RESERVED_RECORD_DIRS.has(rel)) {
    throw new ContextContinuationError('reserved-directory', `Cannot archive reserved directory: ${paths.contextRef}/${rel}`)
  }
  const parsed = parseRecordName(rel)
  if (parsed === undefined) {
    throw new ContextContinuationError('invalid-input', `Task directory name must match YYYY-MM-DD-<kebab-case>: ${rel}`)
  }
  return {
    name: parsed.name,
    year: parsed.year,
    absDir: useLexical ? candidate : resolve(paths.contextDirAbs, parsed.name),
  }
}

/** Promote an active `.deadbeef` placeholder record to an established record. */
export function establishTaskRecord(options: EstablishTaskOptions): EstablishTaskResult {
  const paths = resolveContextPaths(options)
  const { name, absDir } = resolveTaskDirInput(paths, options.task)
  const sourceRel = displayPath(paths, absDir)
  if (!existsSync(absDir) || !lstatSync(absDir).isDirectory()) {
    throw new ContextContinuationError('not-found', `Task directory does not exist: ${sourceRel}`)
  }
  const markerAbs = join(absDir, PLACEHOLDER_MARKER)
  const hadPlaceholder = existsSync(markerAbs)
  const readmeAbs = join(absDir, TEMPLATE_FILE_NAME)
  const hasReadme = existsSync(readmeAbs) && statSync(readmeAbs).isFile()

  let updatedStatus = false
  let nextReadme = ''
  if (hasReadme) {
    const promoted = promoteRecordReadmeStatus(readFileSync(readmeAbs, 'utf8'))
    updatedStatus = promoted.updated
    nextReadme = promoted.text
  }

  if (!options.dryRun) {
    if (hadPlaceholder) rmSync(markerAbs, { force: true })
    if (updatedStatus) writeFileSync(readmeAbs, nextReadme, 'utf8')
  }

  return {
    name,
    taskDir: sourceRel,
    ...(hasReadme ? { readmePath: displayPath(paths, readmeAbs) } : {}),
    placeholderPath: displayPath(paths, markerAbs),
    hadPlaceholder,
    updatedStatus,
    dryRun: Boolean(options.dryRun),
  }
}

interface GitignoreDirs {
  readonly rooted: ReadonlySet<string>
  readonly anyDepth: ReadonlySet<string>
}

function readGitignoreIgnoredDirs(rootDir: string): GitignoreDirs {
  const rooted = new Set<string>()
  const anyDepth = new Set<string>()
  const gitignorePath = join(rootDir, '.gitignore')
  if (!existsSync(gitignorePath) || !statSync(gitignorePath).isFile()) {
    return { rooted, anyDepth }
  }
  const content = readFileSync(gitignorePath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
    if (!trimmed.endsWith('/') || /[*?[]/.test(trimmed)) continue
    const isRooted = trimmed.startsWith('/')
    const body = trimmed.replace(/^\/+|\/+$/g, '')
    if (body === '' || body.includes('/')) continue
    if (isRooted) rooted.add(resolve(rootDir, body))
    else anyDepth.add(body)
  }
  return { rooted, anyDepth }
}

function collectMarkdownFiles(
  dir: string,
  skipDirs: ReadonlySet<string>,
  gitignore: GitignoreDirs,
  out: string[],
): void {
  for (const entry of readSortedDir(dir)) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    const resolvedFull = resolve(full)
    const canonicalFull = canonicalizeNearest(resolvedFull)
    if (entry.isDirectory()) {
      if (skipDirs.has(resolvedFull) || skipDirs.has(canonicalFull) || gitignore.rooted.has(resolvedFull)) continue
      if (!SKIP_SCAN_DIRS.has(entry.name) && !gitignore.anyDepth.has(entry.name) && !entry.name.startsWith('.')) {
        collectMarkdownFiles(full, skipDirs, gitignore, out)
      }
    } else if (entry.isFile() && MD_FILE_PATTERN.test(entry.name)) {
      out.push(full)
    }
  }
}

function lineDestinations(line: string): readonly string[] {
  const refMatch = REF_DEF_DEST_RE.exec(line)
  if (refMatch !== null) {
    const dest = refMatch[1] ?? refMatch[2]
    return dest === undefined ? [] : [dest]
  }
  return scanMarkdownLinkDestinations(line)
}

function computeArchiveExclusionPrefixes(paths: ResolvedContextPaths): readonly string[] {
  const prefixes = new Set<string>(['archive/'])
  if (paths.insideRoot && paths.archiveBaseRef.endsWith(`/${paths.contextRef}`)) {
    const parent = paths.archiveBaseRef.slice(0, -paths.contextRef.length)
    if (parent !== '') prefixes.add(parent)
  }
  return [...prefixes]
}

function matchesTargetTaskDir(
  candidateAbs: string,
  targetAbs: string,
  canonicalTargetAbs: string,
): boolean {
  const resolved = resolve(candidateAbs)
  if (resolved === targetAbs || isInsidePath(targetAbs, resolved)) return true
  const canonical = canonicalizeNearest(resolved)
  return canonical === canonicalTargetAbs || isInsidePath(canonicalTargetAbs, canonical)
}

function findTaskReferencesBatch(
  paths: ResolvedContextPaths,
  taskNames: readonly string[],
): ReadonlyMap<string, readonly ExternalTaskReference[]> {
  const results = new Map<string, ExternalTaskReference[]>()
  if (taskNames.length === 0) return results
  for (const taskName of taskNames) results.set(taskName, [])

  const skipDirs = new Set<string>([
    paths.contextDirAbs,
    paths.canonicalContextDirAbs,
    paths.archiveBaseAbs,
    paths.canonicalArchiveBaseAbs,
    resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR),
    canonicalizeNearest(resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR)),
  ])
  const gitignore = readGitignoreIgnoredDirs(paths.rootDir)
  const files: string[] = []
  collectMarkdownFiles(paths.rootDir, skipDirs, gitignore, files)
  if (files.length === 0) return results

  const archivePrefixes = computeArchiveExclusionPrefixes(paths)
  const excludeAlt = archivePrefixes.map(escapeRegExp).join('|')
  const absPrefixes = new Set<string>([
    toPosix(paths.contextDirAbs),
    toPosix(paths.canonicalContextDirAbs),
  ])
  const targets = taskNames.map((taskName) => {
    const targetAbs = resolve(paths.contextDirAbs, taskName)
    const directPatterns: RegExp[] = []
    if (paths.insideRoot) {
      directPatterns.push(
        new RegExp(`(?<![a-zA-Z0-9_-]|${excludeAlt})${escapeRegExp(`${paths.contextRef}/${taskName}`)}(?![a-zA-Z0-9_-])`),
      )
    }
    for (const prefix of absPrefixes) {
      directPatterns.push(new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegExp(`${prefix}/${taskName}`)}(?![a-zA-Z0-9_-])`))
    }
    return {
      taskName,
      targetAbs,
      canonicalTargetAbs: canonicalizeNearest(targetAbs),
      directPatterns,
      hits: results.get(taskName)!,
    }
  })

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const present = targets.filter(target => text.includes(target.taskName))
    if (present.length === 0) continue
    const fileDir = dirname(file)
    const relFile = displayPath(paths, file)
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      const lineTargets = present.filter(target => line.includes(target.taskName))
      if (lineTargets.length === 0) continue
      let destinations: readonly string[] | undefined
      for (const target of lineTargets) {
        let matched = target.directPatterns.some(pattern => pattern.test(line))
        if (!matched) {
          destinations ??= lineDestinations(line)
          for (const rawDest of destinations) {
            const parsedTarget = parseMarkdownPathTarget(rawDest)
            if (parsedTarget === undefined) continue
            const resolvedDest = isAbsoluteAny(parsedTarget.path)
              ? resolve(parsedTarget.path)
              : resolve(fileDir, parsedTarget.path)
            if (matchesTargetTaskDir(resolvedDest, target.targetAbs, target.canonicalTargetAbs)) {
              matched = true
              break
            }
          }
        }
        if (matched) target.hits.push({ file: relFile, line: i + 1 })
      }
    }
  }
  return results
}

/**
 * Find incoming Markdown references to `<contextDir>/<taskName>` across `rootDir`,
 * detecting both direct path occurrences and relative/`file://` Markdown links.
 */
export function findTaskReferences(
  options: FindReferencesOptions,
): readonly ExternalTaskReference[] {
  const paths = resolveContextPaths(options)
  return findTaskReferencesBatch(paths, [options.taskName]).get(options.taskName) ?? []
}

function collectExtraFiles(
  taskDir: string,
  currentDir: string,
  ignoreScratch: boolean,
  out: string[],
): void {
  for (const entry of readSortedDir(currentDir)) {
    if (entry.name === '.DS_Store') continue
    if (ignoreScratch && currentDir === taskDir && entry.name === SCRATCH_DIR_NAME) continue
    const full = join(currentDir, entry.name)
    const rel = toPosix(relative(taskDir, full))
    if (entry.isDirectory()) {
      if (!entry.isSymbolicLink()) collectExtraFiles(taskDir, full, ignoreScratch, out)
    } else if (rel !== TEMPLATE_FILE_NAME && rel !== PLACEHOLDER_MARKER) {
      out.push(rel)
    }
  }
}

/** Classify whether a `.deadbeef` directory still looks like an unestablished placeholder. */
export function assessPlaceholderTask(
  contextDirAbs: string,
  absTaskDir: string,
  externalReferences: readonly ExternalTaskReference[] = [],
  options: { readonly ignoreScratch?: boolean } = {},
): PlaceholderAssessment {
  const extraFiles: string[] = []
  collectExtraFiles(absTaskDir, absTaskDir, options.ignoreScratch === true, extraFiles)

  const templatePath = resolve(contextDirAbs, TEMPLATE_DIR_NAME, TEMPLATE_FILE_NAME)
  const templateText = existsSync(templatePath) && statSync(templatePath).isFile()
    ? readFileSync(templatePath, 'utf8')
    : ''
  const readmePath = join(absTaskDir, TEMPLATE_FILE_NAME)
  const readmeText = existsSync(readmePath) && statSync(readmePath).isFile()
    ? readFileSync(readmePath, 'utf8')
    : ''

  return evaluatePlaceholderContent({
    readmeText,
    templateText,
    extraFiles,
    externalReferences,
  })
}

/** Atomically archive an active record directory into `<archiveBase>/<year|deadbeef>/<name>`. */
export function archiveTaskRecord(options: ArchiveTaskOptions): ArchiveTaskResult {
  const paths = resolveContextPaths(options)
  const { name, year, absDir } = resolveTaskDirInput(paths, options.task)
  const sourceRel = displayPath(paths, absDir)

  if (!existsSync(absDir) || !lstatSync(absDir).isDirectory()) {
    const already = findExistingArchive(paths, year, name)
    throw new ContextContinuationError('not-found', `Task directory does not exist: ${sourceRel}${already ? ` (already archived at ${already})` : ''}`)
  }
  if (!existsSync(join(absDir, TEMPLATE_FILE_NAME))) {
    throw new ContextContinuationError('invalid-input', `Task directory is missing ${TEMPLATE_FILE_NAME}: ${sourceRel}`)
  }

  const scratchDir = join(absDir, SCRATCH_DIR_NAME)
  let scratchEntries: string[] = []
  if (existsSync(scratchDir)) {
    if (!lstatSync(scratchDir).isDirectory()) {
      throw new ContextContinuationError('invalid-input', `Expected ${SCRATCH_DIR_NAME} to be a directory: ${displayPath(paths, scratchDir)}`)
    }
    scratchEntries = readdirSync(scratchDir).sort()
    if (scratchEntries.length > 0 && !options.dropScratch) {
      throw new ContextContinuationError(
        'scratch-not-empty',
        `Non-empty ${SCRATCH_DIR_NAME}/ in ${sourceRel} (${scratchEntries.length} entries: ${previewList(scratchEntries)}). Re-run with dropScratch / --drop-scratch.`,
      )
    }
  }

  const externalReferences = findTaskReferences({
    rootDir: paths.rootDir,
    contextDir: paths.contextDir,
    archiveRootDir: options.archiveRootDir,
    taskName: name,
  })
  const hasPlaceholder = existsSync(join(absDir, PLACEHOLDER_MARKER))
  const bucket: ArchiveBucket = hasPlaceholder ? 'deadbeef' : 'formal'
  const force = Boolean(options.forcePlaceholder || options.longerThanUsualDeadbeef)
  let forcedPlaceholder = false

  if (hasPlaceholder) {
    const assessment = assessPlaceholderTask(
      paths.contextDirAbs,
      absDir,
      externalReferences,
      { ignoreScratch: Boolean(options.dropScratch) },
    )
    if (!assessment.looksLikePlaceholder) {
      if (!force) {
        const details = assessment.reasons.map(reason => `  - ${reason}`).join('\n')
        throw new ContextContinuationError(
          'placeholder-established',
          [
            `Refusing to route ${sourceRel} to ${paths.archiveBaseRef}/${DEADBEEF_ARCHIVE_DIR}/ because it looks established:`,
            details,
            `Promote ${sourceRel} with establish first to archive as a formal record, or pass forcePlaceholder: true (--force-placeholder / --longer-than-usual-deadbeef) to force routing into ${DEADBEEF_ARCHIVE_DIR}/.`,
          ].join('\n'),
        )
      }
      forcedPlaceholder = true
    }
  }

  const destBucket = bucket === 'deadbeef' ? DEADBEEF_ARCHIVE_DIR : year
  const absDest = resolve(paths.archiveBaseAbs, destBucket, name)
  if (existsSync(absDest)) {
    throw new ContextContinuationError('already-exists', `Archive destination already exists: ${displayPath(paths, absDest)}`)
  }

  if (!options.dryRun) {
    if (existsSync(scratchDir)) rmSync(scratchDir, { recursive: true, force: true })
    mkdirSync(dirname(absDest), { recursive: true })
    moveDirectoryAtomic(absDir, absDest)
  }

  return {
    name,
    source: sourceRel,
    destination: displayPath(paths, absDest),
    bucket,
    forcedPlaceholder,
    droppedScratchEntries: scratchEntries,
    externalReferences,
    dryRun: Boolean(options.dryRun),
  }
}

/** Audit active and archived record directories for duplicates, leftover scratch files, and placeholders. */
export function auditTaskRecords(options: {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
} = {}): AuditReport {
  const paths = resolveContextPaths(options)
  const archivedByName = new Map(listArchivedEntries(paths).map(entry => [entry.name, entry.archiveDir]))

  const duplicates: { name: string; taskDir: string; archiveDir: string }[] = []
  const nonEmptyScratch: { name: string; scratchDir: string; entries: string[] }[] = []
  const placeholderDirs: { name: string; taskAbs: string; taskRel: string }[] = []

  for (const entry of readSortedDir(paths.contextDirAbs)) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || RESERVED_RECORD_DIRS.has(entry.name) || entry.name.startsWith('.')) {
      continue
    }
    const taskAbs = join(paths.contextDirAbs, entry.name)
    const taskRel = displayPath(paths, taskAbs)
    const archiveRel = archivedByName.get(entry.name)
    if (archiveRel !== undefined) {
      duplicates.push({ name: entry.name, taskDir: taskRel, archiveDir: archiveRel })
    }
    const scratchAbs = join(taskAbs, SCRATCH_DIR_NAME)
    if (existsSync(scratchAbs) && statSync(scratchAbs).isDirectory()) {
      const entries = readdirSync(scratchAbs).sort()
      if (entries.length > 0) {
        nonEmptyScratch.push({ name: entry.name, scratchDir: displayPath(paths, scratchAbs), entries })
      }
    }
    if (existsSync(join(taskAbs, PLACEHOLDER_MARKER))) {
      placeholderDirs.push({ name: entry.name, taskAbs, taskRel })
    }
  }

  const refsByTask = findTaskReferencesBatch(
    paths,
    placeholderDirs.map(item => item.name),
  )
  const placeholders: PlaceholderEntry[] = placeholderDirs.map(item => ({
    name: item.name,
    taskDir: item.taskRel,
    assessment: assessPlaceholderTask(paths.contextDirAbs, item.taskAbs, refsByTask.get(item.name) ?? []),
  }))

  return { duplicates, nonEmptyScratch, placeholders }
}

function locateActiveTaskDir(
  paths: ResolvedContextPaths,
  taskQuery: string,
): { readonly name: string; readonly absDir: string } {
  const trimmed = taskQuery.trim()
  let resolved: { readonly name: string; readonly absDir: string }
  try {
    resolved = resolveTaskDirInput(paths, trimmed)
  } catch (error) {
    if (isContextContinuationError(error) && error.code === 'invalid-input' && /Ambiguous task slug/.test(error.message)) {
      throw error
    }
    throw new ContextContinuationError('not-found', `Active task record not found under ${paths.contextRef}/: ${trimmed}`)
  }
  if (!existsSync(resolved.absDir) || !lstatSync(resolved.absDir).isDirectory()) {
    throw new ContextContinuationError('not-found', `Active task record not found under ${paths.contextRef}/: ${trimmed}`)
  }
  return { name: resolved.name, absDir: resolved.absDir }
}

function normalizeNodeTargetForMatch(paths: ResolvedContextPaths, rawInput: string): string {
  const trimmed = rawInput.trim()
  if (trimmed === '') throw new ContextContinuationError('invalid-input', 'Context path cannot be empty.')
  const explicitDir = trimmed.endsWith('/') || trimmed.endsWith('\\')
  const candidate = isAbsoluteAny(trimmed) ? resolve(trimmed) : resolve(paths.rootDir, trimmed)
  const canonicalCandidate = canonicalizeNearest(candidate)
  if (!isInsidePath(paths.canonicalContextDirAbs, canonicalCandidate)) {
    throw new ContextContinuationError('outside-context', `Path is outside context directory (${paths.contextRef}/): ${rawInput}`)
  }
  const stat = existsSync(canonicalCandidate) ? statSync(canonicalCandidate) : undefined
  if (explicitDir && stat !== undefined && !stat.isDirectory()) {
    throw new ContextContinuationError('not-a-directory', `Path is not a directory: ${rawInput}`)
  }
  const isDirectory = explicitDir || (stat?.isDirectory() ?? false)
  const rel = toPosix(relative(paths.canonicalContextDirAbs, canonicalCandidate))
  return `${toPosix(paths.contextDirAbs)}/${rel}${isDirectory ? '/' : ''}`
}

/**
 * Extract Markdown context links and optionally verify them on disk, upgrading
 * bare directory links without trailing `/` to directory targets and dropping
 * symlinks escaping `contextDir` or trailing-slash links pointing at files.
 */
export function extractNodeContextTargets(options: {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly markdown: string
  readonly scope?: ExtractLinksScope
  readonly verifyOnDisk?: boolean
}): readonly MatchedContextTarget[] {
  const paths = resolveContextPaths(options)
  const candidates = extractContextTargets({
    markdown: options.markdown,
    contextDir: paths.contextDir,
    cwd: paths.rootDir,
    scope: options.scope,
  })
  if (options.verifyOnDisk === false || candidates.length === 0) {
    return candidates
  }
  const verifiedPaths: string[] = []
  for (const target of candidates) {
    const candidate = isAbsoluteAny(target.path) ? resolve(target.path) : resolve(paths.rootDir, target.path)
    const canonicalCandidate = canonicalizeNearest(candidate)
    if (!isInsidePath(paths.canonicalContextDirAbs, canonicalCandidate)) continue
    const stat = existsSync(canonicalCandidate) ? statSync(canonicalCandidate) : undefined
    if (target.kind === 'directory' && stat !== undefined && !stat.isDirectory()) continue
    const isDirectory = target.kind === 'directory' || (stat?.isDirectory() ?? false)
    const rel = toPosix(relative(paths.canonicalContextDirAbs, canonicalCandidate))
    verifiedPaths.push(`${toPosix(paths.contextDirAbs)}/${rel}${isDirectory ? '/' : ''}`)
  }
  return matchContextTargets({
    targetPaths: verifiedPaths,
    contextDir: paths.contextDir,
    cwd: paths.rootDir,
  })
}

/** Resolve path-only context targets from Markdown links, an active record directory, or explicit paths. */
export function resolveHandoffTarget(options: HandoffTargetOptions): HandoffPayload {
  const paths = resolveContextPaths(options)
  const sources = [
    options.markdown !== undefined ? 'markdown' : undefined,
    options.task !== undefined ? 'task' : undefined,
    options.paths !== undefined ? 'paths' : undefined,
  ].filter(Boolean)
  if (sources.length !== 1) {
    throw new ContextContinuationError('invalid-input', 'Specify exactly one of markdown, task, or paths.')
  }

  let targetPaths: readonly string[]
  if (options.markdown !== undefined) {
    return composeHandoffPayload({
      targets: extractNodeContextTargets({
        rootDir: paths.rootDir,
        contextDir: paths.contextDir,
        markdown: options.markdown,
        scope: options.scope,
        verifyOnDisk: true,
      }),
      contextDir: paths.contextDir,
      opening: options.opening,
      locale: options.locale,
    })
  }
  if (options.task !== undefined) {
    const active = locateActiveTaskDir(paths, options.task)
    targetPaths = [normalizeNodeTargetForMatch(paths, `${toPosix(active.absDir)}/`)]
  } else {
    targetPaths = (options.paths ?? []).map(raw => normalizeNodeTargetForMatch(paths, raw))
  }

  return composeHandoffPayload({
    targets: matchContextTargets({
      targetPaths,
      contextDir: paths.contextDir,
      cwd: paths.rootDir,
    }),
    contextDir: paths.contextDir,
    opening: options.opening,
    locale: options.locale,
  })
}
