/**
 * Node.js filesystem lifecycle for dated task records under a configured
 * context directory (`tasks/` by default), plus safe handoff target reading.
 *
 * Backward-compatible with `tasks/_template/README.md`, `archive/tasks/<year>/`,
 * and optional `.deadbeef` placeholder routing.
 */

import {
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
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_CONTEXT_DIR,
  validateContextDir,
} from '../core/config.js'
import { composeHandoffPayload, type HandoffPayload } from '../core/handoff.js'
import { extractContextFiles, type MatchedContextFile } from '../core/links.js'

/** Empty marker file flagging an unestablished placeholder task directory. */
export const PLACEHOLDER_MARKER = '.deadbeef'

/** Subdirectory inside the archive bucket holding discarded placeholders. */
export const DEADBEEF_ARCHIVE_DIR = 'deadbeef'

/** Default workspace-relative archive root. */
export const DEFAULT_ARCHIVE_DIR = 'archive'

/** Maximum UTF-8 file size returned when embedding context file contents. */
export const MAX_CONTEXT_FILE_BYTES = 256 * 1024

/** Tolerate brief initial notes before blocking automatic `deadbeef/` routing. */
export const PLACEHOLDER_LIMITS = {
  maxSubstantiveLines: 6,
  maxSubstantiveChars: 240,
} as const

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const DATED_PREFIX_PATTERN = /^(\d{4}-\d{2}-\d{2})-(.*)$/
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const TASK_NAME_PATTERN = /^(\d{4})-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*$/
const YEAR_PATTERN = /^\d{4}$/
const MD_FILE_PATTERN = /\.(?:md|markdown)$/i
const METADATA_LINE_PATTERN = /^-\s*(?:状态|Status|开始日期|Started|相关会话(?:\/负责人)?|项目设计入口(?:（[^）]*）)?)[：:]/
const CHECKED_BOX_PATTERN = /^-\s*\[[xX]\]/
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', '.pnpm-store', 'raw', 'snapshots'])

interface ResolvedContextPaths {
  readonly rootDir: string
  readonly contextDir: string
  readonly contextDirAbs: string
  readonly contextRef: string
  readonly archiveBaseAbs: string
  readonly archiveBaseRef: string
}

/** One incoming reference from another Markdown document to a task directory. */
export interface ExternalTaskReference {
  readonly file: string
  readonly line: number
}

/** Placeholder classification outcome for a directory holding `.deadbeef`. */
export interface PlaceholderAssessment {
  readonly looksLikePlaceholder: boolean
  readonly substantiveLines: number
  readonly substantiveChars: number
  readonly completedCheckboxes: number
  readonly extraFiles: readonly string[]
  readonly reasons: readonly string[]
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

/** Active task record summary returned by {@link listTaskRecords}. */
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
  readonly dryRun?: boolean
}

