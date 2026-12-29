/**
 * Node.js filesystem lifecycle primitives for dated record directories under
 * any configured context directory (`tasks/` by default), plus disk-verified
 * path extraction and handoff resolution.
 */

import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { lstat, open, opendir, readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import {
  DEFAULT_CONTEXT_DIR,
  validateContextDir,
  type TemplateConfig,
} from '../core/config.js'
import { ContextContinuationError } from '../core/errors.js'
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

import {
  evaluateRecordSearch,
  compileRecordQuery,
  type RecordSearchMatch,
} from '../core/search.js'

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
  type RecordSearchMatch,
}

const YEAR_PATTERN = /^\d{4}$/
const SLUG_TOKEN_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const MD_FILE_PATTERN = /\.(?:mdx?|markdown)$/i
const REF_DEF_DEST_RE = /^ {0,3}\[[^\]]+\]:[ \t]*(?:<([^>\n]+)>|([^\s\n]+))/
const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.jj',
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
const SKIP_PLACEHOLDER_DOT_DIRS = new Set(['.git', '.jj', '.claude', '.dsh'])
const MAX_SUMMARY_FILE_DEPTH = 2
const MAX_SUMMARY_FILES = 32
const MAX_SUMMARY_DIRS = 64
const MAX_OMITTED_DIRS = 16
const MAX_ASSESS_EXTRA_PREVIEW = 5
const MAX_SEARCHABLE_FILES = 64
const SEARCH_FILE_MAX_BYTES = 256 * 1024
const SEARCH_BATCH_SIZE = 16
const BINARY_FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|bz2|xz|7z|tar|wasm|woff2?|ttf|otf|mp[34]|wav|ogg|webm|sqlite3?|db)$/i
const SUMMARY_README_BYTES = 8 * 1024
const PLACEHOLDER_README_BYTES = 64 * 1024
const LIST_BATCH_SIZE = 32
const OPEN_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)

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

/** Lightweight top-level record counts returned alongside listings. */
export interface RecordCounts {
  readonly active: number
  readonly archivedFormal: number
  readonly archivedDeadbeef: number
}

/** Record summary returned by record listing (active, formal archive, or optional deadbeef discard). */
export interface TaskRecordSummary {
  readonly name: string
  readonly title: string
  readonly status?: string
  readonly state: 'active' | 'archived'
  readonly archiveBucket?: ArchiveBucket
  readonly taskDir: string
  readonly readmePath?: string
  readonly files: readonly string[]
  readonly omittedFiles?: number
  readonly omittedDirs?: readonly string[]
  readonly omittedDirsTruncated?: true
  readonly hasPlaceholder: boolean
  readonly placeholderEstablished?: true
  readonly scratchEntries: number
}

/** One record summary enriched with line-level excerpts returned by `search`. */
export interface SearchRecordHit extends TaskRecordSummary {
  readonly matches: readonly RecordSearchMatch[]
}

/** Sliding-window result envelope returned by `listRecords` and `searchRecords`. */
export interface WindowedRecordsPage<T> {
  readonly total: number
  readonly offset: number
  readonly limit?: number
  readonly nextOffset?: number
  readonly records: readonly T[]
}

/** Result returned by archiving a record directory. */
export interface ArchiveTaskResult {
  readonly name: string
  readonly source: string
  readonly destination: string
  readonly bucket: ArchiveBucket
  readonly establishedPlaceholder: boolean
  readonly forcedPlaceholder: boolean
  readonly droppedScratchEntries: readonly string[]
  readonly externalReferences: readonly ExternalTaskReference[]
  readonly dryRun: boolean
}

/** Result returned by restoring an archived record directory to the active context folder. */
export interface RestoreTaskResult {
  readonly name: string
  readonly source: string
  readonly destination: string
  readonly bucket: ArchiveBucket
  readonly establishedPlaceholder: boolean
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

  const canonicalArchiveBaseAbs = canonicalizeNearest(archiveBaseAbs)
  const archiveBaseRef = displayPath({ rootDir, canonicalRootDir }, archiveBaseAbs)
  if (
    (insideRoot || options.archiveRootDir !== undefined)
    && (
      canonicalArchiveBaseAbs === canonicalContextDirAbs
      || isInsidePath(canonicalContextDirAbs, canonicalArchiveBaseAbs)
      || isInsidePath(canonicalArchiveBaseAbs, canonicalContextDirAbs)
    )
  ) {
    throw new ContextContinuationError(
      'invalid-input',
      `Archive directory "${archiveBaseRef}" cannot overlap context directory "${contextRef}".`,
    )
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
    canonicalArchiveBaseAbs,
    archiveBaseRef,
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

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function readSortedDir(dir: string) {
  return existsSync(dir) && statSync(dir).isDirectory()
    ? readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name))
    : []
}

async function readSortedDirAsync(dir: string) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.sort((a, b) => compareCodeUnits(a.name, b.name))
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
}

