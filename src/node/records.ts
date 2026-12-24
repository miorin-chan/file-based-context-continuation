/**
 * Node.js filesystem lifecycle for dated record directories under any
 * configured context directory (`tasks/` by default), plus safe handoff reading.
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
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_CONTEXT_DIR,
  validateContextDir,
} from '../core/config.js'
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
  extractContextFiles,
  matchContextFilePaths,
  parseMarkdownPathTarget,
  scanMarkdownLinkDestinations,
  type MatchedContextFile,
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

/** Maximum UTF-8 file size returned when embedding context file contents. */
export const MAX_CONTEXT_FILE_BYTES = 256 * 1024

const YEAR_PATTERN = /^\d{4}$/
const SLUG_TOKEN_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const MD_FILE_PATTERN = /\.(?:md|markdown)$/i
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
  readonly files?: readonly string[]
  readonly openingTemplate?: string
  readonly hasOpeningOverride?: boolean
  readonly locale?: string
  readonly includeContents?: boolean
}

/** One embedded context file returned with `includeContents: true`. */
export interface HandoffFileContent {
  readonly file: MatchedContextFile
  readonly uri: string
  readonly mimeType: string
  readonly text: string
}

/** Output returned by {@link resolveHandoffTarget}. */
export interface HandoffTargetResult extends HandoffPayload {
  readonly fileContents?: readonly HandoffFileContent[]
}

/** Output returned by {@link readContextFile}. */
export interface ReadContextFileResult {
  readonly uri: string
  readonly path: string
  readonly mimeType: string
  readonly text: string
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
    throw new Error(`Invalid context directory "${rawDir}": ${checked.reason}`)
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
      throw new Error(`Invalid archive directory "${options.archiveRootDir}": ${checkedArchive.reason}`)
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

function mimeTypeForPath(filePath: string): string {
  return MD_FILE_PATTERN.test(filePath) ? 'text/markdown' : 'text/plain'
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
    throw new Error(`Task template is missing: ${displayPath(paths, templateAbs)}`)
  }

  const absTaskDir = resolve(paths.contextDirAbs, name)
  if (existsSync(absTaskDir)) {
    throw new Error(`Task directory already exists: ${displayPath(paths, absTaskDir)}. Reuse it or choose another slug.`)
  }

