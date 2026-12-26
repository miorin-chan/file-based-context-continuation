/**
 * Node.js filesystem lifecycle primitives for dated record directories under
 * any configured context directory (`tasks/` by default), plus disk-verified
 * path extraction and handoff resolution.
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
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import {
  DEFAULT_CONTEXT_DIR,
  validateContextDir,
  type TemplateConfig,
} from '../core/config.js'
import { ContextContinuationError, isContextContinuationError } from '../core/errors.js'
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
  previewList,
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

/** Result returned by record creation. */
export interface CreateTaskResult {
  readonly name: string
  readonly taskDir: string
  readonly readmePath: string
  readonly placeholderPath?: string
  readonly dryRun: boolean
}

/** Result returned by promoting a `.deadbeef` placeholder record. */
export interface EstablishTaskResult {
  readonly name: string
  readonly taskDir: string
  readonly readmePath?: string
  readonly placeholderPath: string
  readonly hadPlaceholder: boolean
  readonly updatedStatus: boolean
  readonly dryRun: boolean
}

/** Supported scopes for record listing. */
export const LIST_RECORDS_SCOPES = ['active', 'archived', 'all'] as const

/** One record-listing scope identifier. */
export type ListRecordsScope = (typeof LIST_RECORDS_SCOPES)[number]

/** Record summary returned by record listing (active or formal archive). */
export interface TaskRecordSummary {
  readonly name: string
  readonly title: string
  readonly status?: string
  readonly state: 'active' | 'archived'
  readonly taskDir: string
  readonly readmePath?: string
  readonly files: readonly string[]
  readonly hasPlaceholder: boolean
  readonly scratchEntries: number
}

/** Result returned by archiving a record directory. */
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

/** One placeholder warning returned by audit. */
export interface PlaceholderEntry {
  readonly name: string
  readonly taskDir: string
  readonly assessment: PlaceholderAssessment
}

/** Non-destructive report returned by audit. */
export interface AuditReport {
  readonly duplicates: readonly { readonly name: string; readonly taskDir: string; readonly archiveDir: string }[]
  readonly nonEmptyScratch: readonly { readonly name: string; readonly scratchDir: string; readonly entries: readonly string[] }[]
  readonly placeholders: readonly PlaceholderEntry[]
}

/** Exactly one handoff input source. */
export type HandoffSource =
  | { readonly kind: 'markdown'; readonly markdown: string; readonly scope?: ExtractLinksScope }
  | { readonly kind: 'task'; readonly task: string }
  | { readonly kind: 'paths'; readonly paths: readonly string[] }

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

  return {
    rootDir,
    canonicalRootDir,
    contextDir: normalized,
    contextDirAbs,
    canonicalContextDirAbs,
    insideRoot,
    contextRef,
    archiveBaseAbs,
    canonicalArchiveBaseAbs: canonicalizeNearest(archiveBaseAbs),
    archiveBaseRef: displayPath({ rootDir, canonicalRootDir }, archiveBaseAbs),
  }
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

function readSortedDir(dir: string) {
  return existsSync(dir) && statSync(dir).isDirectory()
    ? readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    : []
}

function moveDirectoryAtomic(sourceAbs: string, destAbs: string): void {
  try {
    renameSync(sourceAbs, destAbs)
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EXDEV')) throw error
    cpSync(sourceAbs, destAbs, { recursive: true, verbatimSymlinks: true })
    rmSync(sourceAbs, { recursive: true, force: true })
  }
}

