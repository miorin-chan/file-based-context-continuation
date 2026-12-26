/**
 * Mechanical Markdown path-link extraction and context-folder boundary matcher.
 *
 * Scans finalized assistant replies for links targeting files or trailing-slash
 * directories strictly inside the configured context directory, skipping code
 * fences, inline code spans, image embeds, URLs, and path traversals.
 */

import { validateContextDir } from './config.js'

/** Minimal assistant content block shape accepted by {@link extractAssistantMarkdown}. */
export interface AssistantTextBlock {
  readonly kind: string
  readonly text?: string
}

/** Whether a matched context reference points to a file or directory. */
export type ContextTargetKind = 'file' | 'directory'

/** Whether link extraction scans only the trailing citation cluster or the entire reply. */
export type ExtractLinksScope = 'trailing' | 'all'

/** A matched context file or directory ready to display and insert as an `@path` reference. */
export interface MatchedContextTarget {
  readonly kind: ContextTargetKind
  /** Canonical path used as the `@path` target (absolute when `cwd` is known; trailing `/` for directories). */
  readonly path: string
  /** Path strictly relative to the configured context directory (`/`-separated; trailing `/` for directories). */
  readonly subpath: string
  /** Chip label: basename when unique among matched targets, else `subpath` (trailing `/` for directories). */
  readonly label: string
  /** Canonical `@path` mention string (`@path` or `@"path with spaces"`, preserving trailing `/` for directories). */
  readonly mention: string
}

type ParsedPath =
  | { readonly kind: 'posix'; readonly segments: readonly string[] }
  | { readonly kind: 'win'; readonly drive: string; readonly segments: readonly string[] }
  | { readonly kind: 'rel'; readonly segments: readonly string[] }

const CONTROL_OR_QUOTE_RE = /[\u0000-\u001f\u007f-\u009f"]/u
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s\n]+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/
const EXPLICIT_FILE_PATH_RE = /^(?:[\\/]|\.{1,2}[\\/]|[a-zA-Z]:[\\/])/
const FILE_URI_PARSE_RE = /^file:\/\/([^/?#]*)(\/.*)?$/i
const SCHEME_HIERARCHICAL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const NON_FILE_SCHEME_RE = /^(?:mailto|tel|data|javascript|vbscript|about|blob|urn|dsh-[a-z0-9-]+):/i
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const LINE_SUFFIX_RE = /:(\d+)(?::\d+|-(\d+))?$/
const WINDOWS_DRIVE_PREFIX_RE = /^([a-zA-Z]):(?:\/(.*))?$/
const WINDOWS_URI_DRIVE_RE = /^\/([a-zA-Z]:\/)/

/** Join text blocks of an assistant message into one Markdown document. */
export function extractAssistantMarkdown(blocks: readonly AssistantTextBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.kind === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

function normalizeRefLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase()
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1
  }
  return backslashes % 2 === 1
}

function skipCodeSpan(text: string, start: number): number {
  let openLen = 0
  while (text[start + openLen] === '`') openLen += 1
  let cursor = start + openLen
  while (cursor < text.length) {
    if (text[cursor] !== '`') {
      cursor += 1
      continue
    }
    let closeLen = 0
    while (text[cursor + closeLen] === '`') closeLen += 1
    if (closeLen === openLen) return cursor + closeLen
    cursor += closeLen
  }
  return start + openLen
}

/** Find matching `]` for a `[` at `start`, respecting escapes, code spans, and nested brackets. */
function findClosingBracket(text: string, start: number): number {
  let depth = 0
  let cursor = start
  while (cursor < text.length) {
    const ch = text[cursor]!
    if (ch === '\\') {
      cursor += 2
      continue
    }
    if (ch === '`') {
      cursor = skipCodeSpan(text, cursor)
      continue
    }
    if (ch === '\n' && text[cursor + 1] === '\n') return -1
    if (ch === '[') {
      depth += 1
      cursor += 1
      continue
    }
    if (ch === ']') {
      depth -= 1
      if (depth === 0) return cursor
      cursor += 1
      continue
    }
    cursor += 1
  }
  return -1
}

function skipOptionalTitle(text: string, start: number): number {
  let cursor = start
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor += 1
  if (cursor < text.length && text[cursor] === '\n') {
    cursor += 1
    while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor += 1
  }
  if (cursor >= text.length || text[cursor] === ')') return cursor

  const opener = text[cursor]!
  if (opener !== '"' && opener !== "'" && opener !== '(') return -1
  const closer = opener === '(' ? ')' : opener
  cursor += 1
  while (cursor < text.length) {
    const ch = text[cursor]!
    if (ch === '\\') {
      cursor += 2
      continue
    }
    if (ch === closer) {
      cursor += 1
      while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\n')) {
        cursor += 1
      }
      return cursor
    }
    cursor += 1
  }
  return -1
}

