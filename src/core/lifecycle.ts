/**
 * Pure lifecycle domain rules for dated context-record directories: naming and
 * calendar validation, template rendering, placeholder promotion, README
 * metadata extraction, and conservative `.deadbeef` placeholder heuristics.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

import { DEFAULT_ARCHIVE_DIR } from './config.js'
import { ContextContinuationError } from './errors.js'

/** Empty marker file flagging an unestablished placeholder record directory. */
export const PLACEHOLDER_MARKER = '.deadbeef'

/** Subdirectory inside an archive bucket holding unestablished placeholders. */
export const DEADBEEF_ARCHIVE_DIR = 'deadbeef'

export { DEFAULT_ARCHIVE_DIR }

/** Fallback archive directory placed inside a root-child external context dir. */
export const EXTERNAL_ROOT_ARCHIVE_DIR = '_archive'

/** Optional template directory inside any context directory. */
export const TEMPLATE_DIR_NAME = '_template'

/** Default template and record README filename. */
export const TEMPLATE_FILE_NAME = 'README.md'

/** Disposable scratch subdirectory excluded from durable handoffs and archives. */
export const SCRATCH_DIR_NAME = 'scratch'

/** Reserved direct child names inside a context directory. */
export const RESERVED_RECORD_DIRS: ReadonlySet<string> = new Set([
  TEMPLATE_DIR_NAME,
  EXTERNAL_ROOT_ARCHIVE_DIR,
])

/** Limits tolerating brief initial jotting before rejecting `deadbeef/` routing. */
export const PLACEHOLDER_LIMITS = {
  maxSubstantiveLines: 8,
  maxSubstantiveChars: 400,
} as const

/** Validated parts of a `YYYY-MM-DD-<slug>` record directory name. */
export interface ParsedRecordName {
  readonly name: string
  readonly date: string
  readonly year: string
  readonly slug: string
}

/** Archive routing bucket for a record directory. */
export type ArchiveBucket = 'formal' | 'deadbeef'

/** One incoming reference from another Markdown document to a record directory. */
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
  readonly extraFilesTruncated?: true
  readonly reasons: readonly string[]
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const DATED_PREFIX_PATTERN = /^(\d{4}-\d{2}-\d{2})-(.*)$/
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const RECORD_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2})-([a-z0-9][a-z0-9-]*)$/
const CHECKED_BOX_PATTERN = /^-\s*\[[xX]\]/
const TEMPLATE_META_KEY_PATTERN = /^-\s*([^：:\[\]]+?)[：:]/
const TEMPLATE_HEADING_PATTERN = /^#\s*(?:<任务名>|<Title>|<Task(?:\s+Name)?>|<Record(?:\s+Title)?>)\s*$/im
const CHINESE_TEMPLATE_MARKER_RE = /^-\s*状态[：:]/m
const CHINESE_STATUS_LINE_RE = /^(-\s*状态[：:])\s*.+$/m
const ENGLISH_STATUS_LINE_RE = /^(-\s*Status:)\s*.+$/im
const CHINESE_DATE_LINE_RE = /^(-\s*开始日期[：:])\s*YYYY-MM-DD\s*$/m
const ENGLISH_DATE_LINE_RE = /^(-\s*(?:Started|Date|Start Date):)\s*YYYY-MM-DD\s*$/im
const PROMOTE_CHINESE_STATUS_RE = /^(-\s*状态[：:]\s*)占位(\s*)$/m
const PROMOTE_ENGLISH_STATUS_RE = /^(-\s*Status:\s*)placeholder(\s*)$/im
const README_STATUS_LINE_RE = /^-\s*(?:状态|Status)[：:]\s*(.+)$/u

const BUILTIN_METADATA_KEYS: readonly string[] = [
  '状态',
  '开始日期',
  '相关会话',
  '相关会话/负责人',
  '项目设计入口',
  'Status',
  'State',
  'Started',
  'Date',
  'Start Date',
  'Session',
  'Owner',
  'Design',
  'Design Doc',
]

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Format a short comma-separated preview, appending `+<n> more` when truncated. */
export function previewList(items: readonly string[], limit = 5): string {
  const shown = items.slice(0, limit).join(', ')
  return items.length > limit ? `${shown}, +${items.length - limit} more` : shown
}