/** Create a dated record directory under `paths.contextDirAbs`. */
export function createRecord(
  paths: ResolvedContextPaths,
  params: {
    readonly slug: string
    readonly title?: string
    readonly date?: string
    readonly placeholder: boolean
    readonly requireTemplate?: boolean
    readonly templatePath?: string
    readonly dryRun?: boolean
  },
): CreateTaskResult {
  const slug = validateRecordSlug(params.slug.trim())
  const { date, year } = validateRecordDate(params.date ?? formatLocalDate())
  const name = `${date}-${slug}`

  const explicitTemplate = params.templatePath !== undefined
    ? (isAbsoluteAny(params.templatePath) ? resolve(params.templatePath) : resolve(paths.rootDir, params.templatePath))
    : undefined
  const templateAbs = explicitTemplate ?? resolve(paths.contextDirAbs, TEMPLATE_DIR_NAME, TEMPLATE_FILE_NAME)
  const hasTemplate = existsSync(templateAbs) && statSync(templateAbs).isFile()
  if ((params.requireTemplate || explicitTemplate !== undefined) && !hasTemplate) {
    throw new ContextContinuationError('missing-template', `Task template is missing: ${displayPath(paths, templateAbs)}`)
  }

  const absTaskDir = resolve(paths.contextDirAbs, name)
  if (existsSync(absTaskDir)) {
    throw new ContextContinuationError('already-exists', `Task directory already exists: ${displayPath(paths, absTaskDir)}. Reuse it or choose another slug.`)
  }
  const activeSameSlug = readSortedDir(paths.contextDirAbs)
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
    .map(entry => parseRecordName(entry.name))
    .filter((item): item is NonNullable<typeof item> => item !== undefined && item.slug === slug)
  if (activeSameSlug.length > 0) {
    const existing = activeSameSlug
      .map(item => displayPath(paths, resolve(paths.contextDirAbs, item.name)))
      .join(', ')
    throw new ContextContinuationError(
      'already-exists',
      `Active task with slug "${slug}" already exists at ${existing}. Reuse or archive it first, or choose another slug.`,
    )
  }
  for (const absArchiveDir of [
    resolve(paths.archiveBaseAbs, year, name),
    resolve(paths.archiveBaseAbs, DEADBEEF_ARCHIVE_DIR, name),
  ]) {
    if (existsSync(absArchiveDir)) {
      throw new ContextContinuationError('already-exists', `Archived task already exists at ${displayPath(paths, absArchiveDir)}. Choose another slug or date.`)
    }
  }

  const title = params.title?.trim() || slug
  const rendered = hasTemplate
    ? renderRecordTemplate({
      template: readFileSync(templateAbs, 'utf8'),
      title,
      date,
      slug,
      name,
      contextDir: paths.contextRef,
      placeholder: params.placeholder,
    })
    : renderDefaultRecordTemplate({ title, date, placeholder: params.placeholder })

  const absReadme = join(absTaskDir, TEMPLATE_FILE_NAME)
  const absMarker = join(absTaskDir, PLACEHOLDER_MARKER)
  if (!params.dryRun) {
    mkdirSync(absTaskDir, { recursive: true })
    writeFileSync(absReadme, rendered, 'utf8')
    if (params.placeholder) writeFileSync(absMarker, '', 'utf8')
  }

  return {
    name,
    taskDir: displayPath(paths, absTaskDir),
    readmePath: displayPath(paths, absReadme),
    ...(params.placeholder ? { placeholderPath: displayPath(paths, absMarker) } : {}),
    dryRun: Boolean(params.dryRun),
  }
}

function collectDurableFiles(taskDir: string, currentDir: string, out: string[]): void {
  for (const entry of readSortedDir(currentDir)) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    if (currentDir === taskDir && entry.name === SCRATCH_DIR_NAME) continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) collectDurableFiles(taskDir, full, out)
    else if (entry.isFile()) out.push(toPosix(relative(taskDir, full)))
  }
}

function summarizeTaskDir(
  paths: ResolvedContextPaths,
  taskAbs: string,
  name: string,
  state: 'active' | 'archived',
): TaskRecordSummary {
  const files: string[] = []
  collectDurableFiles(taskAbs, taskAbs, files)
  files.sort((a, b) => (a === TEMPLATE_FILE_NAME ? -1 : b === TEMPLATE_FILE_NAME ? 1 : a.localeCompare(b)))
  const readmeAbs = join(taskAbs, TEMPLATE_FILE_NAME)
  const hasReadme = existsSync(readmeAbs) && statSync(readmeAbs).isFile()
  const meta = hasReadme ? extractRecordReadmeMeta(readFileSync(readmeAbs, 'utf8'), name) : { title: name }
  const scratchAbs = join(taskAbs, SCRATCH_DIR_NAME)
  const scratchEntries = existsSync(scratchAbs) && statSync(scratchAbs).isDirectory() ? readdirSync(scratchAbs).length : 0
  return {
    name,
    title: meta.title,
    ...(meta.status === undefined ? {} : { status: meta.status }),
    state,
    taskDir: displayPath(paths, taskAbs),
    ...(hasReadme ? { readmePath: displayPath(paths, readmeAbs) } : {}),
    files,
    hasPlaceholder: existsSync(join(taskAbs, PLACEHOLDER_MARKER)),
    scratchEntries,
  }
}

function listFormalArchivedDirs(
  paths: ResolvedContextPaths,
): readonly { readonly name: string; readonly year: string; readonly slug: string; readonly absDir: string }[] {
  const entries: { name: string; year: string; slug: string; absDir: string }[] = []
  for (const bucketEntry of readSortedDir(paths.archiveBaseAbs)) {
    if (!bucketEntry.isDirectory() || bucketEntry.isSymbolicLink() || !YEAR_PATTERN.test(bucketEntry.name)) continue
    const bucketAbs = join(paths.archiveBaseAbs, bucketEntry.name)
    for (const taskEntry of readSortedDir(bucketAbs)) {
      if (!taskEntry.isDirectory() || taskEntry.isSymbolicLink()) continue
      const parsed = parseRecordName(taskEntry.name)
      if (parsed === undefined || parsed.year !== bucketEntry.name) continue
      const absDir = join(bucketAbs, taskEntry.name)
      if (!isInsidePath(paths.canonicalArchiveBaseAbs, canonicalizeNearest(absDir))) continue
      entries.push({ name: parsed.name, year: parsed.year, slug: parsed.slug, absDir })
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name))
}