function parseInlineDestination(text: string, openParen: number): { readonly destination: string; readonly end: number } | undefined {
  let cursor = openParen + 1
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor += 1
  if (cursor < text.length && text[cursor] === '\n') {
    cursor += 1
    while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor += 1
  }
  if (cursor >= text.length || text[cursor] === ')') return undefined

  let destination = ''
  if (text[cursor] === '<') {
    cursor += 1
    const destStart = cursor
    while (cursor < text.length) {
      const ch = text[cursor]!
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === '\n') return undefined
      if (ch === '>') {
        destination = text.slice(destStart, cursor)
        cursor += 1
        break
      }
      cursor += 1
    }
    if (destination === '' && text[cursor - 1] !== '>') return undefined
  } else {
    const destStart = cursor
    let parenDepth = 0
    while (cursor < text.length) {
      const ch = text[cursor]!
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === ' ' || ch === '\t' || ch === '\n') break
      if (ch === '(') {
        parenDepth += 1
        cursor += 1
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
        cursor += 1
        continue
      }
      cursor += 1
    }
    destination = text.slice(destStart, cursor)
  }

  const afterTitle = skipOptionalTitle(text, cursor)
  if (afterTitle < 0 || text[afterTitle] !== ')') return undefined
  if (destination === '') return undefined
  return { destination, end: afterTitle + 1 }
}

function unescapeDestination(raw: string): string {
  return raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
}

function stripFencesAndCollectRefs(markdown: string): {
  readonly prose: string
  readonly refs: ReadonlyMap<string, string>
} {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const proseLines: string[] = []
  const refs = new Map<string, string>()

  let fenceChar = ''
  let fenceLen = 0

  for (const line of lines) {
    if (fenceLen > 0) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch !== null) {
      const marker = openMatch[1]!
      const info = openMatch[2] ?? ''
      if (!(marker[0] === '`' && info.includes('`'))) {
        fenceChar = marker[0]!
        fenceLen = marker.length
        proseLines.push('')
        continue
      }
    }

    const refMatch = REF_DEF_RE.exec(line)
    if (refMatch !== null) {
      const key = normalizeRefLabel(refMatch[1]!)
      const dest = refMatch[2] ?? refMatch[3]
      if (key !== '' && dest !== undefined && !refs.has(key)) {
        refs.set(key, unescapeDestination(dest))
      }
      proseLines.push('')
      continue
    }

    proseLines.push(line)
  }

  return { prose: proseLines.join('\n'), refs }
}

function scanProseDestinations(prose: string, refs: ReadonlyMap<string, string>): readonly string[] {
  const destinations: string[] = []

  let cursor = 0
  while (cursor < prose.length) {
    const ch = prose[cursor]!
    if (ch === '\\') {
      cursor += 2
      continue
    }
    if (ch === '`') {
      cursor = skipCodeSpan(prose, cursor)
      continue
    }
    if (ch !== '[') {
      cursor += 1
      continue
    }

    const isImage = cursor > 0 && prose[cursor - 1] === '!' && !isEscaped(prose, cursor - 1)
    const closeBracket = findClosingBracket(prose, cursor)
    if (closeBracket < 0) {
      cursor += 1
      continue
    }

    const label = prose.slice(cursor + 1, closeBracket)
    const after = closeBracket + 1

    if (prose[after] === '(') {
      const parsed = parseInlineDestination(prose, after)
      if (parsed !== undefined) {
        if (!isImage) destinations.push(unescapeDestination(parsed.destination))
        cursor = parsed.end
        continue
      }
      cursor += 1
      continue
    }

    if (prose[after] === '[') {
      const refClose = findClosingBracket(prose, after)
      if (refClose >= 0) {
        const refLabel = prose.slice(after + 1, refClose)
        const target = refs.get(normalizeRefLabel(refLabel === '' ? label : refLabel))
        if (target !== undefined) {
          if (!isImage) destinations.push(target)
          cursor = refClose + 1
          continue
        }
      }
    }

    const shortcut = refs.get(normalizeRefLabel(label))
    if (shortcut !== undefined && !isImage) {
      destinations.push(shortcut)
      cursor = after
      continue
    }

    cursor += 1
  }

  return destinations
}

