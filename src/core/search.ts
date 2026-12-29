/**
 * Pure query parsing, text folding, scoring, and snippet preview helpers for
 * zero-dependency context-record search.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

import { ContextContinuationError } from './errors.js'

/** Default sliding-window size returned by `list` and `search`. */
export const DEFAULT_RECORDS_LIMIT = 20

/** Maximum sliding-window size accepted by `list` and `search`. */
export const MAX_RECORDS_LIMIT = 100

/** Maximum `file:line` excerpt matches returned per record on `search`. */
export const MAX_SEARCH_MATCHES_PER_RECORD = 3

/** Maximum preview character length for each search match excerpt. */
export const MAX_SEARCH_PREVIEW_CHARS = 160

/** Parsed and NFKC/case-folded query used across record metadata and durable files. */
export interface CompiledRecordQuery {
  readonly raw: string
  readonly phrase: string
  readonly terms: readonly string[]
}

/** One line-level match excerpt inside a durable file belonging to a record. */
export interface RecordSearchMatch {
  readonly file: string
  readonly line: number
  readonly preview: string
}

/** Scored search evaluation result for a single record directory. */
export interface EvaluatedRecordSearch {
  readonly score: number
  readonly matches: readonly RecordSearchMatch[]
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Normalize fullwidth/compatibility forms and case for literal matching. */
export function foldSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
}

function splitWhitespaceTokens(text: string, out: string[]): void {
  for (const part of text.split(/\s+/u)) {
    if (part !== '') out.push(part)
  }
}

/**
 * Parse a user/agent query string into deduplicated NFKC-folded AND terms.
 * Double-quoted segments (`"..."`) stay together as a single term; an
 * unbalanced trailing quote falls back to whitespace splitting.
 */
export function compileRecordQuery(rawQuery: string): CompiledRecordQuery {
  const trimmed = rawQuery.trim()
  if (trimmed === '') {
    throw new ContextContinuationError('invalid-input', 'search requires a non-empty "query".')
  }

  const rawTokens: string[] = []
  let cursor = 0
  while (cursor < trimmed.length) {
    const openIdx = trimmed.indexOf('"', cursor)
    if (openIdx === -1) {
      splitWhitespaceTokens(trimmed.slice(cursor), rawTokens)
      break
    }
    if (openIdx > cursor) {
      splitWhitespaceTokens(trimmed.slice(cursor, openIdx), rawTokens)
    }
    const closeIdx = trimmed.indexOf('"', openIdx + 1)
    if (closeIdx === -1) {
      splitWhitespaceTokens(trimmed.slice(openIdx + 1), rawTokens)
      break
    }
    const inside = trimmed.slice(openIdx + 1, closeIdx).trim()
    if (inside !== '') rawTokens.push(inside)
    cursor = closeIdx + 1
  }

  const seen = new Set<string>()
  const terms: string[] = []
  for (const token of rawTokens) {
    const folded = foldSearchText(token).trim()
    if (folded === '' || seen.has(folded)) continue
    seen.add(folded)
    terms.push(folded)
  }
  if (terms.length === 0) {
    throw new ContextContinuationError('invalid-input', 'search requires at least one search term.')
  }

  const phrase = foldSearchText(trimmed.replaceAll('"', ' ')).replace(/\s+/gu, ' ').trim()
  return { raw: trimmed, phrase, terms }
}

/** Format a single line excerpt centered near `matchIndex`, capped at `maxChars`. */
export function formatSearchPreview(
  rawLine: string,
  matchIndex: number,
  matchLength: number,
  maxChars = MAX_SEARCH_PREVIEW_CHARS,
): string {
  const replaced = rawLine.replace(/[\t\r\u0000-\u001f\u007f]/gu, ' ')
  const leadingTrim = replaced.length - replaced.trimStart().length
  const cleaned = replaced.trim()
  if (cleaned.length <= maxChars) return cleaned

  const adjIndex = Math.max(0, Math.min(cleaned.length, matchIndex - leadingTrim))
  const adjLength = Math.max(0, Math.min(cleaned.length - adjIndex, matchLength))
  const center = adjIndex + Math.floor(adjLength / 2)

  let start = Math.max(0, center - Math.floor(maxChars / 2))
  let end = Math.min(cleaned.length, start + maxChars)
  if (end - start < maxChars) start = Math.max(0, end - maxChars)

  if (start > 0 && end < cleaned.length) {
    const inner = Math.max(1, maxChars - 2)
    start = Math.max(0, center - Math.floor(inner / 2))
    end = Math.min(cleaned.length, start + inner)
    if (end - start < inner) start = Math.max(0, end - inner)
    return `${start > 0 ? '…' : ''}${cleaned.slice(start, end)}${end < cleaned.length ? '…' : ''}`
  }
  if (start > 0) {
    const inner = Math.max(1, maxChars - 1)
    start = Math.max(0, cleaned.length - inner)
    return `${start > 0 ? '…' : ''}${cleaned.slice(start)}`
  }
  const inner = Math.max(1, maxChars - 1)
  return `${cleaned.slice(0, inner)}…`
}