/** Output returned by {@link archiveTaskRecord}. */
export interface ArchiveTaskResult {
  readonly name: string
  readonly source: string
  readonly destination: string
  readonly bucket: 'formal' | 'deadbeef'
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

function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function displayPath(rootDir: string, absPath: string): string {
  const rel = relative(rootDir, absPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? toPosix(rel) : toPosix(absPath)
}

function resolveContextPaths(options: {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
}): ResolvedContextPaths {
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const rawDir = options.contextDir ?? DEFAULT_CONTEXT_DIR
  const checked = validateContextDir(rawDir)
  if (!checked.ok) {
    throw new Error(`Invalid context directory "${rawDir}": ${checked.reason}`)
  }
  const normalized = checked.normalized
  const archiveRoot = options.archiveRootDir ?? DEFAULT_ARCHIVE_DIR
  const isAbs = isAbsolute(normalized) || /^[a-zA-Z]:\//.test(normalized)
  const contextDirAbs = isAbs ? resolve(normalized) : resolve(rootDir, normalized)
  const relFromRoot = relative(rootDir, contextDirAbs)
  const insideRoot = relFromRoot !== '' && !relFromRoot.startsWith('..') && !isAbsolute(relFromRoot)
  const contextRef = insideRoot ? toPosix(relFromRoot) : normalized
  const archiveBaseAbs = insideRoot
    ? resolve(rootDir, archiveRoot, contextRef)
    : resolve(dirname(contextDirAbs), DEFAULT_ARCHIVE_DIR, basename(contextDirAbs))
  return {
    rootDir,
    contextDir: normalized,
    contextDirAbs,
    contextRef,
    archiveBaseAbs,
    archiveBaseRef: displayPath(rootDir, archiveBaseAbs),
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

/** Return the local calendar date formatted as `YYYY-MM-DD`. */
export function formatLocalDate(now: Date = new Date()): string {
  const pad = (value: number, len = 2) => String(value).padStart(len, '0')
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function validateDate(date: string): { readonly date: string; readonly year: string } {
  const match = DATE_PATTERN.exec(date)
  if (!match) throw new Error(`Date must match YYYY-MM-DD (e.g. 2026-12-24): ${date}`)
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw new Error(`Invalid calendar date: ${date}`)
  }
  return { date, year: match[1]! }
}

function validateSlug(slug: string): string {
  const dated = DATED_PREFIX_PATTERN.exec(slug)
  if (dated) {
    const rest = dated[2] || '<slug>'
    throw new Error(`Pass the slug without a YYYY-MM-DD prefix: "${slug}". Use "${rest}" with --date ${dated[1]}.`)
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid task slug "${slug}": expected ASCII kebab-case matching ^[a-z0-9][a-z0-9-]*$.`)
  }
  return slug
}

function renderDefaultTemplate(title: string, date: string, placeholder: boolean): string {
  const status = placeholder ? 'placeholder' : 'in-progress'
  return [
    `# ${title}`,
    '',
    `- Status: ${status}`,
    `- Started: ${date}`,
    '',
    '## Goal & Scope',
    '',
    '## Confirmed Decisions',
    '',
    '## Progress & Verification',
    '',
    '## Next Steps',
    '',
  ].join('\n')
}

/** Create a dated task record directory under `contextDir`, reusing `_template/README.md` when present. */
export function createTaskRecord(options: CreateTaskOptions): CreateTaskResult {
  const paths = resolveContextPaths(options)
  const slug = validateSlug(options.slug)
  const { date, year } = validateDate(options.date ?? formatLocalDate())
  const name = `${date}-${slug}`
  const placeholder = options.placeholder === true

  const absTaskDir = resolve(paths.contextDirAbs, name)
  if (existsSync(absTaskDir)) {
    throw new Error(`Task directory already exists: ${displayPath(paths.rootDir, absTaskDir)}. Reuse it or choose another slug.`)
  }

  for (const absArchiveDir of [
    resolve(paths.archiveBaseAbs, year, name),
    resolve(paths.archiveBaseAbs, DEADBEEF_ARCHIVE_DIR, name),
  ]) {
    if (existsSync(absArchiveDir)) {
      throw new Error(
        `Archived task already exists at ${displayPath(paths.rootDir, absArchiveDir)}. Choose another slug or date.`,
      )
    }
  }

  const title = options.title?.trim() || slug
  const templatePath = resolve(paths.contextDirAbs, '_template', 'README.md')
  const rendered = existsSync(templatePath) && statSync(templatePath).isFile()
    ? readFileSync(templatePath, 'utf8')
      .replace(/^# <任务名>$/m, `# ${title}`)
      .replace(/^- 状态：.+$/m, `- 状态：${placeholder ? '占位' : '进行中'}`)
      .replace(/^- 开始日期：YYYY-MM-DD$/m, `- 开始日期：${date}`)
    : renderDefaultTemplate(title, date, placeholder)

  const absReadme = join(absTaskDir, 'README.md')
  const absMarker = join(absTaskDir, PLACEHOLDER_MARKER)

  if (!options.dryRun) {
    mkdirSync(absTaskDir, { recursive: true })
    writeFileSync(absReadme, rendered, 'utf8')
    if (placeholder) writeFileSync(absMarker, '', 'utf8')
  }

  return {
    name,
    taskDir: displayPath(paths.rootDir, absTaskDir),
    readmePath: displayPath(paths.rootDir, absReadme),
    ...(placeholder ? { placeholderPath: displayPath(paths.rootDir, absMarker) } : {}),
    dryRun: Boolean(options.dryRun),
  }
}

function collectDurableFiles(taskDir: string, currentDir: string, out: string[]): void {
  for (const entry of readSortedDir(currentDir)) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    if (currentDir === taskDir && entry.name === 'scratch') continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      collectDurableFiles(taskDir, full, out)
    } else if (entry.isFile()) {
      out.push(toPosix(relative(taskDir, full)))
    }
  }
}

function parseRecordMeta(readmePath: string, fallbackTitle: string): { readonly title: string; readonly status?: string } {
  if (!existsSync(readmePath) || !statSync(readmePath).isFile()) return { title: fallbackTitle }
  const text = readFileSync(readmePath, 'utf8')
  let title = fallbackTitle
  let status: string | undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (title === fallbackTitle && line.startsWith('# ')) {
      title = line.slice(2).trim() || fallbackTitle
      continue
    }
    const statusMatch = /^-\s*(?:状态|Status)[：:]\s*(.+)$/u.exec(line)
    if (status === undefined && statusMatch !== null) {
      status = statusMatch[1]!.trim()
    }
    if (title !== fallbackTitle && status !== undefined) break
  }
  return status === undefined ? { title } : { title, status }
}

/** List active dated task records inside `contextDir`. */
export function listTaskRecords(options: {
  readonly rootDir?: string
  readonly contextDir?: string
} = {}): readonly TaskRecordSummary[] {
  const paths = resolveContextPaths(options)
  const records: TaskRecordSummary[] = []
  for (const entry of readSortedDir(paths.contextDirAbs)) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !TASK_NAME_PATTERN.test(entry.name)) continue
    const taskAbs = join(paths.contextDirAbs, entry.name)
    const files: string[] = []
    collectDurableFiles(taskAbs, taskAbs, files)
    files.sort((a, b) => {
      if (a === 'README.md') return -1
      if (b === 'README.md') return 1
      return a.localeCompare(b)
    })
    const readmeAbs = join(taskAbs, 'README.md')
    const hasReadme = existsSync(readmeAbs) && statSync(readmeAbs).isFile()
    const meta = parseRecordMeta(readmeAbs, entry.name)
    const scratchAbs = join(taskAbs, 'scratch')
    const scratchEntries = existsSync(scratchAbs) && statSync(scratchAbs).isDirectory()
      ? readdirSync(scratchAbs).length
      : 0
    records.push({
      name: entry.name,
      title: meta.title,
      ...(meta.status === undefined ? {} : { status: meta.status }),
      taskDir: displayPath(paths.rootDir, taskAbs),
      ...(hasReadme ? { readmePath: displayPath(paths.rootDir, readmeAbs) } : {}),
      files,
      hasPlaceholder: existsSync(join(taskAbs, PLACEHOLDER_MARKER)),
      scratchEntries,
    })
  }
  return records
}