/**
 * Extract Markdown link destinations from prose in first-seen order.
 * Skips fenced code blocks, inline code spans, and image embeds (`![alt](src)`).
 */
export function scanMarkdownLinkDestinations(markdown: string): readonly string[] {
  if (markdown === '') return []
  const { prose, refs } = stripFencesAndCollectRefs(markdown)
  return scanProseDestinations(prose, refs)
}

function parseFileUriPath(raw: string): string | undefined {
  const match = FILE_URI_PARSE_RE.exec(raw)
  if (match === null) return undefined
  const hostname = match[1]!
  if (hostname !== '' && hostname.toLowerCase() !== 'localhost') return undefined
  const rawPathname = match[2] ?? ''
  if (rawPathname === '') return undefined
  let path: string
  try {
    path = decodeURIComponent(rawPathname)
  } catch {
    return undefined
  }
  return WINDOWS_URI_DRIVE_RE.test(path) ? path.slice(1) : path
}

/**
 * Decode one Markdown link destination into a local file or directory path,
 * or return `undefined` for URLs, fragments, queries, malformed escapes, or
 * control characters.
 */
export function parseMarkdownPathTarget(
  rawDestination: string,
): { readonly path: string; readonly directory: boolean } | undefined {
  const trimmed = rawDestination.trim()
  if (trimmed === '') return undefined

  const hashIndex = trimmed.indexOf('#')
  const beforeHash = hashIndex < 0 ? trimmed : trimmed.slice(0, hashIndex)
  if (beforeHash === '' || beforeHash.includes('?')) return undefined

  let path: string
  if (/^file:\/\//i.test(beforeHash)) {
    const uriPath = parseFileUriPath(beforeHash)
    if (uriPath === undefined) return undefined
    path = uriPath
  } else {
    if (SCHEME_HIERARCHICAL_RE.test(beforeHash) || NON_FILE_SCHEME_RE.test(beforeHash)) {
      return undefined
    }
    let destination = beforeHash
    if (hashIndex < 0) {
      const suffix = LINE_SUFFIX_RE.exec(destination)
      if (suffix !== null) {
        const stripped = destination.slice(0, -suffix[0].length)
        if (stripped !== '' && !/^[a-zA-Z]$/.test(stripped)) {
          if (stripped.endsWith('/') || stripped.endsWith('\\')) return undefined
          destination = stripped
        }
      }
    }
    try {
      path = decodeURIComponent(destination)
    } catch {
      return undefined
    }
    if (!EXPLICIT_FILE_PATH_RE.test(path) && ANY_SCHEME_RE.test(path)) return undefined
  }

  if (path === '' || CONTROL_CHAR_RE.test(path)) return undefined
  const directory = path.endsWith('/') || path.endsWith('\\')
  return { path, directory }
}

function normalizeSegments(raw: string, allowLeadingParent: boolean): readonly string[] | undefined {
  const segments: string[] = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (segments.length > 0 && segments.at(-1) !== '..') {
        segments.pop()
      } else if (allowLeadingParent) {
        segments.push('..')
      } else {
        return undefined
      }
      continue
    }
    segments.push(part)
  }
  return segments
}