/** List active and/or formal archived dated records (always excluding `deadbeef/` discards). */
export function listRecords(
  paths: ResolvedContextPaths,
  options?: { readonly scope?: ListRecordsScope },
): readonly TaskRecordSummary[] {
  const scope: ListRecordsScope = options?.scope ?? 'active'
  const records: TaskRecordSummary[] = []
  if (scope === 'active' || scope === 'all') {
    for (const entry of readSortedDir(paths.contextDirAbs)) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || parseRecordName(entry.name) === undefined) continue
      records.push(summarizeTaskDir(paths, join(paths.contextDirAbs, entry.name), entry.name, 'active'))
    }
  }
  if (scope === 'archived' || scope === 'all') {
    for (const item of listFormalArchivedDirs(paths)) {
      records.push(summarizeTaskDir(paths, item.absDir, item.name, 'archived'))
    }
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
      const archivedMatches = listArchivedEntries(paths)
        .filter(entry => parseRecordName(entry.name)?.slug === trimmed)
        .map(entry => entry.archiveDir)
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
  const canonicalRel = relative(paths.canonicalContextDirAbs, canonicalizeNearest(candidate))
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
export function establishRecord(
  paths: ResolvedContextPaths,
  params: { readonly task: string; readonly dryRun?: boolean },
): EstablishTaskResult {
  const { name, absDir } = resolveTaskDirInput(paths, params.task)
  const sourceRel = displayPath(paths, absDir)
  if (!existsSync(absDir) || !lstatSync(absDir).isDirectory()) {
    throw new ContextContinuationError('not-found', `Task directory does not exist: ${sourceRel}`)
  }
  const markerAbs = join(absDir, PLACEHOLDER_MARKER)
  const hadPlaceholder = existsSync(markerAbs)
  const readmeAbs = join(absDir, TEMPLATE_FILE_NAME)
  const hasReadme = existsSync(readmeAbs) && statSync(readmeAbs).isFile()
  const promoted = hasReadme
    ? promoteRecordReadmeStatus(readFileSync(readmeAbs, 'utf8'))
    : { text: '', updated: false }

  if (!params.dryRun) {
    if (hadPlaceholder) rmSync(markerAbs, { force: true })
    if (promoted.updated) writeFileSync(readmeAbs, promoted.text, 'utf8')
  }

  return {
    name,
    taskDir: sourceRel,
    ...(hasReadme ? { readmePath: displayPath(paths, readmeAbs) } : {}),
    placeholderPath: displayPath(paths, markerAbs),
    hadPlaceholder,
    updatedStatus: promoted.updated,
    dryRun: Boolean(params.dryRun),
  }
}

interface ScopedGitignoreRules {
  readonly rootedDirs: ReadonlySet<string>
  readonly rootedFiles: ReadonlySet<string>
  readonly anyDepthDirs: ReadonlySet<string>
  readonly anyDepthFiles: ReadonlySet<string>
}

const EMPTY_GITIGNORE_RULES: ScopedGitignoreRules = {
  rootedDirs: new Set(),
  rootedFiles: new Set(),
  anyDepthDirs: new Set(),
  anyDepthFiles: new Set(),
}

const ASYNC_READ_BATCH_SIZE = 16

function parseGitignoreRules(dirAbs: string, content: string): ScopedGitignoreRules {
  const rootedDirs = new Set<string>()
  const rootedFiles = new Set<string>()
  const anyDepthDirs = new Set<string>()
  const anyDepthFiles = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
    if (/[*?[]/.test(trimmed)) continue
    if (trimmed.endsWith('/')) {
      const body = trimmed.replace(/^\/+|\/+$/g, '')
      if (body === '') continue
      if (trimmed.startsWith('/') || body.includes('/')) rootedDirs.add(resolve(dirAbs, body))
      else anyDepthDirs.add(body)
      continue
    }
    const body = trimmed.replace(/^\/+/, '')
    if (body === '') continue
    if (trimmed.startsWith('/') || body.includes('/')) {
      const target = resolve(dirAbs, body)
      rootedDirs.add(target)
      rootedFiles.add(target)
    } else if (MD_FILE_PATTERN.test(body)) {
      anyDepthFiles.add(body)
    } else {
      anyDepthDirs.add(body)
      anyDepthFiles.add(body)
    }
  }
  return { rootedDirs, rootedFiles, anyDepthDirs, anyDepthFiles }
}

function mergeGitignoreRules(
  parent: ScopedGitignoreRules,
  local: ScopedGitignoreRules,
  resetInheritedAnyDepth: boolean,
): ScopedGitignoreRules {
  return {
    rootedDirs: new Set([...parent.rootedDirs, ...local.rootedDirs]),
    rootedFiles: new Set([...parent.rootedFiles, ...local.rootedFiles]),
    anyDepthDirs: resetInheritedAnyDepth
      ? new Set(local.anyDepthDirs)
      : new Set([...parent.anyDepthDirs, ...local.anyDepthDirs]),
    anyDepthFiles: resetInheritedAnyDepth
      ? new Set(local.anyDepthFiles)
      : new Set([...parent.anyDepthFiles, ...local.anyDepthFiles]),
  }
}

function readScopedGitignore(dirAbs: string, parent: ScopedGitignoreRules, isNestedRepo: boolean): ScopedGitignoreRules {
  const gitignorePath = join(dirAbs, '.gitignore')
  const local = existsSync(gitignorePath) && statSync(gitignorePath).isFile()
    ? parseGitignoreRules(dirAbs, readFileSync(gitignorePath, 'utf8'))
    : EMPTY_GITIGNORE_RULES
  return mergeGitignoreRules(parent, local, isNestedRepo)
}

async function readScopedGitignoreAsync(
  dirAbs: string,
  parent: ScopedGitignoreRules,
  isNestedRepo: boolean,
): Promise<ScopedGitignoreRules> {
  const gitignorePath = join(dirAbs, '.gitignore')
  let local: ScopedGitignoreRules = EMPTY_GITIGNORE_RULES
  try {
    const info = await stat(gitignorePath)
    if (info.isFile()) local = parseGitignoreRules(dirAbs, await readFile(gitignorePath, 'utf8'))
  } catch {
    local = EMPTY_GITIGNORE_RULES
  }
  return mergeGitignoreRules(parent, local, isNestedRepo)
}

async function hasGitMarkerAsync(dirAbs: string): Promise<boolean> {
  try {
    await lstat(join(dirAbs, '.git'))
    return true
  } catch {
    return false
  }
}

function shouldSkipScanDir(
  name: string,
  resolvedFull: string,
  skipDirs: ReadonlySet<string>,
  rules: ScopedGitignoreRules,
): boolean {
  if (skipDirs.has(resolvedFull) || skipDirs.has(canonicalizeNearest(resolvedFull))) return true
  if (rules.rootedDirs.has(resolvedFull)) return true
  return SKIP_SCAN_DIRS.has(name) || rules.anyDepthDirs.has(name) || name.startsWith('.')
}

function shouldSkipScanFile(name: string, resolvedFull: string, rules: ScopedGitignoreRules): boolean {
  return rules.rootedFiles.has(resolvedFull) || rules.anyDepthFiles.has(name)
}

function collectMarkdownFiles(
  rootDir: string,
  dir: string,
  skipDirs: ReadonlySet<string>,
  parentRules: ScopedGitignoreRules,
  out: string[],
): void {
  const isNestedRepo = dir !== rootDir && existsSync(join(dir, '.git'))
  const rules = readScopedGitignore(dir, parentRules, isNestedRepo)
  for (const entry of readSortedDir(dir)) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    const resolvedFull = resolve(full)
    if (entry.isDirectory()) {
      if (!shouldSkipScanDir(entry.name, resolvedFull, skipDirs, rules)) {
        collectMarkdownFiles(rootDir, full, skipDirs, rules, out)
      }
    } else if (entry.isFile() && MD_FILE_PATTERN.test(entry.name) && !shouldSkipScanFile(entry.name, resolvedFull, rules)) {
      out.push(full)
    }
  }
}

