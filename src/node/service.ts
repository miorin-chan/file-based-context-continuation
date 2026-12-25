/**
 * Unified application service interface, shared request schemas/parsers, and
 * dual-modal text presenter shared by the `fbcc` CLI, stdio MCP server, and
 * DSH Plugin Host adapter.
 */

import {
  DEFAULT_CONTEXT_DIR,
  resolvePromptText,
  templateConfigFromOptionalString,
  validateContextDir,
  type TemplateConfig,
} from '../core/config.js'
import {
  ContextContinuationError,
  type ContextErrorCode,
} from '../core/errors.js'
import type { HandoffPayload } from '../core/handoff.js'
import type { ExtractLinksScope, MatchedContextTarget } from '../core/links.js'
import {
  executeContextRecords,
  extractNodeContextTargets,
  resolveContextPaths,
  resolveHandoffTarget,
  type ContextRecordsExecutionResult,
  type ParsedContextRecordsArgs,
} from './records.js'

/** Structured output returned by {@link ContextContinuationService.getPrompt}. */
export interface PromptExecutionResult {
  readonly ok: true
  readonly action: 'prompt'
  readonly contextDir: string
  readonly placeholderByDefault: boolean
  readonly prompt: string
}

/** Structured output returned by {@link ContextContinuationService.extractLinks}. */
export interface ExtractLinksExecutionResult {
  readonly ok: true
  readonly action: 'extract'
  readonly contextDir: string
  readonly scope: ExtractLinksScope
  readonly targets: readonly MatchedContextTarget[]
}

/** Structured output returned by {@link ContextContinuationService.prepareHandoff}. */
export interface HandoffExecutionResult extends HandoffPayload {
  readonly ok: true
  readonly action: 'handoff'
}

/** Discriminated union of all structured outputs across the four service operations. */
export type ContextExecutionResult =
  | PromptExecutionResult
  | ContextRecordsExecutionResult
  | ExtractLinksExecutionResult
  | HandoffExecutionResult

/** Dual-modal formatted representation consumed by CLI, MCP, and DSH tool rendering. */
export interface FormattedContextOutput {
  readonly lines: readonly string[]
  readonly warnings: readonly string[]
  readonly exitCode: 0 | 1
  readonly text: string
}

/** Parsed input for {@link ContextContinuationService.extractLinks}. */
export interface ParsedExtractLinksArgs {
  readonly markdown: string
  readonly scope?: ExtractLinksScope
  readonly verifyOnDisk?: boolean
}

/** Exactly one handoff input source. */
export type HandoffSource =
  | { readonly kind: 'markdown'; readonly markdown: string; readonly scope?: ExtractLinksScope }
  | { readonly kind: 'task'; readonly task: string }
  | { readonly kind: 'paths'; readonly paths: readonly string[] }

/** Parsed input for {@link ContextContinuationService.prepareHandoff}. */
export interface ParsedHandoffArgs {
  readonly source: HandoffSource
  readonly opening?: TemplateConfig
  readonly locale?: string
}

/** Configuration bound to a {@link ContextContinuationService} instance. */
export interface ContextServiceConfig {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault?: boolean
  readonly prompt?: TemplateConfig
  readonly opening?: TemplateConfig
  readonly locale?: string
  readonly surface?: 'tool' | 'cli'
}

/** Unified four-operation application interface over Node filesystem primitives. */
export interface ContextContinuationService {
  getPrompt(overrides?: {
    readonly contextDir?: string
    readonly placeholderByDefault?: boolean
    readonly prompt?: TemplateConfig
  }): PromptExecutionResult
  executeRecords(
    args: ParsedContextRecordsArgs,
    overrides?: {
      readonly rootDir?: string
      readonly contextDir?: string
      readonly archiveRootDir?: string
      readonly placeholderByDefault?: boolean
    },
  ): ContextRecordsExecutionResult
  extractLinks(
    args: ParsedExtractLinksArgs,
    overrides?: {
      readonly rootDir?: string
      readonly contextDir?: string
    },
  ): ExtractLinksExecutionResult
  prepareHandoff(
    args: ParsedHandoffArgs,
    overrides?: {
      readonly rootDir?: string
      readonly contextDir?: string
    },
  ): HandoffExecutionResult
}