function parseFilesystemPath(raw: string): ParsedPath | undefined {
  const slashed = raw.replaceAll('\\', '/')
  if (slashed === '' || slashed.startsWith('//')) return undefined
  const driveMatch = WINDOWS_DRIVE_PREFIX_RE.exec(slashed)
  if (driveMatch !== null) {
    const segments = normalizeSegments(driveMatch[2] ?? '', false)
    if (segments === undefined) return undefined
    return { kind: 'win', drive: driveMatch[1]!, segments }
  }
  if (slashed.startsWith('/')) {
    const segments = normalizeSegments(slashed.slice(1), false)
    if (segments === undefined) return undefined
    return { kind: 'posix', segments }
  }
  const segments = normalizeSegments(slashed, true)
  if (segments === undefined) return undefined
  return { kind: 'rel', segments }
}

function resolveAgainstBase(base: ParsedPath, target: ParsedPath): ParsedPath | undefined {
  if (target.kind !== 'rel') return target
  if (base.kind === 'rel') return undefined
  const combined = normalizeSegments([...base.segments, ...target.segments].join('/'), false)
  if (combined === undefined) return undefined
  return base.kind === 'win'
    ? { kind: 'win', drive: base.drive, segments: combined }
    : { kind: 'posix', segments: combined }
}

function sameRoot(a: ParsedPath, b: ParsedPath): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'win' && b.kind === 'win') {
    return a.drive.toLowerCase() === b.drive.toLowerCase()
  }
  return true
}

function relativeSegmentsUnder(root: ParsedPath, candidate: ParsedPath): readonly string[] | undefined {
  if (!sameRoot(root, candidate)) return undefined
  if (candidate.segments.length <= root.segments.length) return undefined
  for (let i = 0; i < root.segments.length; i += 1) {
    if (candidate.segments[i] !== root.segments[i]) return undefined
  }
  return candidate.segments.slice(root.segments.length)
}

function formatParsedPath(parsed: ParsedPath): string {
  if (parsed.kind === 'win') return `${parsed.drive}:/${parsed.segments.join('/')}`
  if (parsed.kind === 'posix') return `/${parsed.segments.join('/')}`
  return parsed.segments.join('/')
}

function dedupeKeyOf(parsed: ParsedPath): string {
  if (parsed.kind === 'win') return `${parsed.drive.toLowerCase()}:/${parsed.segments.join('/')}`
  return formatParsedPath(parsed)
}

/**
 * Format a file or directory path as a canonical `@path` mention string.
 * Rejects control characters and embedded quotes that the `@` grammar cannot carry.
 */
export function formatContextMention(targetPath: string): string | undefined {
  if (targetPath === '' || CONTROL_OR_QUOTE_RE.test(targetPath)) return undefined
  return /\s/u.test(targetPath) ? `@"${targetPath}"` : `@${targetPath}`
}

/**
 * Match already-decoded local file or trailing-slash directory paths strictly
 * inside `contextDir`, deduplicated by kind and canonical path in first-seen
 * order without URL decoding.
 */