function collectMarkdownFiles(dir: string, skipDirAbs: string, out: string[]): void {
  for (const entry of readSortedDir(dir)) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (resolve(full) === skipDirAbs) continue
    if (entry.isDirectory()) {
      if (!SKIP_SCAN_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        collectMarkdownFiles(full, skipDirAbs, out)
      }
    } else if (entry.isFile() && MD_FILE_PATTERN.test(entry.name)) {
      out.push(full)
    }
  }
}

/** Find incoming Markdown references to `<contextRef>/<taskName>` across `rootDir`. */
export function findTaskReferences(
  rootDir: string,
  contextRef: string,
  taskName: string,
): readonly ExternalTaskReference[] {
  const root = resolve(rootDir)
  const skipDirAbs = resolve(root, contextRef)
  const files: string[] = []
  for (const entry of readSortedDir(root)) {
    if (entry.isSymbolicLink()) continue
    const full = join(root, entry.name)
    if (entry.isFile() && /^(?:README|AGENTS)(?:\.[a-z-]+)?\.md$/i.test(entry.name)) {
      files.push(full)
    }
  }
  for (const dirName of ['research', 'tools']) {
    collectMarkdownFiles(join(root, dirName), skipDirAbs, files)
  }
  for (const container of ['plugins', 'packages']) {
    for (const sub of readSortedDir(join(root, container))) {
      if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith('.')) continue
      const subDir = join(root, container, sub.name)
      for (const entry of readSortedDir(subDir)) {
        if (entry.isSymbolicLink()) continue
        const full = join(subDir, entry.name)
        if (entry.isFile() && MD_FILE_PATTERN.test(entry.name)) files.push(full)
        else if (entry.isDirectory() && entry.name === 'docs') {
          collectMarkdownFiles(full, skipDirAbs, files)
        }
      }
    }
  }

  const needle = `${contextRef}/${taskName}`
  const pattern = new RegExp(`(?<![a-zA-Z0-9_-]|archive/)${escapeRegExp(needle)}(?![a-zA-Z0-9_-])`)
  const references: ExternalTaskReference[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes(needle)) continue
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (pattern.test(lines[i]!)) {
        references.push({ file: toPosix(relative(root, file)), line: i + 1 })
      }
    }
  }
  return references
}