  for (const absArchiveDir of [
    resolve(paths.archiveBaseAbs, year, name),
    resolve(paths.archiveBaseAbs, DEADBEEF_ARCHIVE_DIR, name),
  ]) {
    if (existsSync(absArchiveDir)) {
      throw new Error(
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

function listArchivedBySlug(paths: ResolvedContextPaths, slug: string): string[] {
  const hits: string[] = []
  for (const bucketEntry of readSortedDir(paths.archiveBaseAbs)) {
    if (!bucketEntry.isDirectory()) continue
    if (!YEAR_PATTERN.test(bucketEntry.name) && bucketEntry.name !== DEADBEEF_ARCHIVE_DIR) continue
    for (const taskEntry of readSortedDir(join(paths.archiveBaseAbs, bucketEntry.name))) {
      if (!taskEntry.isDirectory()) continue
      if (parseRecordName(taskEntry.name)?.slug === slug) {
        hits.push(displayPath(paths, join(paths.archiveBaseAbs, bucketEntry.name, taskEntry.name)))
      }
    }
  }
  return hits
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
  if (trimmed === '') throw new Error('Task identifier cannot be empty.')

  const isExplicitPath = isAbsoluteAny(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed === '.'
    || trimmed === '..'

  if (!isExplicitPath) {
    if (RESERVED_RECORD_DIRS.has(trimmed)) {
      throw new Error(`Cannot archive reserved directory: ${paths.contextRef}/${trimmed}`)
    }
    const parsed = parseRecordName(trimmed)
    if (parsed !== undefined) {
      return { name: parsed.name, year: parsed.year, absDir: resolve(paths.contextDirAbs, parsed.name) }
    }
    if (/^\d{4}-\d{2}-\d{2}-/.test(trimmed)) {
      throw new Error(`Task directory name must match YYYY-MM-DD-<kebab-case>: ${trimmed}`)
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
        throw new Error(`Ambiguous task slug "${trimmed}": matches ${activeMatches.map(item => item.name).join(', ')}`)
      }
      const archivedMatches = listArchivedBySlug(paths, trimmed)
      if (archivedMatches.length === 1) {
        throw new Error(`Task directory does not exist under ${paths.contextRef}/ for slug "${trimmed}" (already archived at ${archivedMatches[0]})`)
      }
    }
    throw new Error(`Task directory name must match YYYY-MM-DD-<kebab-case> or an active slug: ${trimmed}`)
  }

  const candidate = isAbsoluteAny(trimmed) ? resolve(trimmed) : resolve(paths.rootDir, trimmed)
  const lexicalRel = relative(paths.contextDirAbs, candidate)
  const canonicalCandidate = canonicalizeNearest(candidate)
  const canonicalRel = relative(paths.canonicalContextDirAbs, canonicalCandidate)

  const useLexical = lexicalRel !== '' && !lexicalRel.startsWith('..') && !isAbsolute(lexicalRel)
  const rel = useLexical ? lexicalRel : canonicalRel
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep) || rel.includes('/')) {
    throw new Error(`Task path must be a direct subdirectory of ${paths.contextRef}/: ${taskInput}`)
  }
  if (RESERVED_RECORD_DIRS.has(rel)) {
    throw new Error(`Cannot archive reserved directory: ${paths.contextRef}/${rel}`)
  }
  const parsed = parseRecordName(rel)
  if (parsed === undefined) {
    throw new Error(`Task directory name must match YYYY-MM-DD-<kebab-case>: ${rel}`)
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
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Error(`Task directory does not exist: ${sourceRel}`)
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

function collectMarkdownFiles(dir: string, skipDirs: ReadonlySet<string>, out: string[]): void {
  for (const entry of readSortedDir(dir)) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    const resolvedFull = resolve(full)
    const canonicalFull = canonicalizeNearest(resolvedFull)
    if (entry.isDirectory()) {
      if (skipDirs.has(resolvedFull) || skipDirs.has(canonicalFull)) continue
      if (!SKIP_SCAN_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        collectMarkdownFiles(full, skipDirs, out)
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

/**
 * Find incoming Markdown references to `<contextDir>/<taskName>` across `rootDir`,
 * detecting both direct path occurrences and relative/`file://` Markdown links.
 */
export function findTaskReferences(
  rootDir: string,
  contextDir: string,
  taskName: string,
): readonly ExternalTaskReference[]
export function findTaskReferences(
  options: FindReferencesOptions,
): readonly ExternalTaskReference[]
export function findTaskReferences(
  rootOrOptions: string | FindReferencesOptions,
  contextDirArg?: string,
  taskNameArg?: string,
): readonly ExternalTaskReference[] {
  const opts: FindReferencesOptions = typeof rootOrOptions === 'string'
    ? { rootDir: rootOrOptions, contextDir: contextDirArg, taskName: taskNameArg! }
    : rootOrOptions
  const paths = resolveContextPaths(opts)
  const taskName = opts.taskName
  const targetAbs = resolve(paths.contextDirAbs, taskName)
  const canonicalTargetAbs = canonicalizeNearest(targetAbs)

  const skipDirs = new Set<string>([
    paths.contextDirAbs,
    paths.canonicalContextDirAbs,
    paths.archiveBaseAbs,
    paths.canonicalArchiveBaseAbs,
    resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR),
    canonicalizeNearest(resolve(paths.rootDir, DEFAULT_ARCHIVE_DIR)),
  ])

  const files: string[] = []
  collectMarkdownFiles(paths.rootDir, skipDirs, files)

  const archivePrefixes = computeArchiveExclusionPrefixes(paths)
  const directPatterns: RegExp[] = []
  if (paths.insideRoot) {
    const excludeAlt = archivePrefixes.map(escapeRegExp).join('|')
    const relNeedle = `${paths.contextRef}/${taskName}`
    directPatterns.push(
      new RegExp(`(?<![a-zA-Z0-9_-]|${excludeAlt})${escapeRegExp(relNeedle)}(?![a-zA-Z0-9_-])`),
    )
  }
  const absNeedles = new Set<string>([
    `${toPosix(paths.contextDirAbs)}/${taskName}`,
    `${toPosix(paths.canonicalContextDirAbs)}/${taskName}`,
  ])
  for (const needle of absNeedles) {
    directPatterns.push(new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegExp(needle)}(?![a-zA-Z0-9_-])`))
  }

  const references: ExternalTaskReference[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes(taskName)) continue
    const fileDir = dirname(file)
    const relFile = displayPath(paths, file)
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (!line.includes(taskName)) continue
      let matched = directPatterns.some(pattern => pattern.test(line))
      if (!matched) {
        for (const rawDest of lineDestinations(line)) {
          const target = parseMarkdownPathTarget(rawDest)
          if (target === undefined) continue
          const resolvedDest = isAbsoluteAny(target.path)
            ? resolve(target.path)
            : resolve(fileDir, target.path)
          if (matchesTargetTaskDir(resolvedDest, targetAbs, canonicalTargetAbs)) {
            matched = true
            break
          }
        }
      }
      if (matched) {
        references.push({ file: relFile, line: i + 1 })
      }
    }
  }
  return references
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

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    const already = findExistingArchive(paths, year, name)
    throw new Error(`Task directory does not exist: ${sourceRel}${already ? ` (already archived at ${already})` : ''}`)
  }
  if (!existsSync(join(absDir, TEMPLATE_FILE_NAME))) {
    throw new Error(`Task directory is missing ${TEMPLATE_FILE_NAME}: ${sourceRel}`)
  }

  const scratchDir = join(absDir, SCRATCH_DIR_NAME)
  let scratchEntries: string[] = []
  if (existsSync(scratchDir)) {
    if (!statSync(scratchDir).isDirectory()) {
      throw new Error(`Expected ${SCRATCH_DIR_NAME} to be a directory: ${displayPath(paths, scratchDir)}`)
    }
    scratchEntries = readdirSync(scratchDir).sort()
    if (scratchEntries.length > 0 && !options.dropScratch) {
      throw new Error(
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
        throw new Error(
          [
            `Refusing to route ${sourceRel} to ${paths.archiveBaseRef}/${DEADBEEF_ARCHIVE_DIR}/ because it looks established:`,
            details,
            `Remove ${sourceRel}/${PLACEHOLDER_MARKER} to archive normally, or pass forcePlaceholder / --longer-than-usual-deadbeef.`,
          ].join('\n'),
        )
      }
      forcedPlaceholder = true
    }
  }

  const destBucket = bucket === 'deadbeef' ? DEADBEEF_ARCHIVE_DIR : year
  const absDest = resolve(paths.archiveBaseAbs, destBucket, name)
  if (existsSync(absDest)) {
    throw new Error(`Archive destination already exists: ${displayPath(paths, absDest)}`)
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
  const archivedByName = new Map<string, string>()
  for (const bucketEntry of readSortedDir(paths.archiveBaseAbs)) {
    if (!bucketEntry.isDirectory()) continue
    if (!YEAR_PATTERN.test(bucketEntry.name) && bucketEntry.name !== DEADBEEF_ARCHIVE_DIR) continue
    for (const taskEntry of readSortedDir(join(paths.archiveBaseAbs, bucketEntry.name))) {
      if (taskEntry.isDirectory()) {
        archivedByName.set(
          taskEntry.name,
          displayPath(paths, join(paths.archiveBaseAbs, bucketEntry.name, taskEntry.name)),
        )
      }
    }
  }

  const duplicates: { name: string; taskDir: string; archiveDir: string }[] = []
  const nonEmptyScratch: { name: string; scratchDir: string; entries: string[] }[] = []
  const placeholders: PlaceholderEntry[] = []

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
      const refs = findTaskReferences({
        rootDir: paths.rootDir,
        contextDir: paths.contextDir,
        archiveRootDir: options.archiveRootDir,
        taskName: entry.name,
      })
      const assessment = assessPlaceholderTask(paths.contextDirAbs, taskAbs, refs)
      placeholders.push({ name: entry.name, taskDir: taskRel, assessment })
    }
  }

  return { duplicates, nonEmptyScratch, placeholders }
}

function realPathInsideContextDir(contextDirAbs: string, targetAbs: string): string {
  if (!existsSync(contextDirAbs)) {
    throw new Error(`Context directory does not exist: ${contextDirAbs}`)
  }
  if (!existsSync(targetAbs)) {
    throw new Error(`Context file does not exist: ${targetAbs}`)
  }
  const realRoot = realpathSync(contextDirAbs)
  const realFile = realpathSync(targetAbs)
  if (!isInsidePath(realRoot, realFile)) {
    throw new Error(`Refusing path outside context directory (${contextDirAbs}): ${targetAbs}`)
  }
  const info = lstatSync(realFile)
  if (!info.isFile()) {
    throw new Error(`Context target is not a regular file: ${targetAbs}`)
  }
  return realFile
}

function readBoundedUtf8(filePath: string, maxBytes: number): string {
  const size = statSync(filePath).size
  if (size > maxBytes) {
    throw new Error(`Context file exceeds ${maxBytes} bytes (${size} bytes): ${filePath}`)
  }
  return readFileSync(filePath, 'utf8')
}

/** Safely read a file strictly inside `contextDir` by `file://` URI or path. */
export function readContextFile(options: {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly uriOrPath: string
  readonly maxBytes?: number
}): ReadContextFileResult {
  const paths = resolveContextPaths(options)
  const trimmed = options.uriOrPath.trim()
  if (trimmed === '') throw new Error('Context file path or URI cannot be empty.')
  const rawPath = /^file:\/\//i.test(trimmed) ? fileURLToPath(trimmed) : trimmed
  const targetAbs = isAbsoluteAny(rawPath) ? resolve(rawPath) : resolve(paths.rootDir, rawPath)
  const realFile = realPathInsideContextDir(paths.contextDirAbs, targetAbs)
  const text = readBoundedUtf8(realFile, options.maxBytes ?? MAX_CONTEXT_FILE_BYTES)
  return {
    uri: pathToFileURL(realFile).href,
    path: toPosix(realFile),
    mimeType: mimeTypeForPath(realFile),
    text,
  }
}

function locateTaskSummary(paths: ResolvedContextPaths, taskQuery: string): TaskRecordSummary {
  const records = listTaskRecords({ rootDir: paths.rootDir, contextDir: paths.contextDir })
  const trimmed = taskQuery.trim()
  const exact = records.find(record => record.name === trimmed || record.taskDir === toPosix(trimmed))
  if (exact !== undefined) return exact
  const byAbs = isAbsoluteAny(trimmed)
    ? records.find(record => {
      const recAbs = isAbsoluteAny(record.taskDir) ? resolve(record.taskDir) : resolve(paths.rootDir, record.taskDir)
      return recAbs === resolve(trimmed) || canonicalizeNearest(recAbs) === canonicalizeNearest(trimmed)
    })
    : undefined
  if (byAbs !== undefined) return byAbs
  const bySlug = records.filter(record => parseRecordName(record.name)?.slug === trimmed)
  if (bySlug.length === 1) return bySlug[0]!
  if (bySlug.length > 1) {
    throw new Error(`Ambiguous task slug "${trimmed}": matches ${bySlug.map(r => r.name).join(', ')}`)
  }
  throw new Error(`Active task record not found under ${paths.contextRef}/: ${trimmed}`)
}

function matchPathsWithCanonicalFallback(
  paths: ResolvedContextPaths,
  absPaths: readonly string[],
): readonly MatchedContextFile[] {
  const direct = matchContextFilePaths({
    filePaths: absPaths.map(toPosix),
    contextDir: paths.contextDir,
    cwd: paths.rootDir,
  })
  if (direct.length === absPaths.length) return direct
  return matchContextFilePaths({
    filePaths: absPaths.map(abs => toPosix(canonicalizeNearest(abs))),
    contextDir: toPosix(paths.canonicalContextDirAbs),
    cwd: paths.canonicalRootDir,
  })
}

/** Resolve matched context files from Markdown, an active record directory, or explicit paths. */
export function resolveHandoffTarget(options: HandoffTargetOptions): HandoffTargetResult {
  const paths = resolveContextPaths(options)
  const sources = [
    options.markdown !== undefined ? 'markdown' : undefined,
    options.task !== undefined ? 'task' : undefined,
    options.files !== undefined ? 'files' : undefined,
  ].filter(Boolean)
  if (sources.length !== 1) {
    throw new Error('Specify exactly one of markdown, task, or files.')
  }

  let files: readonly MatchedContextFile[]
  if (options.markdown !== undefined) {
    files = extractContextFiles({
      markdown: options.markdown,
      contextDir: paths.contextDir,
      cwd: paths.rootDir,
    })
  } else if (options.task !== undefined) {
    const record = locateTaskSummary(paths, options.task)
    const absFiles = record.files.map(rel => join(paths.contextDirAbs, record.name, rel))
    files = matchPathsWithCanonicalFallback(paths, absFiles)
  } else {
    const requested = options.files ?? []
    const absPaths: string[] = []
    for (const raw of requested) {
      const candidate = isAbsoluteAny(raw) ? resolve(raw) : resolve(paths.rootDir, raw)
      const matched = matchPathsWithCanonicalFallback(paths, [candidate])
      if (matched.length === 0) {
        throw new Error(`File path is outside context directory (${paths.contextRef}/): ${raw}`)
      }
      absPaths.push(candidate)
    }
    files = matchPathsWithCanonicalFallback(paths, absPaths)
  }

  const payload = composeHandoffPayload({
    files,
    contextDir: paths.contextDir,
    openingTemplate: options.openingTemplate,
    hasOpeningOverride: options.hasOpeningOverride,
    locale: options.locale,
  })

  if (!options.includeContents) return payload

  const fileContents: HandoffFileContent[] = files.map((file) => {
    const realFile = realPathInsideContextDir(paths.contextDirAbs, file.path)
    return {
      file,
      uri: pathToFileURL(realFile).href,
      mimeType: mimeTypeForPath(realFile),
      text: readBoundedUtf8(realFile, MAX_CONTEXT_FILE_BYTES),
    }
  })

  return { ...payload, fileContents }
}