/** Shared JSON Schema for `context_extract_links` parameters. */
export const CONTEXT_EXTRACT_LINKS_PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['markdown'],
  properties: {
    markdown: {
      type: 'string',
      description: 'Assistant reply or Markdown text to scan.',
    },
    scope: {
      type: 'string',
      enum: ['trailing', 'all'],
      description: 'Scan only the trailing citation cluster (default) or the full document.',
    },
    verifyOnDisk: {
      type: 'boolean',
      description: 'Verify links on disk (upgrade bare directories to trailing "/" and filter escaping symlinks). Defaults to true.',
    },
  },
} as const

/** Shared JSON Schema for `context_prepare_handoff` parameters. */
export const CONTEXT_PREPARE_HANDOFF_PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    markdown: {
      type: 'string',
      description: 'Markdown text containing context file or directory links.',
    },
    task: {
      type: 'string',
      description: 'Active task directory name, slug, or path.',
    },
    paths: {
      type: 'array',
      items: { type: 'string' },
      description: 'Explicit file or directory paths inside the context directory.',
    },
    openingTemplate: {
      type: 'string',
      description: 'Custom opening prompt template (empty string disables opening text).',
    },
    locale: {
      type: 'string',
      description: 'Locale code for default opening text.',
    },
    scope: {
      type: 'string',
      enum: ['trailing', 'all'],
      description: 'Link extraction scope when using markdown: trailing (default) or all.',
    },
  },
} as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function previewList(items: readonly string[], limit = 5): string {
  const shown = items.slice(0, limit).join(', ')
  return items.length > limit ? `${shown}, +${items.length - limit} more` : shown
}

function parseScope(value: unknown): { readonly ok: true; readonly value: ExtractLinksScope | undefined } | { readonly ok: false; readonly message: string } {
  if (value === undefined) return { ok: true, value: undefined }
  if (value === 'trailing' || value === 'all') return { ok: true, value }
  return { ok: false, message: 'Argument "scope" must be "trailing" or "all".' }
}

function parseTemplateConfigObject(
  value: unknown,
  field: string,
): { readonly ok: true; readonly value: TemplateConfig } | { readonly ok: false; readonly message: string } {
  if (!isPlainObject(value)) {
    return { ok: false, message: `Argument "${field}" must be a TemplateConfig object.` }
  }
  const mode = value.mode
  if (mode === 'builtin') return { ok: true, value: { mode: 'builtin' } }
  if (mode === 'disabled') return { ok: true, value: { mode: 'disabled' } }
  if (mode === 'custom') {
    if (typeof value.template !== 'string' || value.template.trim() === '') {
      return { ok: false, message: `Argument "${field}.template" must be a non-empty string when mode is "custom".` }
    }
    return { ok: true, value: { mode: 'custom', template: value.template } }
  }
  return { ok: false, message: `Argument "${field}.mode" must be "builtin", "disabled", or "custom".` }
}

/** Validate and narrow untrusted `extractLinks` arguments. */
export function parseExtractLinksArgs(
  raw: unknown,
): { readonly ok: true; readonly value: ParsedExtractLinksArgs } | { readonly ok: false; readonly code: ContextErrorCode; readonly message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'invalid-input', message: 'Arguments must be an object.' }
  }
  if (typeof raw.markdown !== 'string') {
    return { ok: false, code: 'invalid-input', message: 'Missing required string argument "markdown".' }
  }
  const scope = parseScope(raw.scope)
  if (!scope.ok) return { ok: false, code: 'invalid-input', message: scope.message }
  if (raw.verifyOnDisk !== undefined && typeof raw.verifyOnDisk !== 'boolean') {
    return { ok: false, code: 'invalid-input', message: 'Argument "verifyOnDisk" must be a boolean.' }
  }
  return {
    ok: true,
    value: {
      markdown: raw.markdown,
      ...(scope.value !== undefined ? { scope: scope.value } : {}),
      ...(raw.verifyOnDisk !== undefined ? { verifyOnDisk: raw.verifyOnDisk } : {}),
    },
  }
}