/** Return the local calendar date formatted as `YYYY-MM-DD`. */
export function formatLocalDate(now: Date = new Date()): string {
  const pad = (value: number, len = 2) => String(value).padStart(len, '0')
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Validate a `YYYY-MM-DD` string as a real calendar date and return its year. */
export function validateRecordDate(date: string): { readonly date: string; readonly year: string } {
  const match = DATE_PATTERN.exec(date)
  if (!match) throw new ContextContinuationError('invalid-input', `Date must match YYYY-MM-DD (e.g. 2026-12-24): ${date}`)
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw new ContextContinuationError('invalid-input', `Invalid calendar date: ${date}`)
  }
  return { date, year: match[1]! }
}

/** Validate an ASCII kebab-case record slug without a leading `YYYY-MM-DD-` prefix. */
export function validateRecordSlug(slug: string): string {
  const dated = DATED_PREFIX_PATTERN.exec(slug)
  if (dated) {
    const rest = dated[2] || '<slug>'
    throw new ContextContinuationError('invalid-input', `Pass the slug without a YYYY-MM-DD prefix: "${slug}". Try "${rest}" with --date ${dated[1]} (or date: "${dated[1]}").`)
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new ContextContinuationError('invalid-input', `Invalid task slug "${slug}": expected ASCII kebab-case matching ^[a-z0-9][a-z0-9-]*$.`)
  }
  return slug
}

/** Parse and validate a `YYYY-MM-DD-<slug>` record directory name. */
export function parseRecordName(name: string): ParsedRecordName | undefined {
  const match = RECORD_NAME_PATTERN.exec(name)
  if (!match) return undefined
  const date = match[1]!
  const slug = match[2]!
  try {
    const { year } = validateRecordDate(date)
    return { name, date, year, slug }
  } catch {
    return undefined
  }
}