async function isNonEmptyDir(dir: string): Promise<boolean> {
  try {
    const handle = await opendir(dir)
    try {
      return (await handle.read()) !== null
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

function isNonEmptyDirSync(dir: string): boolean {
  try {
    const handle = opendirSync(dir)
    try {
      return handle.readSync() !== null
    } finally {
      handle.closeSync()
    }
  } catch {
    return false
  }
}

async function hasVcsMarker(dirAbs: string): Promise<boolean> {
  for (const marker of ['.git', '.jj']) {
    try {
      await lstat(join(dirAbs, marker))
      return true
    } catch {
      // Marker absent.
    }
  }
  return false
}

function hasVcsMarkerSync(dirAbs: string): boolean {
  return lstatSync(join(dirAbs, '.git'), { throwIfNoEntry: false }) !== undefined
    || lstatSync(join(dirAbs, '.jj'), { throwIfNoEntry: false }) !== undefined
}

async function readFilePrefix(fileAbs: string, maxBytes: number): Promise<string> {
  const handle = await open(fileAbs, OPEN_READ_FLAGS)
  try {
    const buffer = Buffer.alloc(maxBytes)
    let offset = 0
    while (offset < maxBytes) {
      const { bytesRead } = await handle.read(buffer, offset, maxBytes - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer.subarray(0, offset), { stream: offset === maxBytes })
  } finally {
    await handle.close()
  }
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
  const activeSameSlug = findActiveMatchesBySlug(paths, slug)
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

function isExplicitPathInput(trimmed: string): boolean {
  return isAbsoluteAny(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed === '.'
    || trimmed === '..'
}

function relativeUnderRoot(
  rootAbs: string,
  canonicalRootAbs: string,
  candidateAbs: string,
): { readonly rel: string; readonly lexical: boolean } | undefined {
  const lexicalRel = relative(rootAbs, candidateAbs)
  if (lexicalRel !== '' && !lexicalRel.startsWith('..') && !isAbsolute(lexicalRel)) {
    return { rel: lexicalRel, lexical: true }
  }
  const canonicalRel = relative(canonicalRootAbs, canonicalizeNearest(candidateAbs))
  if (canonicalRel !== '' && !canonicalRel.startsWith('..') && !isAbsolute(canonicalRel)) {
    return { rel: canonicalRel, lexical: false }
  }
  return undefined
}

function findActiveMatchesBySlug(paths: ResolvedContextPaths, slug: string) {
  return readSortedDir(paths.contextDirAbs)
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
    .map(entry => parseRecordName(entry.name))
    .filter((item): item is NonNullable<typeof item> => item !== undefined && item.slug === slug)
}

function isDirectNonSymlinkDir(absDir: string, canonicalRootAbs: string): boolean {
  return existsSync(absDir)
    && lstatSync(absDir).isDirectory()
    && isInsidePath(canonicalRootAbs, canonicalizeNearest(absDir))
}

function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true
}

function requireRecordReadme(absDir: string, source: string): void {
  if (!isRegularFile(join(absDir, TEMPLATE_FILE_NAME))) {
    throw new ContextContinuationError('invalid-input', `Task directory is missing ${TEMPLATE_FILE_NAME}: ${source}`)
  }
}

/** The reference scan yields before a move. Recheck both ends before changing either one. */
function assertRecordLocation(path: string, expected: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() || canonicalizeNearest(path) !== expected) {
    throw new ContextContinuationError('outside-context', 'Record directory changed or contains a symbolic link.')
  }
}

function readRecordTemplate(contextDirAbs: string): string {
  const dir = join(contextDirAbs, TEMPLATE_DIR_NAME)
  const file = join(dir, TEMPLATE_FILE_NAME)
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && isRegularFile(file)
    ? readFileSync(file, 'utf8') : ''
}

async function readRecordTemplateAsync(contextDirAbs: string): Promise<string> {
  const dir = join(contextDirAbs, TEMPLATE_DIR_NAME)
  const file = join(dir, TEMPLATE_FILE_NAME)
  const dirInfo = await lstat(dir).catch(() => undefined)
  if (!dirInfo?.isDirectory()) return ''
  const fileInfo = await lstat(file).catch(() => undefined)
  if (!fileInfo?.isFile()) return ''
  return readFile(file, 'utf8').catch(() => '')
}

async function collectSummaryFiles(
  taskAbs: string,
  hasReadme: boolean,
): Promise<{
  readonly files: readonly string[]
  readonly omittedFiles: number
  readonly omittedDirs: readonly string[]
  readonly omittedDirsTruncated: boolean
  readonly hasExtraContent: boolean
}> {
  const extraCap = Math.max(0, MAX_SUMMARY_FILES - (hasReadme ? 1 : 0))
  const extra: string[] = []
  const omittedDirs: string[] = []
  const queue: { readonly dirAbs: string; readonly depth: number }[] = [{ dirAbs: taskAbs, depth: 0 }]
  let omittedFiles = 0
  let omittedDirsTruncated = false
  let scannedSubdirs = 0
  let hasHiddenExtra = false

  while (queue.length > 0) {
    const { dirAbs: currentDir, depth } = queue.shift()!
    const entries = await readSortedDirAsync(currentDir)
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue
      if (currentDir === taskAbs && (entry.name === SCRATCH_DIR_NAME || entry.name === PLACEHOLDER_MARKER)) continue
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) {
        if (entry.isDirectory() && !entry.isSymbolicLink() && SKIP_PLACEHOLDER_DOT_DIRS.has(entry.name)) continue
        hasHiddenExtra = true
        continue
      }
      const full = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (
          depth >= MAX_SUMMARY_FILE_DEPTH
          || scannedSubdirs >= MAX_SUMMARY_DIRS
          || SKIP_SCAN_DIRS.has(entry.name)
          || entry.name.endsWith('.git')
          || await hasVcsMarker(full)
        ) {
          if (omittedDirs.length < MAX_OMITTED_DIRS) {
            if (await isNonEmptyDir(full)) omittedDirs.push(`${toPosix(relative(taskAbs, full))}/`)
          } else if (!omittedDirsTruncated && await isNonEmptyDir(full)) {
            omittedDirsTruncated = true
          }
          continue
        }
        scannedSubdirs += 1
        queue.push({ dirAbs: full, depth: depth + 1 })
      } else if (entry.isFile()) {
        const rel = toPosix(relative(taskAbs, full))
        if (rel === TEMPLATE_FILE_NAME) continue
        if (extra.length < extraCap) extra.push(rel)
        else omittedFiles += 1
      }
    }
  }

  extra.sort(compareCodeUnits)
  omittedDirs.sort(compareCodeUnits)
  const hasExtraContent = extra.length > 0 || omittedFiles > 0 || omittedDirs.length > 0 || hasHiddenExtra
  return {
    files: hasReadme ? [TEMPLATE_FILE_NAME, ...extra] : extra,
    omittedFiles,
    omittedDirs,
    omittedDirsTruncated,
    hasExtraContent,
  }
}

function collectPlaceholderExtraFiles(
  taskDir: string,
  ignoreScratch: boolean,
): { readonly extraFiles: readonly string[]; readonly extraFilesTruncated: boolean } {
  const extraFiles: string[] = []
  const queue: { readonly dirAbs: string; readonly depth: number }[] = [{ dirAbs: taskDir, depth: 0 }]
  const recordExtra = (rel: string): boolean => {
    if (extraFiles.length < MAX_ASSESS_EXTRA_PREVIEW) {
      extraFiles.push(rel)
      return false
    }
    return true
  }

  while (queue.length > 0) {
    const { dirAbs: currentDir, depth } = queue.shift()!
    for (const entry of readSortedDir(currentDir)) {
      if (entry.name === '.DS_Store') continue
      if (ignoreScratch && currentDir === taskDir && entry.name === SCRATCH_DIR_NAME) continue
      const full = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (entry.isSymbolicLink()) {
          const rel = toPosix(relative(taskDir, full))
          if (rel !== TEMPLATE_FILE_NAME && rel !== PLACEHOLDER_MARKER && recordExtra(rel)) {
            return { extraFiles, extraFilesTruncated: true }
          }
          continue
        }
        if (SKIP_PLACEHOLDER_DOT_DIRS.has(entry.name)) continue
        if (
          depth >= MAX_SUMMARY_FILE_DEPTH
          || SKIP_SCAN_DIRS.has(entry.name)
          || entry.name.endsWith('.git')
          || hasVcsMarkerSync(full)
        ) {
          if (isNonEmptyDirSync(full) && recordExtra(`${toPosix(relative(taskDir, full))}/`)) {
            return { extraFiles, extraFilesTruncated: true }
          }
          continue
        }
        queue.push({ dirAbs: full, depth: depth + 1 })
      } else {
        const rel = toPosix(relative(taskDir, full))
        if (rel !== TEMPLATE_FILE_NAME && rel !== PLACEHOLDER_MARKER && recordExtra(rel)) {
          return { extraFiles, extraFilesTruncated: true }
        }
      }
    }
  }

  return { extraFiles, extraFilesTruncated: false }
}

async function summarizeTaskDir(
  paths: ResolvedContextPaths,
  taskAbs: string,
  name: string,
  state: 'active' | 'archived',
  options?: { readonly archiveBucket?: ArchiveBucket; readonly templateText?: string },
): Promise<TaskRecordSummary> {
  const readmeAbs = join(taskAbs, TEMPLATE_FILE_NAME)
  const [readmeInfo, markerInfo, scratchInfo] = await Promise.all([
    lstat(readmeAbs).catch(() => undefined),
    lstat(join(taskAbs, PLACEHOLDER_MARKER)).catch(() => undefined),
    lstat(join(taskAbs, SCRATCH_DIR_NAME)).catch(() => undefined),
  ])
  const hasReadme = readmeInfo?.isFile() === true
  const hasPlaceholder = markerInfo !== undefined
  const [{ files, omittedFiles, omittedDirs, omittedDirsTruncated, hasExtraContent }, readmeText, scratchEntries] = await Promise.all([
    collectSummaryFiles(taskAbs, hasReadme),
    hasReadme
      ? readFilePrefix(readmeAbs, state === 'active' && hasPlaceholder ? PLACEHOLDER_README_BYTES : SUMMARY_README_BYTES).catch(() => '')
      : Promise.resolve(''),
    scratchInfo?.isDirectory()
      ? readdir(join(taskAbs, SCRATCH_DIR_NAME)).then(items => items.length, () => 0)
      : Promise.resolve(0),
  ])
  const meta = hasReadme ? extractRecordReadmeMeta(readmeText, name) : { title: name }
  const listedExtras = files.filter(file => file !== TEMPLATE_FILE_NAME)
  const extraFiles = listedExtras.length > 0
    ? listedExtras
    : omittedDirs.length > 0
      ? omittedDirs
      : hasExtraContent
        ? ['(nested content)']
        : []
  const placeholderEstablished = state === 'active' && hasPlaceholder
    && !evaluatePlaceholderContent({
      readmeText,
      templateText: options?.templateText ?? '',
      extraFiles,
    }).looksLikePlaceholder
  return {
    name,
    title: meta.title,
    ...(meta.status === undefined ? {} : { status: meta.status }),
    state,
    ...(state === 'archived' && options?.archiveBucket !== undefined ? { archiveBucket: options.archiveBucket } : {}),
    taskDir: displayPath(paths, taskAbs),
    ...(hasReadme ? { readmePath: displayPath(paths, readmeAbs) } : {}),
    files,
    ...(omittedFiles > 0 ? { omittedFiles } : {}),
    ...(omittedDirs.length > 0 ? { omittedDirs } : {}),
    ...(omittedDirsTruncated ? { omittedDirsTruncated: true as const } : {}),
    hasPlaceholder,
    ...(placeholderEstablished ? { placeholderEstablished: true as const } : {}),
    scratchEntries,
  }
}

