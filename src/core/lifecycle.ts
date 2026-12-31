/**
 * Pure lifecycle domain rules for dated context-record directories: naming and
 * calendar validation, fallback templates, and draft discard protection.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

import { DEFAULT_ARCHIVE_DIR } from './config.js'
import { ContextContinuationError } from './errors.js'

export const RECORD_METADATA_FILE = '.fbcc.json'

export interface RecordMetadata {
  readonly version: 1
  readonly title: string
  readonly stage: 'draft' | 'established'
}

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

/** A discard guard never changes the record's stage. */
export interface PlaceholderAssessment {
  readonly discardProtected: boolean
  readonly extraFiles: readonly string[]
  readonly extraFilesTruncated?: true
  readonly reasons: readonly string[]
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const DATED_PREFIX_PATTERN = /^(\d{4}-\d{2}-\d{2})-(.*)$/
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const RECORD_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2})-([a-z0-9][a-z0-9-]*)$/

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

/**
 * Split a record-relative path that a record view may open: one or two visible segments outside `scratch/`.
 * Returns `undefined` for anything else, including absolute, hidden and parent paths.
 */
export function parseRecordFilePath(file: string): readonly string[] | undefined {
  const segments = file.split('/')
  const visible = segments.every(segment => segment !== '' && !segment.startsWith('.') && !/[\\\0]/.test(segment))
  return visible && segments.length <= 2 && segments[0] !== SCRATCH_DIR_NAME ? segments : undefined
}

/** Only expand explicit tokens in a fallback template, never in a submitted body. */
export function renderRecordTemplate(params: ParsedRecordName & {
  readonly template?: string
  readonly title: string
  readonly dir: string
}): string {
  return (params.template ?? '# {{title}}\n').replace(
    /\{\{(title|date|slug|name|dir)\}\}/g,
    (_, key: 'title' | 'date' | 'slug' | 'name' | 'dir') => params[key],
  )
}

export function evaluatePlaceholderContent(params: {
  readonly readmeText: string
  readonly templateText?: string
  readonly extraFiles?: readonly string[]
  readonly extraFilesTruncated?: boolean
  readonly externalReferences?: readonly ExternalTaskReference[]
}): PlaceholderAssessment {
  const extraFiles = params.extraFiles ?? []
  const externalReferences = params.externalReferences ?? []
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
  if (params.readmeText.trim() && params.readmeText !== params.templateText) {
    reasons.push('README.md contains draft content')
  }
  if (externalReferences.length > 0) {
    const preview = externalReferences.slice(0, 3).map(ref => `${ref.file}:${ref.line}`).join(', ')
    const suffix = externalReferences.length > 3 ? `, +${externalReferences.length - 3} more` : ''
    reasons.push(`external references exist (${preview}${suffix})`)
  }

  return {
    discardProtected: reasons.length > 0,
    extraFiles,
    ...(extraFilesTruncated ? { extraFilesTruncated: true as const } : {}),
    reasons,
  }
}