function collectExtraFiles(taskDir: string, currentDir: string, out: string[]): void {
  for (const entry of readSortedDir(currentDir)) {
    if (entry.name === '.DS_Store') continue
    const full = join(currentDir, entry.name)
    const rel = toPosix(relative(taskDir, full))
    if (entry.isDirectory()) {
      if (!entry.isSymbolicLink()) collectExtraFiles(taskDir, full, out)
    } else if (rel !== 'README.md' && rel !== PLACEHOLDER_MARKER) {
      out.push(rel)
    }
  }
}

function loadTemplateLines(contextDirAbs: string): ReadonlySet<string> {
  const templatePath = resolve(contextDirAbs, '_template', 'README.md')
  if (!existsSync(templatePath) || !statSync(templatePath).isFile()) return new Set()
  return new Set(
    readFileSync(templatePath, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0),
  )
}

/** Classify whether a `.deadbeef` directory still looks like an unestablished placeholder. */
export function assessPlaceholderTask(
  contextDirAbs: string,
  absTaskDir: string,
  externalReferences: readonly ExternalTaskReference[] = [],
): PlaceholderAssessment {
  const extraFiles: string[] = []
  collectExtraFiles(absTaskDir, absTaskDir, extraFiles)

  const templateLines = loadTemplateLines(contextDirAbs)
  const readmePath = join(absTaskDir, 'README.md')
  const readmeText = existsSync(readmePath) && statSync(readmePath).isFile()
    ? readFileSync(readmePath, 'utf8')
    : ''

  let seenHeading = false
  let substantiveLines = 0
  let substantiveChars = 0
  let completedCheckboxes = 0

  for (const rawLine of readmeText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    if (!seenHeading && line.startsWith('# ')) {
      seenHeading = true
      continue
    }
    if (CHECKED_BOX_PATTERN.test(line)) {
      completedCheckboxes += 1
      substantiveLines += 1
      substantiveChars += line.length
      continue
    }
    if (METADATA_LINE_PATTERN.test(line) || templateLines.has(line)) continue
    substantiveLines += 1
    substantiveChars += line.length
  }

  const reasons: string[] = []
  if (extraFiles.length > 0) {
    reasons.push(`extra files present (${extraFiles.length}: ${previewList(extraFiles)})`)
  }
  if (completedCheckboxes > 0) {
    reasons.push(`README.md has ${completedCheckboxes} checked item(s)`)
  }
  if (
    substantiveLines > PLACEHOLDER_LIMITS.maxSubstantiveLines
    || substantiveChars > PLACEHOLDER_LIMITS.maxSubstantiveChars
  ) {
    reasons.push(
      `README.md has ${substantiveLines} substantive line(s) / ${substantiveChars} char(s) beyond template (limit: ${PLACEHOLDER_LIMITS.maxSubstantiveLines} lines, ${PLACEHOLDER_LIMITS.maxSubstantiveChars} chars)`,
    )
  }
  if (externalReferences.length > 0) {
    const preview = externalReferences.slice(0, 3).map(ref => `${ref.file}:${ref.line}`).join(', ')
    const suffix = externalReferences.length > 3 ? `, +${externalReferences.length - 3} more` : ''
    reasons.push(`external references exist (${preview}${suffix})`)
  }

  return {
    looksLikePlaceholder: reasons.length === 0,
    substantiveLines,
    substantiveChars,
    completedCheckboxes,
    extraFiles,
    reasons,
  }
}