/** Validate and narrow untrusted `prepareHandoff` arguments. */
export function parseHandoffArgs(
  raw: unknown,
  options?: {
    readonly allowedSources?: readonly HandoffSource['kind'][]
    readonly allowDelimitedPathsString?: boolean
  },
): { readonly ok: true; readonly value: ParsedHandoffArgs } | { readonly ok: false; readonly code: ContextErrorCode; readonly message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'invalid-input', message: 'Arguments must be an object.' }
  }
  const allowedSources = options?.allowedSources ?? (['markdown', 'task', 'paths'] as const)
  const allowedSet = new Set<HandoffSource['kind']>(allowedSources)

  const scope = parseScope(raw.scope)
  if (!scope.ok) return { ok: false, code: 'invalid-input', message: scope.message }

  if (raw.locale !== undefined && typeof raw.locale !== 'string') {
    return { ok: false, code: 'invalid-input', message: 'Argument "locale" must be a string.' }
  }

  const hasOpening = raw.opening !== undefined
  const hasOpeningTemplate = raw.openingTemplate !== undefined
  if (hasOpening && hasOpeningTemplate) {
    return { ok: false, code: 'invalid-input', message: 'Specify at most one of "opening" or "openingTemplate".' }
  }
  let opening: TemplateConfig | undefined
  if (hasOpening) {
    const parsedOpening = parseTemplateConfigObject(raw.opening, 'opening')
    if (!parsedOpening.ok) return { ok: false, code: 'invalid-input', message: parsedOpening.message }
    opening = parsedOpening.value
  } else if (hasOpeningTemplate) {
    if (typeof raw.openingTemplate !== 'string') {
      return { ok: false, code: 'invalid-input', message: 'Argument "openingTemplate" must be a string.' }
    }
    opening = templateConfigFromOptionalString(raw.openingTemplate)
  }

  const candidates: HandoffSource[] = []
  if (raw.markdown !== undefined) {
    if (typeof raw.markdown !== 'string') {
      return { ok: false, code: 'invalid-input', message: 'Argument "markdown" must be a string.' }
    }
    candidates.push({
      kind: 'markdown',
      markdown: raw.markdown,
      ...(scope.value !== undefined ? { scope: scope.value } : {}),
    })
  }
  if (raw.task !== undefined) {
    if (typeof raw.task !== 'string' || raw.task.trim() === '') {
      return { ok: false, code: 'invalid-input', message: 'handoff "task" must be a non-empty string.' }
    }
    candidates.push({ kind: 'task', task: raw.task.trim() })
  }
  if (raw.paths !== undefined) {
    let list: string[]
    if (Array.isArray(raw.paths)) {
      if (raw.paths.length === 0 || !raw.paths.every(item => typeof item === 'string' && item.trim() !== '')) {
        return { ok: false, code: 'invalid-input', message: 'handoff "paths" must be a non-empty string array.' }
      }
      list = raw.paths.map(item => (item as string).trim())
    } else if (options?.allowDelimitedPathsString && typeof raw.paths === 'string') {
      list = raw.paths.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
      if (list.length === 0) {
        return { ok: false, code: 'invalid-input', message: 'handoff "paths" must contain at least one path.' }
      }
    } else {
      return { ok: false, code: 'invalid-input', message: 'handoff "paths" must be a non-empty string array.' }
    }
    candidates.push({ kind: 'paths', paths: list })
  }

  const allowedLabel = allowedSources.map(kind => `"${kind}"`).join(', ')
  if (candidates.length !== 1) {
    return {
      ok: false,
      code: 'invalid-input',
      message: `handoff requires exactly one of ${allowedLabel}.`,
    }
  }
  const source = candidates[0]!
  if (!allowedSet.has(source.kind)) {
    return {
      ok: false,
      code: 'invalid-input',
      message: `handoff source "${source.kind}" is not allowed; expected one of ${allowedLabel}.`,
    }
  }

  return {
    ok: true,
    value: {
      source,
      ...(opening !== undefined ? { opening } : {}),
      ...(raw.locale !== undefined ? { locale: raw.locale } : {}),
    },
  }
}