/** Render the compact built-in record README when no custom template exists. */
export function renderDefaultRecordTemplate(params: {
  readonly title: string
  readonly date: string
  readonly placeholder: boolean
}): string {
  const status = params.placeholder ? 'placeholder' : 'in-progress'
  return [
    `# ${params.title}`,
    '',
    `- Status: ${status}`,
    `- Started: ${params.date}`,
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

/** Render a workspace template README using token expansion and bilingual header defaults. */
export function renderRecordTemplate(params: {
  readonly template: string
  readonly title: string
  readonly date: string
  readonly slug: string
  readonly name: string
  readonly contextDir: string
  readonly placeholder: boolean
}): string {
  const isChinese = CHINESE_TEMPLATE_MARKER_RE.test(params.template)
  const statusValue = isChinese
    ? (params.placeholder ? '占位' : '进行中')
    : (params.placeholder ? 'placeholder' : 'in-progress')

  let rendered = params.template
    .replaceAll('{{title}}', () => params.title)
    .replaceAll('{{date}}', () => params.date)
    .replaceAll('{{slug}}', () => params.slug)
    .replaceAll('{{name}}', () => params.name)
    .replaceAll('{{dir}}', () => params.contextDir)
    .replaceAll('{{status}}', () => statusValue)

  rendered = rendered
    .replace(TEMPLATE_HEADING_PATTERN, () => `# ${params.title}`)
    .replace(CHINESE_STATUS_LINE_RE, (_m, prefix: string) => `${prefix}${params.placeholder ? '占位' : '进行中'}`)
    .replace(ENGLISH_STATUS_LINE_RE, (_m, prefix: string) => `${prefix} ${params.placeholder ? 'placeholder' : 'in-progress'}`)
    .replace(CHINESE_DATE_LINE_RE, (_m, prefix: string) => `${prefix}${params.date}`)
    .replace(ENGLISH_DATE_LINE_RE, (_m, prefix: string) => `${prefix} ${params.date}`)

  return rendered
}

/** Promote a placeholder status line in README.md to active (`进行中` / `in-progress`). */
export function promoteRecordReadmeStatus(readmeText: string): {
  readonly text: string
  readonly updated: boolean
} {
  let next = readmeText
  if (PROMOTE_CHINESE_STATUS_RE.test(next)) {
    next = next.replace(PROMOTE_CHINESE_STATUS_RE, '$1进行中$2')
  } else if (PROMOTE_ENGLISH_STATUS_RE.test(next)) {
    next = next.replace(PROMOTE_ENGLISH_STATUS_RE, '$1in-progress$2')
  }
  return { text: next, updated: next !== readmeText }
}

/** Extract display title and optional status from a record README. */
export function extractRecordReadmeMeta(
  readmeText: string,
  fallbackTitle: string,
): { readonly title: string; readonly status?: string } {
  let title = fallbackTitle
  let status: string | undefined
  for (const rawLine of readmeText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (title === fallbackTitle && line.startsWith('# ')) {
      title = line.slice(2).trim() || fallbackTitle
      continue
    }
    const statusMatch = README_STATUS_LINE_RE.exec(line)
    if (status === undefined && statusMatch !== null) {
      status = statusMatch[1]!.trim()
    }
    if (title !== fallbackTitle && status !== undefined) break
  }
  return status === undefined ? { title } : { title, status }
}

function collectMetadataPattern(templateText: string): RegExp {
  const keys = new Set<string>(BUILTIN_METADATA_KEYS)
  for (const rawLine of templateText.split(/\r?\n/)) {
    const match = TEMPLATE_META_KEY_PATTERN.exec(rawLine.trim())
    if (match !== null) {
      const key = match[1]!.trim()
      if (key !== '') keys.add(key)
    }
  }
  const keyExpr = [...keys].map(escapeRegExp).join('|')
  return new RegExp(`^-\\s*(?:${keyExpr})(?:（[^）]*）|\\([^)]*\\))?[：:]`)
}

/**
 * Evaluate whether a `.deadbeef` record still looks like an unestablished
 * placeholder, allowing brief initial jotting in `README.md`.
 */
export function evaluatePlaceholderContent(params: {
  readonly readmeText: string
  readonly templateText?: string
  readonly extraFiles?: readonly string[]
  readonly extraFilesTruncated?: boolean
  readonly externalReferences?: readonly ExternalTaskReference[]
  readonly limits?: { readonly maxSubstantiveLines: number; readonly maxSubstantiveChars: number }
}): PlaceholderAssessment {
  const templateText = params.templateText ?? ''
  const extraFiles = params.extraFiles ?? []
  const externalReferences = params.externalReferences ?? []
  const limits = params.limits ?? PLACEHOLDER_LIMITS

  const templateLines = new Set(
    templateText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0),
  )
  const metadataPattern = collectMetadataPattern(templateText)

  let seenHeading = false
  let substantiveLines = 0
  let substantiveChars = 0
  let completedCheckboxes = 0

  for (const rawLine of params.readmeText.split(/\r?\n/)) {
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
    if (metadataPattern.test(line) || templateLines.has(line)) continue
    substantiveLines += 1
    substantiveChars += line.length
  }

  const reasons: string[] = []
  const extraFilesTruncated = extraFiles.length > 0 && params.extraFilesTruncated === true
  if (extraFiles.length > 0) {
    if (extraFilesTruncated) {
      const shown = extraFiles.slice(0, 5)
      reasons.push(`extra files present (more than ${shown.length}, first ${shown.length}: ${shown.join(', ')})`)
    } else {
      reasons.push(`extra files present (${extraFiles.length}: ${previewList(extraFiles)})`)
    }
  }
  if (completedCheckboxes > 0) {
    reasons.push(`README.md has ${completedCheckboxes} checked item(s)`)
  }
  if (
    substantiveLines > limits.maxSubstantiveLines
    || substantiveChars > limits.maxSubstantiveChars
  ) {
    reasons.push(
      `README.md has ${substantiveLines} substantive line(s) / ${substantiveChars} char(s) beyond template (limit: ${limits.maxSubstantiveLines} lines, ${limits.maxSubstantiveChars} chars)`,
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
    ...(extraFilesTruncated ? { extraFilesTruncated: true as const } : {}),
    reasons,
  }
}