async function collectMarkdownFilesAsync(
  rootDir: string,
  dir: string,
  skipDirs: ReadonlySet<string>,
  parentRules: ScopedGitignoreRules,
  out: string[],
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  let entries
  try {
    entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return
    }
    throw error
  }
  const isNestedRepo = dir !== rootDir && await hasGitMarkerAsync(dir)
  const rules = await readScopedGitignoreAsync(dir, parentRules, isNestedRepo)
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    const resolvedFull = resolve(full)
    if (entry.isDirectory()) {
      if (!shouldSkipScanDir(entry.name, resolvedFull, skipDirs, rules)) {
        await collectMarkdownFilesAsync(rootDir, full, skipDirs, rules, out, signal)
      }
    } else if (entry.isFile() && MD_FILE_PATTERN.test(entry.name) && !shouldSkipScanFile(entry.name, resolvedFull, rules)) {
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

function matchesTargetTaskDir(candidateAbs: string, targetAbs: string, canonicalTargetAbs: string): boolean {
  const resolved = resolve(candidateAbs)
  if (resolved === targetAbs || isInsidePath(targetAbs, resolved)) return true
  const canonical = canonicalizeNearest(resolved)
  return canonical === canonicalTargetAbs || isInsidePath(canonicalTargetAbs, canonical)
}

interface ReferenceScanTarget {
  readonly taskName: string
  readonly targetAbs: string
  readonly canonicalTargetAbs: string
  readonly directPatterns: readonly RegExp[]
  readonly hits: ExternalTaskReference[]
}

function prepareReferenceScan(paths: ResolvedContextPaths, taskNames: readonly string[]): {
  readonly results: Map<string, ExternalTaskReference[]>
  readonly skipDirs: ReadonlySet<string>
  readonly targets: readonly ReferenceScanTarget[]
} {
  const results = new Map<string, ExternalTaskReference[]>()
  for (const taskName of taskNames) results.set(taskName, [])
  const skipDirs = new Set<string>([
    paths.contextDirAbs,
    paths.canonicalContextDirAbs,
    paths.archiveBaseAbs,
    paths.canonicalArchiveBaseAbs,
    resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR),
    canonicalizeNearest(resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR)),
  ])
  const excludeAlt = computeArchiveExclusionPrefixes(paths).map(escapeRegExp).join('|')
  const absPrefixes = new Set<string>([toPosix(paths.contextDirAbs), toPosix(paths.canonicalContextDirAbs)])
  const targets: ReferenceScanTarget[] = taskNames.map((taskName) => {
    const targetAbs = resolve(paths.contextDirAbs, taskName)
    const directPatterns: RegExp[] = []
    if (paths.insideRoot) {
      directPatterns.push(new RegExp(`(?<![a-zA-Z0-9_-]|${excludeAlt})${escapeRegExp(`${paths.contextRef}/${taskName}`)}(?![a-zA-Z0-9_-])`))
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
  return { results, skipDirs, targets }
}

function scanMarkdownFileText(
  paths: ResolvedContextPaths,
  file: string,
  text: string,
  targets: readonly ReferenceScanTarget[],
): void {
  const present = targets.filter(target => text.includes(target.taskName))
  if (present.length === 0) return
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

function findTaskReferencesBatch(
  paths: ResolvedContextPaths,
  taskNames: readonly string[],
): ReadonlyMap<string, readonly ExternalTaskReference[]> {
  if (taskNames.length === 0) return new Map()
  const { results, skipDirs, targets } = prepareReferenceScan(paths, taskNames)
  const files: string[] = []
  collectMarkdownFiles(paths.rootDir, paths.rootDir, skipDirs, EMPTY_GITIGNORE_RULES, files)
  for (const file of files) {
    scanMarkdownFileText(paths, file, readFileSync(file, 'utf8'), targets)
  }
  return results
}

async function findTaskReferencesBatchAsync(
  paths: ResolvedContextPaths,
  taskNames: readonly string[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, readonly ExternalTaskReference[]>> {
  signal?.throwIfAborted()
  if (taskNames.length === 0) return new Map()
  const { results, skipDirs, targets } = prepareReferenceScan(paths, taskNames)
  const files: string[] = []
  await collectMarkdownFilesAsync(paths.rootDir, paths.rootDir, skipDirs, EMPTY_GITIGNORE_RULES, files, signal)
  for (let i = 0; i < files.length; i += ASYNC_READ_BATCH_SIZE) {
    signal?.throwIfAborted()
    const batch = files.slice(i, i + ASYNC_READ_BATCH_SIZE)
    const texts = await Promise.all(batch.map(file => readFile(file, 'utf8')))
    for (let j = 0; j < batch.length; j += 1) {
      scanMarkdownFileText(paths, batch[j]!, texts[j]!, targets)
    }
  }
  return results
}

function collectExtraFiles(taskDir: string, currentDir: string, ignoreScratch: boolean, out: string[]): void {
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

function assessPlaceholderTask(
  contextDirAbs: string,
  absTaskDir: string,
  externalReferences: readonly ExternalTaskReference[],
  ignoreScratch = false,
): PlaceholderAssessment {
  const extraFiles: string[] = []
  collectExtraFiles(absTaskDir, absTaskDir, ignoreScratch, extraFiles)
  const templatePath = resolve(contextDirAbs, TEMPLATE_DIR_NAME, TEMPLATE_FILE_NAME)
  const readmePath = join(absTaskDir, TEMPLATE_FILE_NAME)
  return evaluatePlaceholderContent({
    readmeText: existsSync(readmePath) && statSync(readmePath).isFile() ? readFileSync(readmePath, 'utf8') : '',
    templateText: existsSync(templatePath) && statSync(templatePath).isFile() ? readFileSync(templatePath, 'utf8') : '',
    extraFiles,
    externalReferences,
  })
}

interface ArchivePreparation {
  readonly name: string
  readonly year: string
  readonly absDir: string
  readonly sourceRel: string
  readonly scratchDir: string
  readonly scratchEntries: readonly string[]
}

interface ArchiveParams {
  readonly task: string
  readonly dropScratch?: boolean
  readonly forcePlaceholder?: boolean
  readonly dryRun?: boolean
}

function prepareArchive(paths: ResolvedContextPaths, params: ArchiveParams): ArchivePreparation {
  const { name, year, absDir } = resolveTaskDirInput(paths, params.task)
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
    if (scratchEntries.length > 0 && !params.dropScratch) {
      throw new ContextContinuationError(
        'scratch-not-empty',
        `Non-empty ${SCRATCH_DIR_NAME}/ in ${sourceRel} (${scratchEntries.length} entries: ${previewList(scratchEntries)}). Re-run with dropScratch / --drop-scratch.`,
      )
    }
  }

  return { name, year, absDir, sourceRel, scratchDir, scratchEntries }
}

function finalizeArchive(
  paths: ResolvedContextPaths,
  prep: ArchivePreparation,
  externalReferences: readonly ExternalTaskReference[],
  params: ArchiveParams,
): ArchiveTaskResult {
  const hasPlaceholder = existsSync(join(prep.absDir, PLACEHOLDER_MARKER))
  const bucket: ArchiveBucket = hasPlaceholder ? 'deadbeef' : 'formal'
  let forcedPlaceholder = false

  if (hasPlaceholder) {
    const assessment = assessPlaceholderTask(paths.contextDirAbs, prep.absDir, externalReferences, Boolean(params.dropScratch))
    if (!assessment.looksLikePlaceholder) {
      if (!params.forcePlaceholder) {
        const details = assessment.reasons.map(reason => `  - ${reason}`).join('\n')
        throw new ContextContinuationError(
          'placeholder-established',
          [
            `Refusing to route ${prep.sourceRel} to ${paths.archiveBaseRef}/${DEADBEEF_ARCHIVE_DIR}/ because it looks established:`,
            details,
            `Promote ${prep.sourceRel} with establish first to archive as a formal record, or pass forcePlaceholder: true (--force-placeholder) to force routing into ${DEADBEEF_ARCHIVE_DIR}/.`,
          ].join('\n'),
        )
      }
      forcedPlaceholder = true
    }
  }

  const destBucket = bucket === 'deadbeef' ? DEADBEEF_ARCHIVE_DIR : prep.year
  const absDest = resolve(paths.archiveBaseAbs, destBucket, prep.name)
  if (existsSync(absDest)) {
    throw new ContextContinuationError('already-exists', `Archive destination already exists: ${displayPath(paths, absDest)}`)
  }

  if (!params.dryRun) {
    if (existsSync(prep.scratchDir)) rmSync(prep.scratchDir, { recursive: true, force: true })
    mkdirSync(dirname(absDest), { recursive: true })
    moveDirectoryAtomic(prep.absDir, absDest)
  }

  return {
    name: prep.name,
    source: prep.sourceRel,
    destination: displayPath(paths, absDest),
    bucket,
    forcedPlaceholder,
    droppedScratchEntries: prep.scratchEntries,
    externalReferences,
    dryRun: Boolean(params.dryRun),
  }
}

/** Atomically archive an active record directory into `<archiveBase>/<year|deadbeef>/<name>`. */
export function archiveRecord(paths: ResolvedContextPaths, params: ArchiveParams): ArchiveTaskResult {
  const prep = prepareArchive(paths, params)
  const externalReferences = findTaskReferencesBatch(paths, [prep.name]).get(prep.name) ?? []
  return finalizeArchive(paths, prep, externalReferences, params)
}

/** Async counterpart to {@link archiveRecord} using non-blocking reference scanning. */
export async function archiveRecordAsync(
  paths: ResolvedContextPaths,
  params: ArchiveParams,
  signal?: AbortSignal,
): Promise<ArchiveTaskResult> {
  signal?.throwIfAborted()
  const prep = prepareArchive(paths, params)
  const externalReferences = (await findTaskReferencesBatchAsync(paths, [prep.name], signal)).get(prep.name) ?? []
  signal?.throwIfAborted()
  return finalizeArchive(paths, prep, externalReferences, params)
}

interface AuditCandidates {
  readonly duplicates: { readonly name: string; readonly taskDir: string; readonly archiveDir: string }[]
  readonly nonEmptyScratch: { readonly name: string; readonly scratchDir: string; readonly entries: readonly string[] }[]
  readonly placeholderDirs: { readonly name: string; readonly taskAbs: string; readonly taskRel: string }[]
}

function collectAuditCandidates(paths: ResolvedContextPaths): AuditCandidates {
  const archivedByName = new Map(listArchivedEntries(paths).map(entry => [entry.name, entry.archiveDir]))
  const duplicates: { name: string; taskDir: string; archiveDir: string }[] = []
  const nonEmptyScratch: { name: string; scratchDir: string; entries: string[] }[] = []
  const placeholderDirs: { name: string; taskAbs: string; taskRel: string }[] = []

  for (const entry of readSortedDir(paths.contextDirAbs)) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || RESERVED_RECORD_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
    const taskAbs = join(paths.contextDirAbs, entry.name)
    const taskRel = displayPath(paths, taskAbs)
    const archiveRel = archivedByName.get(entry.name)
    if (archiveRel !== undefined) duplicates.push({ name: entry.name, taskDir: taskRel, archiveDir: archiveRel })
    const scratchAbs = join(taskAbs, SCRATCH_DIR_NAME)
    if (existsSync(scratchAbs) && statSync(scratchAbs).isDirectory()) {
      const entries = readdirSync(scratchAbs).sort()
      if (entries.length > 0) nonEmptyScratch.push({ name: entry.name, scratchDir: displayPath(paths, scratchAbs), entries })
    }
    if (existsSync(join(taskAbs, PLACEHOLDER_MARKER))) {
      placeholderDirs.push({ name: entry.name, taskAbs, taskRel })
    }
  }
  return { duplicates, nonEmptyScratch, placeholderDirs }
}

function finalizeAudit(
  paths: ResolvedContextPaths,
  candidates: AuditCandidates,
  refsByTask: ReadonlyMap<string, readonly ExternalTaskReference[]>,
): AuditReport {
  const placeholders: PlaceholderEntry[] = candidates.placeholderDirs.map(item => ({
    name: item.name,
    taskDir: item.taskRel,
    assessment: assessPlaceholderTask(paths.contextDirAbs, item.taskAbs, refsByTask.get(item.name) ?? []),
  }))
  return { duplicates: candidates.duplicates, nonEmptyScratch: candidates.nonEmptyScratch, placeholders }
}

/** Audit active and archived record directories for duplicates, leftover scratch files, and placeholders. */
export function auditRecords(paths: ResolvedContextPaths): AuditReport {
  const candidates = collectAuditCandidates(paths)
  const refsByTask = findTaskReferencesBatch(paths, candidates.placeholderDirs.map(item => item.name))
  return finalizeAudit(paths, candidates, refsByTask)
}

/** Async counterpart to {@link auditRecords} using non-blocking reference scanning. */
export async function auditRecordsAsync(
  paths: ResolvedContextPaths,
  signal?: AbortSignal,
): Promise<AuditReport> {
  signal?.throwIfAborted()
  const candidates = collectAuditCandidates(paths)
  const refsByTask = await findTaskReferencesBatchAsync(paths, candidates.placeholderDirs.map(item => item.name), signal)
  signal?.throwIfAborted()
  return finalizeAudit(paths, candidates, refsByTask)
}

function isDirectNonSymlinkDir(absDir: string, canonicalRootAbs: string): boolean {
  return existsSync(absDir)
    && lstatSync(absDir).isDirectory()
    && isInsidePath(canonicalRootAbs, canonicalizeNearest(absDir))
}

function locateHandoffTaskDir(
  paths: ResolvedContextPaths,
  taskQuery: string,
): { readonly name: string; readonly absDir: string; readonly state: 'active' | 'archived' } {
  const trimmed = taskQuery.trim()
  if (trimmed === '') {
    throw new ContextContinuationError('not-found', `Task record not found under ${paths.contextRef}/ or ${paths.archiveBaseRef}/: ${trimmed}`)
  }

  const isExplicitPath = isAbsoluteAny(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed === '.'
    || trimmed === '..'

  if (!isExplicitPath) {
    if (RESERVED_RECORD_DIRS.has(trimmed)) {
      throw new ContextContinuationError('not-found', `Task record not found under ${paths.contextRef}/ or ${paths.archiveBaseRef}/: ${trimmed}`)
    }
    const parsed = parseRecordName(trimmed)
    if (parsed !== undefined) {
      const activeAbs = resolve(paths.contextDirAbs, parsed.name)
      if (isDirectNonSymlinkDir(activeAbs, paths.canonicalContextDirAbs)) {
        return { name: parsed.name, absDir: activeAbs, state: 'active' }
      }
      const yearAbs = resolve(paths.archiveBaseAbs, parsed.year)
      const archivedAbs = resolve(yearAbs, parsed.name)
      if (isDirectNonSymlinkDir(yearAbs, paths.canonicalArchiveBaseAbs) && isDirectNonSymlinkDir(archivedAbs, paths.canonicalArchiveBaseAbs)) {
        return { name: parsed.name, absDir: archivedAbs, state: 'archived' }
      }
      throw new ContextContinuationError('not-found', `Task record not found under ${paths.contextRef}/ or ${paths.archiveBaseRef}/: ${trimmed}`)
    }
    if (SLUG_TOKEN_PATTERN.test(trimmed)) {
      const activeMatches = readSortedDir(paths.contextDirAbs)
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => parseRecordName(entry.name))
        .filter((item): item is NonNullable<typeof item> => item !== undefined && item.slug === trimmed)
      if (activeMatches.length === 1) {
        const hit = activeMatches[0]!
        return { name: hit.name, absDir: resolve(paths.contextDirAbs, hit.name), state: 'active' }
      }
      if (activeMatches.length > 1) {
        throw new ContextContinuationError('invalid-input', `Ambiguous task slug "${trimmed}": matches ${activeMatches.map(item => item.name).join(', ')}`)
      }
      const archivedMatches = listFormalArchivedDirs(paths).filter(item => item.slug === trimmed)
      if (archivedMatches.length === 1) {
        const hit = archivedMatches[0]!
        return { name: hit.name, absDir: hit.absDir, state: 'archived' }
      }
      if (archivedMatches.length > 1) {
        throw new ContextContinuationError('invalid-input', `Ambiguous archived task slug "${trimmed}": matches ${archivedMatches.map(item => item.name).join(', ')}`)
      }
    }
    throw new ContextContinuationError('not-found', `Task record not found under ${paths.contextRef}/ or ${paths.archiveBaseRef}/: ${trimmed}`)
  }

  const candidate = isAbsoluteAny(trimmed) ? resolve(trimmed) : resolve(paths.rootDir, trimmed)
  try {
    const active = resolveTaskDirInput(paths, trimmed)
    if (isDirectNonSymlinkDir(active.absDir, paths.canonicalContextDirAbs)) {
      return { name: active.name, absDir: active.absDir, state: 'active' }
    }
  } catch (error) {
    if (isContextContinuationError(error) && error.code === 'invalid-input' && /Ambiguous task slug/.test(error.message)) {
      throw error
    }
  }

  const lexicalArchiveRel = relative(paths.archiveBaseAbs, candidate)
  const canonicalArchiveRel = relative(paths.canonicalArchiveBaseAbs, canonicalizeNearest(candidate))
  const useArchiveLexical = lexicalArchiveRel !== '' && !lexicalArchiveRel.startsWith('..') && !isAbsolute(lexicalArchiveRel)
  const archiveRel = toPosix(useArchiveLexical ? lexicalArchiveRel : canonicalArchiveRel)
  const segments = archiveRel.split('/')
  if (segments.length === 2 && YEAR_PATTERN.test(segments[0]!)) {
    const year = segments[0]!
    const parsed = parseRecordName(segments[1]!)
    if (parsed !== undefined && parsed.year === year) {
      const yearAbs = resolve(paths.archiveBaseAbs, year)
      const archivedAbs = useArchiveLexical ? candidate : resolve(yearAbs, parsed.name)
      if (isDirectNonSymlinkDir(yearAbs, paths.canonicalArchiveBaseAbs) && isDirectNonSymlinkDir(archivedAbs, paths.canonicalArchiveBaseAbs)) {
        return { name: parsed.name, absDir: archivedAbs, state: 'archived' }
      }
    }
  }
  throw new ContextContinuationError('not-found', `Task record not found under ${paths.contextRef}/ or ${paths.archiveBaseRef}/: ${trimmed}`)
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
 * bare directory links without trailing `/` and dropping escaping symlinks or
 * trailing-slash links pointing at regular files.
 */
export function extractTargets(
  paths: ResolvedContextPaths,
  params: { readonly markdown: string; readonly scope?: ExtractLinksScope; readonly verifyOnDisk?: boolean },
): readonly MatchedContextTarget[] {
  const candidates = extractContextTargets({
    markdown: params.markdown,
    contextDir: paths.contextDir,
    cwd: paths.rootDir,
    scope: params.scope,
  })
  if (params.verifyOnDisk === false || candidates.length === 0) return candidates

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
  return matchContextTargets({ targetPaths: verifiedPaths, contextDir: paths.contextDir, cwd: paths.rootDir })
}

/** Resolve path-only handoff payload from a discriminated {@link HandoffSource}. */
export function resolveHandoff(
  paths: ResolvedContextPaths,
  source: HandoffSource,
  defaults: { readonly opening?: TemplateConfig; readonly locale?: string },
): HandoffPayload {
  let targets: readonly MatchedContextTarget[]
  switch (source.kind) {
    case 'markdown':
      targets = extractTargets(paths, { markdown: source.markdown, scope: source.scope, verifyOnDisk: true })
      break
    case 'task': {
      const located = locateHandoffTaskDir(paths, source.task)
      const targetPath = located.state === 'archived'
        ? `${toPosix(located.absDir)}/`
        : normalizeNodeTargetForMatch(paths, `${toPosix(located.absDir)}/`)
      targets = matchContextTargets({
        targetPaths: [targetPath],
        contextDir: located.state === 'archived' ? paths.archiveBaseAbs : paths.contextDir,
        cwd: paths.rootDir,
      })
      break
    }
    case 'paths':
      if (source.paths.length === 0) {
        throw new ContextContinuationError('invalid-input', 'handoff "paths" must not be empty.')
      }
      targets = matchContextTargets({
        targetPaths: source.paths.map(raw => normalizeNodeTargetForMatch(paths, raw)),
        contextDir: paths.contextDir,
        cwd: paths.rootDir,
      })
      break
  }
  return composeHandoffPayload({
    targets,
    contextDir: paths.contextDir,
    opening: defaults.opening,
    locale: defaults.locale,
  })
}
