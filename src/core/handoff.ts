/**
 * Pure handoff payload composer turning matched context files and an optional
 * opening prompt into a portable new-session prompt string.
 */

import { defaultOpeningForLocale, normalizeContextDir, resolveOpeningText } from './config.js'
import type { MatchedContextFile } from './links.js'

/** Structured handoff payload shared across CLI, MCP, and GUI adapters. */
export interface HandoffPayload {
  readonly contextDir: string
  readonly files: readonly MatchedContextFile[]
  readonly openingText: string
  readonly promptText: string
}

/** Compose `@file` mentions and the resolved opening prompt into one handoff payload. */
export function composeHandoffPayload(params: {
  readonly files: readonly MatchedContextFile[]
  readonly contextDir?: string
  readonly openingTemplate?: string
  readonly hasOpeningOverride?: boolean
  readonly locale?: string
}): HandoffPayload {
  const contextDir = normalizeContextDir(params.contextDir)
  const localizedDefaultOpening = defaultOpeningForLocale(params.locale)
  const hasOpeningOverride = params.hasOpeningOverride ?? (params.openingTemplate !== undefined)
  const openingText = resolveOpeningText({
    contextDir,
    configuredOpening: params.openingTemplate ?? '',
    hasOpeningOverride,
    localizedDefaultOpening,
  })
  if (params.files.length === 0) {
    return { contextDir, files: [], openingText, promptText: '' }
  }
  const mentions = params.files.map(file => file.mention).join(' ')
  const promptText = openingText === '' ? mentions : `${mentions}\n\n${openingText}`
  return { contextDir, files: params.files, openingText, promptText }
}