interface LineCandidate {
  readonly file: string
  readonly line: number
  readonly rawLine: string
  readonly matchIndex: number
  readonly matchLength: number
  readonly lineScore: number
}

/**
 * Evaluate a compiled query against one record's metadata and durable file texts.
 * Every query term must match somewhere in the record (record-level AND).
 */
export function evaluateRecordSearch(params: {
  readonly query: CompiledRecordQuery
  readonly name: string
  readonly title: string
  readonly status?: string
  readonly files: readonly string[]
  readonly fileTexts: readonly { readonly file: string; readonly text: string }[]
}): EvaluatedRecordSearch | undefined {
  const { query } = params
  const foldedName = foldSearchText(params.name)
  const foldedTitle = foldSearchText(params.title)
  const foldedStatus = params.status !== undefined ? foldSearchText(params.status) : ''
  const foldedFiles = params.files.map(foldSearchText)
  const foldedTexts = params.fileTexts.map(item => foldSearchText(item.text))

  // Record-level AND: every term must occur in metadata, filenames, or file content.
  const termHits = query.terms.map((term) => {
    const inNameOrTitle = foldedTitle.includes(term) || foldedName.includes(term)
    const inStatusOrFiles = foldedStatus.includes(term) || foldedFiles.some(file => file.includes(term))
    const inBody = foldedTexts.some(text => text.includes(term))
    return { inNameOrTitle, inStatusOrFiles, inBody }
  })
  if (termHits.some(hit => !hit.inNameOrTitle && !hit.inStatusOrFiles && !hit.inBody)) {
    return undefined
  }

  let score = 0
  if (query.phrase !== '' && (foldedTitle.includes(query.phrase) || foldedName.includes(query.phrase))) {
    score += 120
  }
  for (const hit of termHits) {
    if (hit.inNameOrTitle) score += 80
    if (hit.inStatusOrFiles) score += 35
    if (hit.inBody) score += 15
  }

  const candidates: LineCandidate[] = []
  const seenLocations = new Set<string>()
  const distinctFiles = new Set<string>()
  let bestLineScore = 0

  for (const { file, text } of params.fileTexts) {
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i]!
      const replaced = rawLine.replace(/[\t\r\u0000-\u001f\u007f]/gu, ' ')
      const cleaned = replaced.trim()
      if (cleaned === '') continue

      const foldedLine = foldSearchText(replaced)
      const lowerLine = replaced.toLowerCase()
      let matchedCount = 0
      let earliestIndex = Number.POSITIVE_INFINITY
      let earliestLength = 0

      for (const term of query.terms) {
        const foldedIdx = foldedLine.indexOf(term)
        if (foldedIdx === -1) continue
        matchedCount += 1
        const directIdx = lowerLine.indexOf(term)
        const idx = directIdx !== -1 ? directIdx : foldedIdx
        if (idx < earliestIndex) {
          earliestIndex = idx
          earliestLength = term.length
        }
      }
      if (matchedCount === 0) continue

      const lineNum = i + 1
      const locKey = `${file}\0${lineNum}`
      if (seenLocations.has(locKey)) continue
      seenLocations.add(locKey)
      distinctFiles.add(file)

      const lineScore = matchedCount * 30
        + (matchedCount === query.terms.length ? 40 : 0)
        + (cleaned.startsWith('#') ? 20 : 0)
        + (file === 'README.md' ? 5 : 0)
        + (query.phrase !== '' && foldedLine.includes(query.phrase) ? 25 : 0)
      if (lineScore > bestLineScore) bestLineScore = lineScore

      candidates.push({
        file,
        line: lineNum,
        rawLine,
        matchIndex: earliestIndex,
        matchLength: earliestLength,
        lineScore,
      })
    }
  }

  score += Math.min(100, bestLineScore)

  candidates.sort((a, b) => {
    if (b.lineScore !== a.lineScore) return b.lineScore - a.lineScore
    const aReadme = a.file === 'README.md' ? 0 : 1
    const bReadme = b.file === 'README.md' ? 0 : 1
    if (aReadme !== bReadme) return aReadme - bReadme
    const fileCmp = compareCodeUnits(a.file, b.file)
    if (fileCmp !== 0) return fileCmp
    return a.line - b.line
  })

  const selected: LineCandidate[] = []
  if (distinctFiles.size >= 2) {
    const perFile = new Map<string, number>()
    const skipped: LineCandidate[] = []
    for (const candidate of candidates) {
      if (selected.length >= MAX_SEARCH_MATCHES_PER_RECORD) break
      const count = perFile.get(candidate.file) ?? 0
      if (count >= 2) {
        skipped.push(candidate)
        continue
      }
      perFile.set(candidate.file, count + 1)
      selected.push(candidate)
    }
    for (const candidate of skipped) {
      if (selected.length >= MAX_SEARCH_MATCHES_PER_RECORD) break
      selected.push(candidate)
    }
  } else {
    selected.push(...candidates.slice(0, MAX_SEARCH_MATCHES_PER_RECORD))
  }

  return {
    score,
    matches: selected.map(candidate => ({
      file: candidate.file,
      line: candidate.line,
      preview: formatSearchPreview(candidate.rawLine, candidate.matchIndex, candidate.matchLength),
    })),
  }
}