interface ScannedArchiveEntry {
  readonly name: string
  readonly year?: string
  readonly slug?: string
  readonly bucket: ArchiveBucket
  readonly absDir: string
  readonly archiveDir: string
}

function scanArchivedDirs(
  paths: ResolvedContextPaths,
  options?: { readonly includeDeadbeef?: boolean },
): readonly ScannedArchiveEntry[] {
  const includeDeadbeef = options?.includeDeadbeef === true
  const entries: ScannedArchiveEntry[] = []
  for (const bucketEntry of readSortedDir(paths.archiveBaseAbs)) {
    if (!bucketEntry.isDirectory() || bucketEntry.isSymbolicLink()) continue
    const isDeadbeef = bucketEntry.name === DEADBEEF_ARCHIVE_DIR
    if (!YEAR_PATTERN.test(bucketEntry.name) && !(includeDeadbeef && isDeadbeef)) continue
    const bucketAbs = join(paths.archiveBaseAbs, bucketEntry.name)
    if (!isInsidePath(paths.canonicalArchiveBaseAbs, canonicalizeNearest(bucketAbs))) continue
    for (const taskEntry of readSortedDir(bucketAbs)) {
      if (!taskEntry.isDirectory() || taskEntry.isSymbolicLink()) continue
      const parsed = parseRecordName(taskEntry.name)
      if (parsed === undefined || (!isDeadbeef && parsed.year !== bucketEntry.name)) continue
      const absDir = join(bucketAbs, taskEntry.name)
      if (!isInsidePath(paths.canonicalArchiveBaseAbs, canonicalizeNearest(absDir))) continue
      entries.push({
        name: taskEntry.name,
        ...(parsed !== undefined ? { year: parsed.year, slug: parsed.slug } : {}),
        bucket: isDeadbeef ? 'deadbeef' : 'formal',
        absDir,
        archiveDir: displayPath(paths, absDir),
      })
    }
  }
  return entries.sort((a, b) => compareCodeUnits(a.name, b.name))
}

async function scanArchivedDirsAsync(
  paths: ResolvedContextPaths,
  options?: { readonly includeDeadbeef?: boolean; readonly signal?: AbortSignal },
): Promise<readonly ScannedArchiveEntry[]> {
  const includeDeadbeef = options?.includeDeadbeef === true
  const entries: ScannedArchiveEntry[] = []
  for (const bucketEntry of await readSortedDirAsync(paths.archiveBaseAbs)) {
    options?.signal?.throwIfAborted()
    if (!bucketEntry.isDirectory() || bucketEntry.isSymbolicLink()) continue
    const isDeadbeef = bucketEntry.name === DEADBEEF_ARCHIVE_DIR
    if (!YEAR_PATTERN.test(bucketEntry.name) && !(includeDeadbeef && isDeadbeef)) continue
    const bucketAbs = join(paths.archiveBaseAbs, bucketEntry.name)
    if (!isInsidePath(paths.canonicalArchiveBaseAbs, canonicalizeNearest(bucketAbs))) continue
    for (const taskEntry of await readSortedDirAsync(bucketAbs)) {
      options?.signal?.throwIfAborted()
      if (!taskEntry.isDirectory() || taskEntry.isSymbolicLink()) continue
      const parsed = parseRecordName(taskEntry.name)
      if (parsed === undefined || (!isDeadbeef && parsed.year !== bucketEntry.name)) continue
      const absDir = join(bucketAbs, taskEntry.name)
      if (!isInsidePath(paths.canonicalArchiveBaseAbs, canonicalizeNearest(absDir))) continue
      entries.push({
        name: taskEntry.name,
        ...(parsed !== undefined ? { year: parsed.year, slug: parsed.slug } : {}),
        bucket: isDeadbeef ? 'deadbeef' : 'formal',
        absDir,
        archiveDir: displayPath(paths, absDir),
      })
    }
  }
  return entries.sort((a, b) => compareCodeUnits(a.name, b.name))
}

/** Count active, formal archived, and discarded deadbeef records using top-level directory reads only. */
export async function countRecords(
  paths: ResolvedContextPaths,
  signal?: AbortSignal,
): Promise<RecordCounts> {
  signal?.throwIfAborted()
  const [activeEntries, archivedEntries] = await Promise.all([
    readSortedDirAsync(paths.contextDirAbs),
    scanArchivedDirsAsync(paths, { includeDeadbeef: true, signal }),
  ])
  let active = 0
  for (const entry of activeEntries) {
    if (entry.isDirectory() && !entry.isSymbolicLink() && parseRecordName(entry.name) !== undefined) {
      active += 1
    }
  }
  let archivedFormal = 0
  let archivedDeadbeef = 0
  for (const item of archivedEntries) {
    if (item.bucket === 'deadbeef') archivedDeadbeef += 1
    else archivedFormal += 1
  }
  return { active, archivedFormal, archivedDeadbeef }
}

interface RecordCandidate {
  readonly name: string
  readonly absDir: string
  readonly state: 'active' | 'archived'
  readonly archiveBucket?: ArchiveBucket
}

async function collectRecordCandidates(
  paths: ResolvedContextPaths,
  scope: ListRecordsScope,
  options?: { readonly includeDeadbeef?: boolean; readonly signal?: AbortSignal },
): Promise<readonly RecordCandidate[]> {
  options?.signal?.throwIfAborted()
  const candidates: RecordCandidate[] = []
  if (scope === 'active' || scope === 'all') {
    const entries = await readSortedDirAsync(paths.contextDirAbs)
    const active: RecordCandidate[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || parseRecordName(entry.name) === undefined) continue
      active.push({
        name: entry.name,
        absDir: join(paths.contextDirAbs, entry.name),
        state: 'active',
      })
    }
    active.sort((a, b) => compareCodeUnits(b.name, a.name))
    candidates.push(...active)
  }
  if (scope === 'archived' || scope === 'all') {
    const archived = await scanArchivedDirsAsync(paths, {
      includeDeadbeef: options?.includeDeadbeef,
      signal: options?.signal,
    })
    const sortedArchived = [...archived].sort((a, b) => compareCodeUnits(b.name, a.name))
    for (const item of sortedArchived) {
      candidates.push({
        name: item.name,
        absDir: item.absDir,
        state: 'archived',
        archiveBucket: item.bucket,
      })
    }
  }
  return candidates
}