export function matchContextTargets(params: {
  readonly targetPaths: readonly string[]
  readonly contextDir: string
  readonly cwd?: string | undefined
}): readonly MatchedContextTarget[] {
  if (params.targetPaths.length === 0) return []
  const validDir = validateContextDir(params.contextDir)
  if (!validDir.ok) return []

  const parsedDir = parseFilesystemPath(validDir.normalized)
  if (parsedDir === undefined) return []

  const parsedCwd = typeof params.cwd === 'string' && params.cwd.trim() !== ''
    ? parseFilesystemPath(params.cwd.trim())
    : undefined
  const absoluteCwd = parsedCwd !== undefined && parsedCwd.kind !== 'rel' ? parsedCwd : undefined

  const effectiveDir = parsedDir.kind === 'rel' && absoluteCwd !== undefined
    ? resolveAgainstBase(absoluteCwd, parsedDir)
    : parsedDir
  if (effectiveDir === undefined) return []

  const seen = new Set<string>()
  const collected: {
    readonly kind: ContextTargetKind
    readonly path: string
    readonly subpath: string
    readonly shortLabel: string
    readonly mention: string
  }[] = []

  for (const rawPath of params.targetPaths) {
    if (rawPath === '' || CONTROL_CHAR_RE.test(rawPath)) continue
    const isDirectory = rawPath.endsWith('/') || rawPath.endsWith('\\')
    const kind: ContextTargetKind = isDirectory ? 'directory' : 'file'
    const parsedTarget = parseFilesystemPath(rawPath)
    if (parsedTarget === undefined) continue

    const effectiveTarget = parsedTarget.kind === 'rel' && absoluteCwd !== undefined
      ? resolveAgainstBase(absoluteCwd, parsedTarget)
      : parsedTarget
    if (effectiveTarget === undefined) continue
    if (effectiveTarget.kind === 'rel' && effectiveTarget.segments[0] === '..') continue

    const underDir = relativeSegmentsUnder(effectiveDir, effectiveTarget)
    if (underDir === undefined || underDir.length === 0) continue

    const key = `${kind}:${dedupeKeyOf(effectiveTarget)}`
    if (seen.has(key)) continue

    const suffix = isDirectory ? '/' : ''
    const canonicalPath = `${formatParsedPath(effectiveTarget)}${suffix}`
    const mention = formatContextMention(canonicalPath)
    if (mention === undefined) continue

    const subpath = `${underDir.join('/')}${suffix}`
    const shortLabel = `${underDir.at(-1)!}${suffix}`

    seen.add(key)
    collected.push({ kind, path: canonicalPath, subpath, shortLabel, mention })
  }

  const shortLabelCounts = new Map<string, number>()
  for (const item of collected) {
    shortLabelCounts.set(item.shortLabel, (shortLabelCounts.get(item.shortLabel) ?? 0) + 1)
  }

  return collected.map(item => ({
    kind: item.kind,
    path: item.path,
    subpath: item.subpath,
    label: (shortLabelCounts.get(item.shortLabel) ?? 0) > 1 ? item.subpath : item.shortLabel,
    mention: item.mention,
  }))
}