/** Format any structured service result into lines, stderr warnings, exit code, and combined text. */
export function formatContextResult(result: ContextExecutionResult): FormattedContextOutput {
  const finish = (
    lines: readonly string[],
    warnings: readonly string[] = [],
    exitCode: 0 | 1 = 0,
  ): FormattedContextOutput => ({
    lines,
    warnings,
    exitCode,
    text: [...lines, ...warnings].join('\n'),
  })

  switch (result.action) {
    case 'prompt':
      return finish(result.prompt === '' ? [] : [result.prompt])
    case 'extract':
      return finish(result.targets.map(target => target.mention))
    case 'handoff':
      return finish(result.promptText === '' ? [] : [result.promptText])
    case 'list': {
      if (result.records.length === 0) {
        return finish([`No active context records under ${result.contextDir}/.`])
      }
      const lines = [
        `Active records under ${result.contextDir}/:`,
        ...result.records.map((record) => {
          const flags = [
            record.status,
            record.hasPlaceholder ? 'placeholder' : '',
            record.scratchEntries > 0 ? `scratch=${record.scratchEntries}` : '',
          ].filter(Boolean).join(', ')
          return `- ${record.name}${flags ? ` [${flags}]` : ''} — ${record.title} (${record.files.length} file(s))`
        }),
      ]
      return finish(lines)
    }
    case 'create': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const marker = result.placeholderPath !== undefined ? ` (placeholder: ${result.placeholderPath})` : ''
      const lines = [`${prefix}Created ${result.readmePath}${marker}`]
      if (result.nextStep !== undefined) lines.push(`${prefix}Next: ${result.nextStep}`)
      return finish(lines)
    }
    case 'establish': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const notes = [
        result.hadPlaceholder ? 'removed .deadbeef' : 'no .deadbeef marker',
        result.updatedStatus ? 'status promoted' : 'status unchanged',
      ].join(', ')
      return finish([`${prefix}Established ${result.taskDir} (${notes})`])
    }
    case 'archive': {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      const label = result.bucket === 'deadbeef' ? 'Archived placeholder' : 'Archived'
      const lines = [`${prefix}${label} ${result.source} -> ${result.destination} (${result.bucket})`]
      if (result.droppedScratchEntries.length > 0) {
        lines.push(`${prefix}Dropped ${result.droppedScratchEntries.length} scratch entry(ies).`)
      }
      const warnings = result.externalReferences.map(
        ref => `${prefix}warning: external reference to ${result.source} at ${ref.file}:${ref.line} (update to ${result.destination})`,
      )
      return finish(lines, warnings)
    }
    case 'audit': {
      const warnings: string[] = []
      for (const dup of result.duplicates) {
        warnings.push(`duplicate: ${dup.taskDir} also exists at ${dup.archiveDir}`)
      }
      for (const item of result.nonEmptyScratch) {
        warnings.push(`non-empty scratch: ${item.scratchDir} (${item.entries.length} entries: ${previewList(item.entries)})`)
      }
      for (const item of result.placeholders) {
        const state = item.assessment.looksLikePlaceholder
          ? `unestablished (${item.assessment.substantiveLines} line(s), ${item.assessment.substantiveChars} char(s) beyond template)`
          : `established: ${item.assessment.reasons.join('; ')}`
        warnings.push(`warning: placeholder ${item.taskDir} (${state})`)
      }
      if (result.duplicates.length > 0 || result.nonEmptyScratch.length > 0) {
        warnings.push(
          `audit failed (${result.contextDir}/): ${result.duplicates.length} duplicate(s), ${result.nonEmptyScratch.length} non-empty scratch dir(s), ${result.placeholders.length} placeholder warning(s)`,
        )
        return finish([], warnings, 1)
      }
      return finish(
        [`ok: 0 duplicate(s), 0 non-empty scratch dir(s), ${result.placeholders.length} placeholder warning(s) (${result.contextDir}/)`],
        warnings,
        0,
      )
    }
  }
}