function sliceWindow<T>(items: readonly T[], offset = 0, limit?: number): WindowedRecordsPage<T> {
  const total = items.length
  const records = limit === undefined ? items.slice(offset) : items.slice(offset, offset + limit)
  const nextOffset = offset + records.length < total ? offset + records.length : undefined
  return {
    total,
    offset,
    ...(limit !== undefined ? { limit } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    records,
  }
}

async function collectSearchableFiles(
  taskAbs: string,
  hasReadme: boolean,
): Promise<readonly string[]> {
  const extraCap = Math.max(0, MAX_SEARCHABLE_FILES - (hasReadme ? 1 : 0))
  const extra: string[] = []
  if (extraCap > 0) {
    const queue: { readonly dirAbs: string; readonly depth: number }[] = [{ dirAbs: taskAbs, depth: 0 }]
    let scannedSubdirs = 0
    while (queue.length > 0 && extra.length < extraCap) {
      const { dirAbs: currentDir, depth } = queue.shift()!
      const entries = await readSortedDirAsync(currentDir)
      for (const entry of entries) {
        if (entry.name === '.DS_Store') continue
        if (currentDir === taskAbs && (entry.name === SCRATCH_DIR_NAME || entry.name === PLACEHOLDER_MARKER)) continue
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
        const full = join(currentDir, entry.name)
        if (entry.isDirectory()) {
          if (
            depth >= MAX_SUMMARY_FILE_DEPTH
            || scannedSubdirs >= MAX_SUMMARY_DIRS
            || SKIP_SCAN_DIRS.has(entry.name)
            || entry.name.endsWith('.git')
            || await hasVcsMarker(full)
          ) {
            continue
          }
          scannedSubdirs += 1
          queue.push({ dirAbs: full, depth: depth + 1 })
        } else if (entry.isFile()) {
          const rel = toPosix(relative(taskAbs, full))
          if (rel === TEMPLATE_FILE_NAME || BINARY_FILE_EXT_RE.test(entry.name)) continue
          extra.push(rel)
          if (extra.length >= extraCap) break
        }
      }
    }
    extra.sort(compareCodeUnits)
  }
  return hasReadme ? [TEMPLATE_FILE_NAME, ...extra] : extra
}

async function readSearchableFileText(fileAbs: string): Promise<string | undefined> {
  let handle
  try {
    handle = await open(fileAbs, OPEN_READ_FLAGS)
    const info = await handle.stat()
    if (!info.isFile()) return undefined
    const buffer = Buffer.alloc(SEARCH_FILE_MAX_BYTES)
    let offset = 0
    while (offset < SEARCH_FILE_MAX_BYTES) {
      const { bytesRead } = await handle.read(buffer, offset, SEARCH_FILE_MAX_BYTES - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const slice = buffer.subarray(0, offset)
    if (slice.includes(0)) return undefined
    return new TextDecoder('utf-8', { fatal: false }).decode(slice)
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
}

/** List active and/or archived dated records newest-first in a sliding window. */
export async function listRecords(
  paths: ResolvedContextPaths,
  options?: {
    readonly scope?: ListRecordsScope
    readonly includeDeadbeef?: boolean
    readonly limit?: number
    readonly offset?: number
    readonly signal?: AbortSignal
  },
): Promise<WindowedRecordsPage<TaskRecordSummary>> {
  const scope: ListRecordsScope = options?.scope ?? 'active'
  const candidates = await collectRecordCandidates(paths, scope, options)
  const page = sliceWindow(candidates, options?.offset ?? 0, options?.limit)
  const hasActiveInWindow = page.records.some(item => item.state === 'active')
  const templateText = hasActiveInWindow ? await readRecordTemplateAsync(paths.contextDirAbs) : ''

  const records: TaskRecordSummary[] = []
  for (let i = 0; i < page.records.length; i += LIST_BATCH_SIZE) {
    options?.signal?.throwIfAborted()
    const batch = page.records.slice(i, i + LIST_BATCH_SIZE)
    records.push(...await Promise.all(batch.map(item => summarizeTaskDir(
      paths,
      item.absDir,
      item.name,
      item.state,
      item.state === 'active' ? { templateText } : { archiveBucket: item.archiveBucket },
    ))))
  }
  return {
    total: page.total,
    offset: page.offset,
    ...(page.limit !== undefined ? { limit: page.limit } : {}),
    ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
    records,
  }
}

/** Search record metadata and durable UTF-8 files without external indexes. */
export async function searchRecords(
  paths: ResolvedContextPaths,
  options: {
    readonly query: string
    readonly scope?: ListRecordsScope
    readonly includeDeadbeef?: boolean
    readonly limit?: number
    readonly offset?: number
    readonly signal?: AbortSignal
  },
): Promise<WindowedRecordsPage<SearchRecordHit> & { readonly query: string }> {
  const compiled = compileRecordQuery(options.query)
  const scope: ListRecordsScope = options.scope ?? 'all'
  const candidates = await collectRecordCandidates(paths, scope, options)
  const hasActive = candidates.some(item => item.state === 'active')
  const templateText = hasActive ? await readRecordTemplateAsync(paths.contextDirAbs) : ''

  const scored: { readonly score: number; readonly hit: SearchRecordHit }[] = []
  for (let i = 0; i < candidates.length; i += SEARCH_BATCH_SIZE) {
    options.signal?.throwIfAborted()
    const batch = candidates.slice(i, i + SEARCH_BATCH_SIZE)
    const results = await Promise.all(batch.map(async (item) => {
      const summary = await summarizeTaskDir(
        paths,
        item.absDir,
        item.name,
        item.state,
        item.state === 'active' ? { templateText } : { archiveBucket: item.archiveBucket },
      )
      const searchableFiles = await collectSearchableFiles(item.absDir, summary.readmePath !== undefined)
      const fileTexts: { readonly file: string; readonly text: string }[] = []
      for (const rel of searchableFiles) {
        const text = await readSearchableFileText(join(item.absDir, rel))
        if (text !== undefined) fileTexts.push({ file: rel, text })
      }
      const evaluated = evaluateRecordSearch({
        query: compiled,
        name: summary.name,
        title: summary.title,
        status: summary.status,
        files: searchableFiles,
        fileTexts,
      })
      if (evaluated === undefined) return undefined
      return {
        score: evaluated.score,
        hit: { ...summary, matches: evaluated.matches },
      }
    }))
    for (const item of results) {
      if (item !== undefined) scored.push(item)
    }
  }

  scored.sort((a, b) => {
    const activeDiff = (b.hit.state === 'active' ? 1 : 0) - (a.hit.state === 'active' ? 1 : 0)
    if (activeDiff !== 0) return activeDiff
    if (b.score !== a.score) return b.score - a.score
    return compareCodeUnits(b.hit.name, a.hit.name)
  })

  const page = sliceWindow(scored.map(entry => entry.hit), options.offset ?? 0, options.limit)
  return {
    query: compiled.raw,
    ...page,
  }
}

function findExistingArchive(paths: ResolvedContextPaths, year: string, name: string): string | undefined {
  for (const bucket of [year, DEADBEEF_ARCHIVE_DIR]) {
    const abs = resolve(paths.archiveBaseAbs, bucket, name)
    if (existsSync(abs)) return displayPath(paths, abs)
  }
  return undefined
}

function resolveRecordTarget(
  paths: ResolvedContextPaths,
  rawInput: string,
  mode: 'active-slot',
): { readonly name: string; readonly year: string; readonly absDir: string; readonly state: 'active' }
function resolveRecordTarget(
  paths: ResolvedContextPaths,
  rawInput: string,
  mode: 'archived-slot',
): { readonly name: string; readonly year: string; readonly absDir: string; readonly state: 'archived'; readonly bucket: ArchiveBucket }
function resolveRecordTarget(
  paths: ResolvedContextPaths,
  rawInput: string,
  mode: 'handoff',
): { readonly name: string; readonly year: string; readonly absDir: string; readonly state: 'active' | 'archived' }
function resolveRecordTarget(
  paths: ResolvedContextPaths,
  rawInput: string,
  mode: 'active-slot' | 'archived-slot' | 'handoff',
): { readonly name: string; readonly year: string; readonly absDir: string; readonly state: 'active' | 'archived'; readonly bucket?: ArchiveBucket } {
  const trimmed = rawInput.trim()
  const notFound = (hint?: string) => new ContextContinuationError(
    'not-found',
    `Task record not found under ${mode === 'archived-slot' ? `${paths.archiveBaseRef}/` : `${paths.contextRef}/ or ${paths.archiveBaseRef}/`}: ${trimmed}${hint ? ` ${hint}` : ''}`,
  )
  if (trimmed === '') {
    throw mode === 'handoff'
      ? notFound()
      : new ContextContinuationError('invalid-input', 'Task identifier cannot be empty.')
  }

  if (!isExplicitPathInput(trimmed)) {
    if (RESERVED_RECORD_DIRS.has(trimmed)) {
      throw mode === 'handoff'
        ? notFound()
        : new ContextContinuationError('reserved-directory', `Cannot operate on reserved directory: ${paths.contextRef}/${trimmed}`)
    }
    const parsed = parseRecordName(trimmed)
    if (parsed !== undefined) {
      const activeAbs = resolve(paths.contextDirAbs, parsed.name)
      if (mode === 'active-slot') {
        return { name: parsed.name, year: parsed.year, absDir: activeAbs, state: 'active' }
      }
      if (mode === 'handoff' && isDirectNonSymlinkDir(activeAbs, paths.canonicalContextDirAbs)) {
        return { name: parsed.name, year: parsed.year, absDir: activeAbs, state: 'active' }
      }
      const yearAbs = resolve(paths.archiveBaseAbs, parsed.year)
      const archivedAbs = resolve(yearAbs, parsed.name)
      if (isDirectNonSymlinkDir(yearAbs, paths.canonicalArchiveBaseAbs) && isDirectNonSymlinkDir(archivedAbs, paths.canonicalArchiveBaseAbs)) {
        return { name: parsed.name, year: parsed.year, absDir: archivedAbs, state: 'archived', bucket: 'formal' }
      }
      if (mode === 'archived-slot') {
        const deadbeefDirAbs = resolve(paths.archiveBaseAbs, DEADBEEF_ARCHIVE_DIR)
        const deadbeefAbs = resolve(deadbeefDirAbs, parsed.name)
        if (isDirectNonSymlinkDir(deadbeefDirAbs, paths.canonicalArchiveBaseAbs) && isDirectNonSymlinkDir(deadbeefAbs, paths.canonicalArchiveBaseAbs)) {
          return { name: parsed.name, year: parsed.year, absDir: deadbeefAbs, state: 'archived', bucket: 'deadbeef' }
        }
        if (isDirectNonSymlinkDir(activeAbs, paths.canonicalContextDirAbs)) {
          throw notFound(`(already active at ${displayPath(paths, activeAbs)})`)
        }
      }
      throw notFound()
    }
    if ((mode === 'active-slot' || mode === 'archived-slot') && /^\d{4}-\d{2}-\d{2}-/.test(trimmed)) {
      throw new ContextContinuationError('invalid-input', `Task directory name must match YYYY-MM-DD-<kebab-case>: ${trimmed}`)
    }
    if (SLUG_TOKEN_PATTERN.test(trimmed)) {
      const activeMatches = findActiveMatchesBySlug(paths, trimmed)
      if (mode !== 'archived-slot') {
        if (activeMatches.length === 1) {
          const hit = activeMatches[0]!
          return { name: hit.name, year: hit.year, absDir: resolve(paths.contextDirAbs, hit.name), state: 'active' }
        }
        if (activeMatches.length > 1) {
          throw new ContextContinuationError('invalid-input', `Ambiguous task slug "${trimmed}": matches ${activeMatches.map(item => item.name).join(', ')}`)
        }
      }
      const archivedMatches = scanArchivedDirs(paths, { includeDeadbeef: mode !== 'handoff' })
        .filter(entry => entry.slug === trimmed)
      if (mode === 'archived-slot') {
        const formalMatches = archivedMatches.filter(entry => entry.bucket === 'formal' && entry.year !== undefined)
        if (formalMatches.length === 1) {
          const hit = formalMatches[0]!
          return { name: hit.name, year: hit.year!, absDir: hit.absDir, state: 'archived', bucket: 'formal' }
        }
        if (formalMatches.length > 1) {
          throw new ContextContinuationError('invalid-input', `Ambiguous archived task slug "${trimmed}": matches ${formalMatches.map(item => item.archiveDir).join(', ')}`)
        }
        const deadbeefMatches = archivedMatches.filter(entry => entry.bucket === 'deadbeef' && entry.year !== undefined)
        if (deadbeefMatches.length === 1) {
          const hit = deadbeefMatches[0]!
          return { name: hit.name, year: hit.year!, absDir: hit.absDir, state: 'archived', bucket: 'deadbeef' }
        }
        if (deadbeefMatches.length > 1) {
          throw new ContextContinuationError('invalid-input', `Ambiguous archived task slug "${trimmed}": matches ${deadbeefMatches.map(item => item.archiveDir).join(', ')}`)
        }
        if (activeMatches.length === 1) {
          throw notFound(`(already active at ${displayPath(paths, resolve(paths.contextDirAbs, activeMatches[0]!.name))})`)
        }
        if (activeMatches.length > 1) {
          throw notFound(`(active at: ${activeMatches.map(item => displayPath(paths, resolve(paths.contextDirAbs, item.name))).join(', ')})`)
        }
        throw notFound()
      }
      if (mode === 'handoff') {
        if (archivedMatches.length === 1) {
          const hit = archivedMatches[0]!
          return { name: hit.name, year: hit.year!, absDir: hit.absDir, state: 'archived' }
        }
        if (archivedMatches.length > 1) {
          throw new ContextContinuationError('invalid-input', `Ambiguous archived task slug "${trimmed}": matches ${archivedMatches.map(item => item.archiveDir).join(', ')}`)
        }
      } else {
        if (archivedMatches.length === 1) {
          throw new ContextContinuationError('not-found', `Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}" (already archived at ${archivedMatches[0]!.archiveDir})`)
        }
        if (archivedMatches.length > 1) {
          throw new ContextContinuationError('not-found', `Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}" (archived at: ${archivedMatches.map(item => item.archiveDir).join(', ')})`)
        }
        throw new ContextContinuationError('not-found', `Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}"`)
      }
    }
    throw mode === 'handoff'
      ? notFound()
      : new ContextContinuationError(
        'invalid-input',
        `Task directory name must match YYYY-MM-DD-<kebab-case> or ${mode === 'archived-slot' ? 'an archived' : 'an active'} slug: ${trimmed}`,
      )
  }

  const candidate = isAbsoluteAny(trimmed) ? resolve(trimmed) : resolve(paths.rootDir, trimmed)
  if (mode !== 'archived-slot') {
    const underContext = relativeUnderRoot(paths.contextDirAbs, paths.canonicalContextDirAbs, candidate)
    if (underContext !== undefined && !underContext.rel.includes(sep) && !underContext.rel.includes('/')) {
      if (RESERVED_RECORD_DIRS.has(underContext.rel)) {
        if (mode === 'active-slot') {
          throw new ContextContinuationError('reserved-directory', `Cannot archive reserved directory: ${paths.contextRef}/${underContext.rel}`)
        }
      } else {
        const parsed = parseRecordName(underContext.rel)
        if (parsed !== undefined) {
          const activeAbs = underContext.lexical ? candidate : resolve(paths.contextDirAbs, parsed.name)
          if (mode === 'active-slot' || isDirectNonSymlinkDir(activeAbs, paths.canonicalContextDirAbs)) {
            return { name: parsed.name, year: parsed.year, absDir: activeAbs, state: 'active' }
          }
        } else if (mode === 'active-slot') {
          throw new ContextContinuationError('invalid-input', `Task directory name must match YYYY-MM-DD-<kebab-case>: ${underContext.rel}`)
        }
      }
    } else if (mode === 'active-slot') {
      throw new ContextContinuationError('outside-context', `Task path must be a direct subdirectory of ${paths.contextRef}/: ${rawInput}`)
    }
  }

  const underArchive = relativeUnderRoot(paths.archiveBaseAbs, paths.canonicalArchiveBaseAbs, candidate)
  if (underArchive !== undefined) {
    const segments = toPosix(underArchive.rel).split('/')
    if (segments.length === 2) {
      const bucketName = segments[0]!
      const isDeadbeef = bucketName === DEADBEEF_ARCHIVE_DIR
      if (YEAR_PATTERN.test(bucketName) || (mode === 'archived-slot' && isDeadbeef)) {
        const parsed = parseRecordName(segments[1]!)
        if (parsed !== undefined && (isDeadbeef || parsed.year === bucketName)) {
          const bucketAbs = resolve(paths.archiveBaseAbs, bucketName)
          const archivedAbs = underArchive.lexical ? candidate : resolve(bucketAbs, parsed.name)
          if (isDirectNonSymlinkDir(bucketAbs, paths.canonicalArchiveBaseAbs) && isDirectNonSymlinkDir(archivedAbs, paths.canonicalArchiveBaseAbs)) {
            return {
              name: parsed.name,
              year: parsed.year,
              absDir: archivedAbs,
              state: 'archived',
              bucket: isDeadbeef ? 'deadbeef' : 'formal',
            }
          }
        }
      }
    }
  } else if (mode === 'archived-slot') {
    throw new ContextContinuationError('outside-context', `Task path must be under ${paths.archiveBaseRef}/: ${rawInput}`)
  }
  throw notFound()
}

/** Promote an active `.deadbeef` placeholder record to an established record. */
export function establishRecord(
  paths: ResolvedContextPaths,
  params: { readonly task: string; readonly dryRun?: boolean },
): EstablishTaskResult {
  const { name, absDir } = resolveRecordTarget(paths, params.task, 'active-slot')
  const sourceRel = displayPath(paths, absDir)
  if (!existsSync(absDir) || !lstatSync(absDir).isDirectory()) {
    throw new ContextContinuationError('not-found', `Task directory does not exist: ${sourceRel}`)
  }
  const markerAbs = join(absDir, PLACEHOLDER_MARKER)
  const hadPlaceholder = existsSync(markerAbs)
  const readmeAbs = join(absDir, TEMPLATE_FILE_NAME)
  const hasReadme = isRegularFile(readmeAbs)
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

type GitignoreRule =
  | { readonly kind: 'rooted'; readonly negated: boolean; readonly dirOnly: boolean; readonly target: string }
  | { readonly kind: 'any-depth'; readonly negated: boolean; readonly dirOnly: boolean; readonly target: string }
  | { readonly kind: 'wildcard-negation'; readonly negated: true }

interface ScopedGitignoreRules {
  readonly rules: readonly GitignoreRule[]
}

const EMPTY_GITIGNORE_RULES: ScopedGitignoreRules = { rules: [] }

const ASYNC_READ_BATCH_SIZE = 16

function trimUnescapedTrailingSpace(line: string): string {
  let end = line.length
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    let backslashes = 0
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i -= 1) backslashes += 1
    if (backslashes % 2 === 1) break
    end -= 1
  }
  return line.slice(0, end)
}

function parseGitignoreRules(dirAbs: string, content: string): ScopedGitignoreRules {
  const rules: GitignoreRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = trimUnescapedTrailingSpace(rawLine.trimStart())
    if (line === '' || line.startsWith('#')) continue
    let negated = false
    let pattern = line
    if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
      pattern = pattern.slice(1)
    } else if (pattern.startsWith('!')) {
      negated = true
      pattern = pattern.slice(1)
    }
    if (pattern === '') continue
    if (/[*?[]/.test(pattern)) {
      // Wildcard negations cannot be evaluated precisely without a full glob engine,
      // so reset ignored state conservatively to retain candidate Markdown files.
      if (negated) rules.push({ kind: 'wildcard-negation', negated: true })
      continue
    }
    const dirOnly = pattern.endsWith('/')
    const leadingSlash = pattern.startsWith('/')
    const body = dirOnly ? pattern.replace(/^\/+|\/+$/g, '') : pattern.replace(/^\/+/, '')
    if (body === '') continue
    if (leadingSlash || body.includes('/')) {
      rules.push({ kind: 'rooted', negated, dirOnly, target: resolve(dirAbs, body) })
    } else {
      rules.push({ kind: 'any-depth', negated, dirOnly, target: body })
    }
  }
  return { rules }
}

function mergeGitignoreRules(
  parent: ScopedGitignoreRules,
  local: ScopedGitignoreRules,
  resetInheritedAnyDepth: boolean,
): ScopedGitignoreRules {
  if (resetInheritedAnyDepth) return local
  if (parent.rules.length === 0) return local
  if (local.rules.length === 0) return parent
  return { rules: [...parent.rules, ...local.rules] }
}

async function readScopedGitignore(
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

function shouldSkipScanDir(
  name: string,
  resolvedFull: string,
  skipDirs: ReadonlySet<string>,
  rules: ScopedGitignoreRules,
  parentIgnored: boolean,
): { readonly skip: boolean; readonly ignored: boolean } {
  if (skipDirs.has(resolvedFull) || skipDirs.has(canonicalizeNearest(resolvedFull))) return { skip: true, ignored: true }
  if (SKIP_SCAN_DIRS.has(name) || name.startsWith('.')) return { skip: true, ignored: true }
  let ignored = parentIgnored
  let mayUnignoreDescendant = false
  for (const rule of rules.rules) {
    if (rule.kind === 'wildcard-negation') {
      ignored = false
      mayUnignoreDescendant = true
      continue
    }
    if (rule.kind === 'rooted') {
      if (resolvedFull === rule.target || isInsidePath(rule.target, resolvedFull)) {
        ignored = !rule.negated
        if (!rule.negated) mayUnignoreDescendant = false
      } else if (rule.negated && isInsidePath(resolvedFull, rule.target)) {
        mayUnignoreDescendant = true
      }
      continue
    }
    if ((rule.dirOnly || !MD_FILE_PATTERN.test(rule.target)) && name === rule.target) {
      ignored = !rule.negated
      if (!rule.negated) mayUnignoreDescendant = false
    } else if (rule.negated) {
      mayUnignoreDescendant = true
    }
  }
  return { skip: ignored && !mayUnignoreDescendant, ignored }
}

function shouldSkipScanFile(
  name: string,
  resolvedFull: string,
  rules: ScopedGitignoreRules,
  parentIgnored: boolean,
): boolean {
  let ignored = parentIgnored
  for (const rule of rules.rules) {
    if (rule.kind === 'wildcard-negation') {
      ignored = false
      continue
    }
    if (rule.kind === 'rooted') {
      const matches = rule.dirOnly
        ? isInsidePath(rule.target, resolvedFull)
        : resolvedFull === rule.target || isInsidePath(rule.target, resolvedFull)
      if (matches) ignored = !rule.negated
      continue
    }
    if (!rule.dirOnly && name === rule.target) {
      ignored = !rule.negated
    }
  }
  return ignored
}

async function hasGitMarker(dirAbs: string): Promise<boolean> {
  try {
    await lstat(join(dirAbs, '.git'))
    return true
  } catch {
    return false
  }
}

async function collectMarkdownFiles(
  rootDir: string,
  dir: string,
  skipDirs: ReadonlySet<string>,
  parentRules: ScopedGitignoreRules,
  out: string[],
  signal?: AbortSignal,
  parentIgnored = false,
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
  const isNestedRepo = dir !== rootDir && await hasGitMarker(dir)
  const rules = await readScopedGitignore(dir, parentRules, isNestedRepo)
  const effectiveParentIgnored = isNestedRepo ? false : parentIgnored
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    const resolvedFull = resolve(full)
    if (entry.isDirectory()) {
      const dirState = shouldSkipScanDir(entry.name, resolvedFull, skipDirs, rules, effectiveParentIgnored)
      if (!dirState.skip) {
        await collectMarkdownFiles(rootDir, full, skipDirs, rules, out, signal, dirState.ignored)
      }
    } else if (entry.isFile() && MD_FILE_PATTERN.test(entry.name) && !shouldSkipScanFile(entry.name, resolvedFull, rules, effectiveParentIgnored)) {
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

interface ReferenceScanSpec {
  readonly key: string
  readonly targetAbs: string
  readonly sourceRef?: string
  readonly excludePrefixes?: readonly string[]
}

interface ReferenceScanTarget {
  readonly key: string
  readonly targetAbs: string
  readonly canonicalTargetAbs: string
  readonly directPatterns: readonly RegExp[]
  readonly hits: ExternalTaskReference[]
}

function prepareReferenceScan(paths: ResolvedContextPaths, specs: readonly ReferenceScanSpec[]): {
  readonly results: Map<string, ExternalTaskReference[]>
  readonly skipDirs: ReadonlySet<string>
  readonly targets: readonly ReferenceScanTarget[]
} {
  const results = new Map<string, ExternalTaskReference[]>()
  for (const spec of specs) results.set(spec.key, [])
  const skipDirs = new Set<string>([
    paths.contextDirAbs,
    paths.canonicalContextDirAbs,
    paths.archiveBaseAbs,
    paths.canonicalArchiveBaseAbs,
    resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR),
    canonicalizeNearest(resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR)),
  ])
  const targets: ReferenceScanTarget[] = specs.map((spec) => {
    const canonicalTargetAbs = canonicalizeNearest(spec.targetAbs)
    const directPatterns: RegExp[] = []
    if (spec.sourceRef !== undefined) {
      const excludePrefixes = spec.excludePrefixes ?? []
      const excludeAlt = excludePrefixes.map(escapeRegExp).join('|')
      const lookbehind = excludeAlt !== '' ? `(?<![a-zA-Z0-9_-]|${excludeAlt})` : '(?<![a-zA-Z0-9_-])'
      directPatterns.push(new RegExp(`${lookbehind}${escapeRegExp(spec.sourceRef)}(?![a-zA-Z0-9_-])`))
    }
    for (const absTarget of new Set<string>([toPosix(spec.targetAbs), toPosix(canonicalTargetAbs)])) {
      directPatterns.push(new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegExp(absTarget)}(?![a-zA-Z0-9_-])`))
    }
    return {
      key: spec.key,
      targetAbs: spec.targetAbs,
      canonicalTargetAbs,
      directPatterns,
      hits: results.get(spec.key)!,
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
  const present = targets.filter(target => text.includes(target.key))
  if (present.length === 0) return
  const fileDir = dirname(file)
  const relFile = displayPath(paths, file)
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const lineTargets = present.filter(target => line.includes(target.key))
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

async function findTaskReferencesBatch(
  paths: ResolvedContextPaths,
  specs: readonly ReferenceScanSpec[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, readonly ExternalTaskReference[]>> {
  signal?.throwIfAborted()
  if (specs.length === 0) return new Map()
  const { results, skipDirs, targets } = prepareReferenceScan(paths, specs)
  const files: string[] = []
  await collectMarkdownFiles(paths.rootDir, paths.rootDir, skipDirs, EMPTY_GITIGNORE_RULES, files, signal)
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

function activeReferenceSpec(paths: ResolvedContextPaths, taskName: string): ReferenceScanSpec {
  const excludePrefixes = computeArchiveExclusionPrefixes(paths)
  return {
    key: taskName,
    targetAbs: resolve(paths.contextDirAbs, taskName),
    ...(paths.insideRoot ? { sourceRef: `${paths.contextRef}/${taskName}`, excludePrefixes } : {}),
  }
}

function assessPlaceholderTask(
  contextDirAbs: string,
  absTaskDir: string,
  externalReferences: readonly ExternalTaskReference[],
  ignoreScratch = false,
): PlaceholderAssessment {
  const { extraFiles, extraFilesTruncated } = collectPlaceholderExtraFiles(absTaskDir, ignoreScratch)
  const readmePath = join(absTaskDir, TEMPLATE_FILE_NAME)
  return evaluatePlaceholderContent({
    readmeText: isRegularFile(readmePath) ? readFileSync(readmePath, 'utf8') : '',
    templateText: readRecordTemplate(contextDirAbs),
    extraFiles,
    extraFilesTruncated,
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
  readonly establish?: boolean
  readonly forcePlaceholder?: boolean
  readonly dryRun?: boolean
}

function promotePlaceholderInDir(absDir: string): void {
  const markerAbs = join(absDir, PLACEHOLDER_MARKER)
  if (existsSync(markerAbs)) rmSync(markerAbs, { force: true })
  const readmeAbs = join(absDir, TEMPLATE_FILE_NAME)
  if (isRegularFile(readmeAbs)) {
    const promoted = promoteRecordReadmeStatus(readFileSync(readmeAbs, 'utf8'))
    if (promoted.updated) writeFileSync(readmeAbs, promoted.text, 'utf8')
  }
}

function prepareArchive(paths: ResolvedContextPaths, params: ArchiveParams): ArchivePreparation {
  if (params.establish && params.forcePlaceholder) {
    throw new ContextContinuationError('invalid-input', 'Cannot combine establish and forcePlaceholder on archive.')
  }
  const { name, year, absDir } = resolveRecordTarget(paths, params.task, 'active-slot')
  const sourceRel = displayPath(paths, absDir)

  if (!existsSync(absDir) || !lstatSync(absDir).isDirectory()) {
    const already = findExistingArchive(paths, year, name)
    throw new ContextContinuationError('not-found', `Task directory does not exist: ${sourceRel}${already ? ` (already archived at ${already})` : ''}`)
  }
  requireRecordReadme(absDir, sourceRel)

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
  assertRecordLocation(prep.absDir, join(paths.canonicalContextDirAbs, prep.name))
  assertRecordLocation(prep.scratchDir, join(paths.canonicalContextDirAbs, prep.name, SCRATCH_DIR_NAME))
  requireRecordReadme(prep.absDir, prep.sourceRel)
  const hasPlaceholder = existsSync(join(prep.absDir, PLACEHOLDER_MARKER))
  const establishedPlaceholder = Boolean(hasPlaceholder && params.establish)
  const bucket: ArchiveBucket = hasPlaceholder && !params.establish ? 'deadbeef' : 'formal'
  let forcedPlaceholder = false

  if (hasPlaceholder && !params.establish) {
    const assessment = assessPlaceholderTask(paths.contextDirAbs, prep.absDir, externalReferences, Boolean(params.dropScratch))
    if (!assessment.looksLikePlaceholder) {
      if (!params.forcePlaceholder) {
        const details = assessment.reasons.map(reason => `  - ${reason}`).join('\n')
        throw new ContextContinuationError(
          'placeholder-established',
          [
            `Refusing to route ${prep.sourceRel} to ${paths.archiveBaseRef}/${DEADBEEF_ARCHIVE_DIR}/ because it looks established:`,
            details,
            `Pass establish: true (--establish) to promote and archive as a formal record, or forcePlaceholder: true (--force-placeholder) to route into ${DEADBEEF_ARCHIVE_DIR}/.`,
          ].join('\n'),
        )
      }
      forcedPlaceholder = true
    }
  }

  const destBucket = bucket === 'deadbeef' ? DEADBEEF_ARCHIVE_DIR : prep.year
  const absDest = resolve(paths.archiveBaseAbs, destBucket, prep.name)
  assertRecordLocation(dirname(absDest), join(paths.canonicalArchiveBaseAbs, destBucket))
  if (existsSync(absDest)) {
    throw new ContextContinuationError('already-exists', `Archive destination already exists: ${displayPath(paths, absDest)}`)
  }

  let droppedScratchEntries: readonly string[] = prep.scratchEntries
  if (!params.dryRun) {
    if (params.dropScratch) {
      if (existsSync(prep.scratchDir)) {
        droppedScratchEntries = readdirSync(prep.scratchDir).sort()
        rmSync(prep.scratchDir, { recursive: true, force: true })
      }
    } else if (existsSync(prep.scratchDir)) {
      try {
        rmdirSync(prep.scratchDir)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOTEMPTY' || code === 'EEXIST') {
          const currentEntries = existsSync(prep.scratchDir) ? readdirSync(prep.scratchDir).sort() : []
          throw new ContextContinuationError(
            'scratch-not-empty',
            `Non-empty ${SCRATCH_DIR_NAME}/ in ${prep.sourceRel} (${currentEntries.length} entries: ${previewList(currentEntries)}). Re-run with dropScratch / --drop-scratch.`,
          )
        }
        throw error
      }
      droppedScratchEntries = []
    }
    if (establishedPlaceholder) promotePlaceholderInDir(prep.absDir)
    mkdirSync(dirname(absDest), { recursive: true })
    moveDirectoryAtomic(prep.absDir, absDest)
  }

  return {
    name: prep.name,
    source: prep.sourceRel,
    destination: displayPath(paths, absDest),
    bucket,
    establishedPlaceholder,
    forcedPlaceholder,
    droppedScratchEntries,
    externalReferences,
    dryRun: Boolean(params.dryRun),
  }
}

/** Atomically archive an active record directory into `<archiveBase>/<year|deadbeef>/<name>`. */
export async function archiveRecord(
  paths: ResolvedContextPaths,
  params: ArchiveParams,
  signal?: AbortSignal,
): Promise<ArchiveTaskResult> {
  signal?.throwIfAborted()
  const prep = prepareArchive(paths, params)
  const externalReferences = (await findTaskReferencesBatch(paths, [activeReferenceSpec(paths, prep.name)], signal)).get(prep.name) ?? []
  signal?.throwIfAborted()
  return finalizeArchive(paths, prep, externalReferences, params)
}

function assertRestoreDestinationFree(paths: ResolvedContextPaths, name: string, destAbs: string): void {
  if (existsSync(destAbs)) {
    throw new ContextContinuationError('already-exists', `Active task directory already exists: ${displayPath(paths, destAbs)}`)
  }
  const parsed = parseRecordName(name)
  if (parsed !== undefined) {
    const activeSameSlug = findActiveMatchesBySlug(paths, parsed.slug)
    if (activeSameSlug.length > 0) {
      const existing = activeSameSlug
        .map(item => displayPath(paths, resolve(paths.contextDirAbs, item.name)))
        .join(', ')
      throw new ContextContinuationError(
        'already-exists',
        `Active task with slug "${parsed.slug}" already exists at ${existing}. Archive it first.`,
      )
    }
  }
}

/** Atomically restore an archived record directory (`<year>/` or `deadbeef/`) into `<contextDir>/`. */
export async function restoreRecord(
  paths: ResolvedContextPaths,
  params: { readonly task: string; readonly establish?: boolean; readonly dryRun?: boolean },
  signal?: AbortSignal,
): Promise<RestoreTaskResult> {
  signal?.throwIfAborted()
  const located = resolveRecordTarget(paths, params.task, 'archived-slot')
  const sourceRel = displayPath(paths, located.absDir)
  requireRecordReadme(located.absDir, sourceRel)
  const destAbs = resolve(paths.contextDirAbs, located.name)
  assertRestoreDestinationFree(paths, located.name, destAbs)

  const externalReferences = (await findTaskReferencesBatch(paths, [{
    key: located.name,
    targetAbs: located.absDir,
    sourceRef: sourceRel,
  }], signal)).get(located.name) ?? []
  signal?.throwIfAborted()

  const bucket = located.bucket === 'deadbeef' ? DEADBEEF_ARCHIVE_DIR : located.year
  assertRecordLocation(located.absDir, join(paths.canonicalArchiveBaseAbs, bucket, located.name))
  assertRecordLocation(destAbs, join(paths.canonicalContextDirAbs, located.name))
  requireRecordReadme(located.absDir, sourceRel)
  assertRestoreDestinationFree(paths, located.name, destAbs)
  const establishedPlaceholder = Boolean(params.establish && existsSync(join(located.absDir, PLACEHOLDER_MARKER)))
  if (!params.dryRun) {
    mkdirSync(paths.contextDirAbs, { recursive: true })
    moveDirectoryAtomic(located.absDir, destAbs)
    if (params.establish) promotePlaceholderInDir(destAbs)
  }

  return {
    name: located.name,
    source: sourceRel,
    destination: displayPath(paths, destAbs),
    bucket: located.bucket,
    establishedPlaceholder,
    externalReferences,
    dryRun: Boolean(params.dryRun),
  }
}

interface AuditCandidates {
  readonly duplicates: { readonly name: string; readonly taskDir: string; readonly archiveDir: string }[]
  readonly nonEmptyScratch: { readonly name: string; readonly scratchDir: string; readonly entries: readonly string[] }[]
  readonly placeholderDirs: { readonly name: string; readonly taskAbs: string; readonly taskRel: string }[]
}

function collectAuditCandidates(paths: ResolvedContextPaths): AuditCandidates {
  const archivedByName = new Map(scanArchivedDirs(paths, { includeDeadbeef: true }).map(entry => [entry.name, entry.archiveDir]))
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
export async function auditRecords(
  paths: ResolvedContextPaths,
  signal?: AbortSignal,
): Promise<AuditReport> {
  signal?.throwIfAborted()
  const candidates = collectAuditCandidates(paths)
  const refsByTask = await findTaskReferencesBatch(
    paths,
    candidates.placeholderDirs.map(item => activeReferenceSpec(paths, item.name)),
    signal,
  )
  signal?.throwIfAborted()
  return finalizeAudit(paths, candidates, refsByTask)
}

function verifyContextTargetPath(
  paths: ResolvedContextPaths,
  rawInput: string,
  explicitDir: boolean,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly code: 'invalid-input' | 'outside-context' | 'not-a-directory'; readonly message: string } {
  if (rawInput.trim() === '') return { ok: false, code: 'invalid-input', message: 'Context path cannot be empty.' }
  const candidate = isAbsoluteAny(rawInput) ? resolve(rawInput) : resolve(paths.rootDir, rawInput)
  const canonicalCandidate = canonicalizeNearest(candidate)
  if (!isInsidePath(paths.canonicalContextDirAbs, canonicalCandidate)) {
    return { ok: false, code: 'outside-context', message: `Path is outside context directory (${paths.contextRef}/): ${rawInput}` }
  }
  const stat = existsSync(canonicalCandidate) ? statSync(canonicalCandidate) : undefined
  if (explicitDir && stat !== undefined && !stat.isDirectory()) {
    return { ok: false, code: 'not-a-directory', message: `Path is not a directory: ${rawInput}` }
  }
  const isDirectory = explicitDir || (stat?.isDirectory() ?? false)
  const rel = toPosix(relative(paths.canonicalContextDirAbs, canonicalCandidate))
  return { ok: true, path: `${toPosix(paths.contextDirAbs)}/${rel}${isDirectory ? '/' : ''}` }
}

function normalizeNodeTargetForMatch(paths: ResolvedContextPaths, rawInput: string): string {
  const checked = verifyContextTargetPath(paths, rawInput, rawInput.endsWith('/') || rawInput.endsWith('\\'))
  if (!checked.ok) throw new ContextContinuationError(checked.code, checked.message)
  return checked.path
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
    const checked = verifyContextTargetPath(paths, target.path, target.kind === 'directory')
    if (checked.ok) verifiedPaths.push(checked.path)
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
      const located = resolveRecordTarget(paths, source.task, 'handoff')
      targets = matchContextTargets({
        targetPaths: [`${toPosix(located.absDir)}/`],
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