const HEADING_LINE_RE = /^ {0,3}(#{1,6})[ \t]+\S/
const THEMATIC_BREAK_RE = /^ {0,3}(?:-\s*-\s*-[-\s]*|\*\s*\*\s*\*[\*\s]*|_\s*_\s*_[_\s]*)$/
const STRONG_LABEL_RE = /^(?:\*\*([^*\n]{1,40})\*\*|__([^_\n]{1,40})__)$/u
const SENTENCE_END_RE = /[.。!！?？]$/u

function singleLineHeadingLevel(block: string): number | undefined {
  const trimmed = block.trim()
  if (trimmed === '' || trimmed.includes('\n')) return undefined
  const match = HEADING_LINE_RE.exec(trimmed)
  return match !== null ? match[1]!.length : undefined
}

function isSingleLineLeadIn(block: string): boolean {
  const trimmed = block.trim()
  if (trimmed === '' || trimmed.includes('\n') || trimmed.length > 80) return false
  if (THEMATIC_BREAK_RE.test(trimmed) || HEADING_LINE_RE.test(trimmed)) return false
  const stripped = trimmed.replace(/[*_`]+$/u, '').trimEnd()
  if (/[：:]$/u.test(stripped)) return true
  const strongMatch = STRONG_LABEL_RE.exec(trimmed)
  if (strongMatch === null) return false
  const inner = (strongMatch[1] ?? strongMatch[2] ?? '').trim()
  return inner !== '' && !SENTENCE_END_RE.test(inner)
}

function inlineHeadingLevel(block: string): number | undefined {
  const firstLine = block.trimStart().split('\n', 1)[0] ?? ''
  const match = HEADING_LINE_RE.exec(firstLine)
  return match !== null ? match[1]!.length : undefined
}

function blockOpeningHeadingLevel(blocks: readonly string[], index: number): number | undefined {
  const inline = inlineHeadingLevel(blocks[index]!)
  if (inline !== undefined) return inline
  return index > 0 ? singleLineHeadingLevel(blocks[index - 1]!) : undefined
}

function hasEnclosingSectionHeading(
  blocks: readonly string[],
  blockHasMatch: readonly boolean[],
  fromIndex: number,
  childLevel: number,
): boolean {
  for (let k = fromIndex; k >= 0; k -= 1) {
    const block = blocks[k]!
    const singleLevel = singleLineHeadingLevel(block)
    const level = singleLevel ?? (blockHasMatch[k] ? inlineHeadingLevel(block) : undefined)
    if (level !== undefined) {
      if (level >= 2 && level < childLevel) return true
      if (level === 1) return false
      if (singleLevel !== undefined) continue
    }
    if (blockHasMatch[k] || isSingleLineLeadIn(block)) continue
    return false
  }
  return false
}

function canBridgeHeading(
  blocks: readonly string[],
  blockHasMatch: readonly boolean[],
  bridgeIndex: number,
): boolean {
  const bridgeHeading = singleLineHeadingLevel(blocks[bridgeIndex]!)
  if (bridgeHeading === undefined || bridgeHeading < 3) return false
  const prevIndex = bridgeIndex - 1
  const prevHeading = blockOpeningHeadingLevel(blocks, prevIndex)
  if (prevHeading === undefined || prevHeading < 2) return false
  if (prevHeading < bridgeHeading) return true
  if (prevHeading === bridgeHeading) {
    return hasEnclosingSectionHeading(blocks, blockHasMatch, prevIndex, bridgeHeading)
  }
  return false
}

/**
 * Match Markdown file or trailing-slash directory links in `markdown` that
 * point strictly inside `contextDir`, deduplicated in first-seen order.
 *
 * Defaults to `scope: 'trailing'`, which picks the final contiguous run of
 * prose blocks containing context links (skipping trailing non-linking text and
 * bridging single-line transition labels or sibling/child subheadings inside a
 * headed citation section) so incidental historical citations earlier in a
 * reply stay out of handoffs.
 */
export function extractContextTargets(params: {
  readonly markdown: string
  readonly contextDir: string
  readonly cwd?: string | undefined
  readonly scope?: ExtractLinksScope | undefined
}): readonly MatchedContextTarget[] {
  if (params.markdown === '') return []
  const { prose, refs } = stripFencesAndCollectRefs(params.markdown)
  const pathsFromDestinations = (destinations: readonly string[]): readonly string[] => {
    const out: string[] = []
    for (const rawDest of destinations) {
      const target = parseMarkdownPathTarget(rawDest)
      if (target !== undefined) out.push(target.path)
    }
    return out
  }

  if ((params.scope ?? 'trailing') === 'all') {
    return matchContextTargets({
      targetPaths: pathsFromDestinations(scanProseDestinations(prose, refs)),
      contextDir: params.contextDir,
      cwd: params.cwd,
    })
  }

  const blocks = prose.split(/\n{2,}/)
  const blockPaths: (readonly string[])[] = []
  const blockHasMatch: boolean[] = []
  const blockHasAnyLink: boolean[] = []
  let lastMatchIndex = -1
  for (let i = 0; i < blocks.length; i += 1) {
    const destinations = scanProseDestinations(blocks[i]!, refs)
    const paths = pathsFromDestinations(destinations)
    const hasMatch = paths.length > 0 && matchContextTargets({
      targetPaths: paths,
      contextDir: params.contextDir,
      cwd: params.cwd,
    }).length > 0
    blockPaths.push(paths)
    blockHasMatch.push(hasMatch)
    blockHasAnyLink.push(destinations.length > 0)
    if (hasMatch) lastMatchIndex = i
  }
  if (lastMatchIndex < 0) return []

  let firstMatchIndex = lastMatchIndex
  while (firstMatchIndex > 0) {
    if (blockHasMatch[firstMatchIndex - 1]) {
      firstMatchIndex -= 1
      continue
    }
    if (firstMatchIndex >= 2 && blockHasMatch[firstMatchIndex - 2] && !blockHasAnyLink[firstMatchIndex - 1]) {
      const bridgeIndex = firstMatchIndex - 1
      if (isSingleLineLeadIn(blocks[bridgeIndex]!) || canBridgeHeading(blocks, blockHasMatch, bridgeIndex)) {
        firstMatchIndex -= 2
        continue
      }
    }
    break
  }
  const trailingPaths: string[] = []
  for (let i = firstMatchIndex; i <= lastMatchIndex; i += 1) {
    trailingPaths.push(...blockPaths[i]!)
  }
  return matchContextTargets({
    targetPaths: trailingPaths,
    contextDir: params.contextDir,
    cwd: params.cwd,
  })
}