/** Create a unified {@link ContextContinuationService} bound to static or dynamic config. */
export function createContextContinuationService(
  configOrGetter: ContextServiceConfig | (() => ContextServiceConfig) = {},
): ContextContinuationService {
  const readConfig = (): ContextServiceConfig =>
    typeof configOrGetter === 'function' ? configOrGetter() : configOrGetter

  return {
    getPrompt(overrides) {
      const cfg = readConfig()
      const rawDir = overrides?.contextDir ?? cfg.contextDir ?? DEFAULT_CONTEXT_DIR
      const checked = validateContextDir(rawDir)
      if (!checked.ok) {
        throw new ContextContinuationError('invalid-input', `Invalid context directory "${rawDir}": ${checked.reason}`)
      }
      const placeholderByDefault = overrides?.placeholderByDefault ?? (cfg.placeholderByDefault === true)
      const prompt = resolvePromptText({
        contextDir: checked.normalized,
        placeholderByDefault,
        prompt: overrides?.prompt ?? cfg.prompt,
      })
      return {
        ok: true,
        action: 'prompt',
        contextDir: checked.normalized,
        placeholderByDefault,
        prompt,
      }
    },

    executeRecords(args, overrides) {
      const cfg = readConfig()
      return executeContextRecords(args, {
        rootDir: overrides?.rootDir ?? cfg.rootDir ?? process.cwd(),
        contextDir: overrides?.contextDir ?? cfg.contextDir ?? DEFAULT_CONTEXT_DIR,
        archiveRootDir: overrides?.archiveRootDir ?? cfg.archiveRootDir,
        placeholderByDefault: overrides?.placeholderByDefault ?? (cfg.placeholderByDefault === true),
        surface: cfg.surface ?? 'tool',
      })
    },

    extractLinks(args, overrides) {
      const cfg = readConfig()
      const rootDir = overrides?.rootDir ?? cfg.rootDir ?? process.cwd()
      const contextDir = overrides?.contextDir ?? cfg.contextDir ?? DEFAULT_CONTEXT_DIR
      const scope = args.scope ?? 'trailing'
      const paths = resolveContextPaths({ rootDir, contextDir })
      const targets = extractNodeContextTargets({
        rootDir: paths.rootDir,
        contextDir: paths.contextDir,
        markdown: args.markdown,
        scope,
        verifyOnDisk: args.verifyOnDisk ?? true,
      })
      return {
        ok: true,
        action: 'extract',
        contextDir: paths.contextDir,
        scope,
        targets,
      }
    },

    prepareHandoff(args, overrides) {
      const cfg = readConfig()
      const rootDir = overrides?.rootDir ?? cfg.rootDir ?? process.cwd()
      const contextDir = overrides?.contextDir ?? cfg.contextDir ?? DEFAULT_CONTEXT_DIR
      const opening = args.opening ?? cfg.opening
      const locale = args.locale ?? cfg.locale
      const base = {
        rootDir,
        contextDir,
        ...(opening !== undefined ? { opening } : {}),
        ...(locale !== undefined ? { locale } : {}),
      }
      const payload = args.source.kind === 'markdown'
        ? resolveHandoffTarget({
          ...base,
          markdown: args.source.markdown,
          scope: args.source.scope,
        })
        : args.source.kind === 'task'
          ? resolveHandoffTarget({ ...base, task: args.source.task })
          : resolveHandoffTarget({ ...base, paths: args.source.paths })
      return {
        ok: true,
        action: 'handoff',
        ...payload,
      }
    },
  }
}