function resolveTaskDirInput(paths: ResolvedContextPaths, taskInput: string): { readonly name: string; readonly absDir: string } {
  const trimmed = taskInput.trim()
  if (trimmed === '') throw new Error('Task identifier cannot be empty.')
  const candidate = isAbsolute(trimmed)
    ? resolve(trimmed)
    : TASK_NAME_PATTERN.test(trimmed)
      ? resolve(paths.contextDirAbs, trimmed)
      : resolve(paths.rootDir, trimmed)
  const rel = relative(paths.contextDirAbs, candidate)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep) || rel.includes('/')) {
    throw new Error(`Task path must be a direct subdirectory of ${paths.contextRef}/: ${taskInput}`)
  }
  const match = TASK_NAME_PATTERN.exec(rel)
  if (!match) {
    throw new Error(`Task directory name must match YYYY-MM-DD-<kebab-case>: ${rel}`)
  }
  return { name: rel, absDir: candidate }
}

function findExistingArchive(paths: ResolvedContextPaths, year: string, name: string): string | undefined {
  for (const bucket of [year, DEADBEEF_ARCHIVE_DIR]) {
    const abs = resolve(paths.archiveBaseAbs, bucket, name)
    if (existsSync(abs)) return displayPath(paths.rootDir, abs)
  }
  return undefined
}

/** Atomically archive an active task directory into `<archiveBase>/<year|deadbeef>/<name>`. */
export function archiveTaskRecord(options: ArchiveTaskOptions): ArchiveTaskResult {
  const paths = resolveContextPaths(options)
  const { name, absDir } = resolveTaskDirInput(paths, options.task)
  const year = TASK_NAME_PATTERN.exec(name)![1]!
  const sourceRel = displayPath(paths.rootDir, absDir)

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    const already = findExistingArchive(paths, year, name)
    throw new Error(`Task directory does not exist: ${sourceRel}${already ? ` (already archived at ${already})` : ''}`)
  }
  if (!existsSync(join(absDir, 'README.md'))) {
    throw new Error(`Task directory is missing README.md: ${sourceRel}`)
  }

  const scratchDir = join(absDir, 'scratch')
  let scratchEntries: string[] = []
  if (existsSync(scratchDir)) {
    if (!statSync(scratchDir).isDirectory()) {
      throw new Error(`Expected scratch to be a directory: ${displayPath(paths.rootDir, scratchDir)}`)
    }
    scratchEntries = readdirSync(scratchDir).sort()
    if (scratchEntries.length > 0 && !options.dropScratch) {
      throw new Error(
        `Non-empty scratch/ in ${sourceRel} (${scratchEntries.length} entries: ${previewList(scratchEntries)}). Re-run with dropScratch / --drop-scratch.`,
      )
    }
  }

  const externalReferences = findTaskReferences(paths.rootDir, paths.contextRef, name)
  const hasPlaceholder = existsSync(join(absDir, PLACEHOLDER_MARKER))
  const bucket: 'formal' | 'deadbeef' = hasPlaceholder ? 'deadbeef' : 'formal'
  let forcedPlaceholder = false

  if (hasPlaceholder) {
    const assessment = assessPlaceholderTask(paths.contextDirAbs, absDir, externalReferences)
    if (!assessment.looksLikePlaceholder) {
      if (!options.forcePlaceholder) {
        const details = assessment.reasons.map(reason => `  - ${reason}`).join('\n')
        throw new Error(
          [
            `Refusing to route ${sourceRel} to ${paths.archiveBaseRef}/${DEADBEEF_ARCHIVE_DIR}/ because it looks established:`,
            details,
            `Remove ${sourceRel}/${PLACEHOLDER_MARKER} to archive normally, or pass forcePlaceholder / --force-placeholder.`,
          ].join('\n'),
        )
      }
      forcedPlaceholder = true
    }
  }

  const destBucket = bucket === 'deadbeef' ? DEADBEEF_ARCHIVE_DIR : year
  const absDest = resolve(paths.archiveBaseAbs, destBucket, name)
  if (existsSync(absDest)) {
    throw new Error(`Archive destination already exists: ${displayPath(paths.rootDir, absDest)}`)
  }

  if (!options.dryRun) {
    if (existsSync(scratchDir)) rmSync(scratchDir, { recursive: true, force: true })
    mkdirSync(dirname(absDest), { recursive: true })
    renameSync(absDir, absDest)
  }

  return {
    name,
    source: sourceRel,
    destination: displayPath(paths.rootDir, absDest),
    bucket,
    forcedPlaceholder,
    droppedScratchEntries: scratchEntries,
    externalReferences,
    dryRun: Boolean(options.dryRun),
  }
}

/** Audit active and archived task directories for duplicates, leftover scratch files, and placeholders. */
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
          displayPath(paths.rootDir, join(paths.archiveBaseAbs, bucketEntry.name, taskEntry.name)),
        )
      }
    }
  }

  const duplicates: { name: string; taskDir: string; archiveDir: string }[] = []
  const nonEmptyScratch: { name: string; scratchDir: string; entries: string[] }[] = []
  const placeholders: PlaceholderEntry[] = []

  for (const entry of readSortedDir(paths.contextDirAbs)) {
    if (!entry.isDirectory() || entry.name === '_template' || entry.name.startsWith('.')) continue
    const taskAbs = join(paths.contextDirAbs, entry.name)
    const taskRel = displayPath(paths.rootDir, taskAbs)
    const archiveRel = archivedByName.get(entry.name)
    if (archiveRel !== undefined) {
      duplicates.push({ name: entry.name, taskDir: taskRel, archiveDir: archiveRel })
    }
    const scratchAbs = join(taskAbs, 'scratch')
    if (existsSync(scratchAbs) && statSync(scratchAbs).isDirectory()) {
      const entries = readdirSync(scratchAbs).sort()
      if (entries.length > 0) {
        nonEmptyScratch.push({ name: entry.name, scratchDir: displayPath(paths.rootDir, scratchAbs), entries })
      }
    }
    if (existsSync(join(taskAbs, PLACEHOLDER_MARKER))) {
      const refs = findTaskReferences(paths.rootDir, paths.contextRef, entry.name)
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
  const targetAbs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(paths.rootDir, rawPath)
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
  const byAbs = isAbsolute(trimmed)
    ? records.find(record => resolve(paths.rootDir, record.taskDir) === resolve(trimmed))
    : undefined
  if (byAbs !== undefined) return byAbs
  const bySlug = records.filter(record => record.name.endsWith(`-${trimmed}`))
  if (bySlug.length === 1) return bySlug[0]!
  if (bySlug.length > 1) {
    throw new Error(`Ambiguous task slug "${trimmed}": matches ${bySlug.map(r => r.name).join(', ')}`)
  }
  throw new Error(`Active task record not found under ${paths.contextRef}/: ${trimmed}`)
}

function filesToMatched(paths: ResolvedContextPaths, absPaths: readonly string[]): readonly MatchedContextFile[] {
  const syntheticMarkdown = absPaths.map((abs, idx) => `[file-${idx}](<${toPosix(abs)}>)`).join('\n')
  return extractContextFiles({
    markdown: syntheticMarkdown,
    contextDir: paths.contextDir,
    cwd: paths.rootDir,
  })
}

/** Resolve matched context files from Markdown, an active task directory, or explicit paths. */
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
    files = filesToMatched(paths, absFiles)
  } else {
    const requested = options.files ?? []
    const absPaths: string[] = []
    for (const raw of requested) {
      const candidate = isAbsolute(raw) ? resolve(raw) : resolve(paths.rootDir, raw)
      const matched = filesToMatched(paths, [candidate])
      if (matched.length === 0) {
        throw new Error(`File path is outside context directory (${paths.contextRef}/): ${raw}`)
      }
      absPaths.push(candidate)
    }
    files = filesToMatched(paths, absPaths)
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
