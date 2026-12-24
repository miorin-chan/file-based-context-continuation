/**
 * Pure handoff payload composer turning matched context paths and an optional
 * opening prompt into a portable new-session prompt string.
 */

import { defaultOpeningForLocale, normalizeContextDir, resolveOpeningText } from './config.js'
import type { MatchedContextTarget } from './links.js'

/** Structured handoff payload shared across CLI, MCP, and GUI adapters. */
export interface HandoffPayload {
  readonly contextDir: string
  readonly targets: readonly MatchedContextTarget[]
  readonly openingText: string
  readonly promptText: string
}

/** Compose `@path` mentions and the resolved opening prompt into one handoff payload. */
export function composeHandoffPayload(params: {
  readonly targets: readonly MatchedContextTarget[]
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
  if (params.targets.length === 0) {
    return { contextDir, targets: [], openingText, promptText: '' }
  }
  const mentions = params.targets.map(target => target.mention).join(' ')
  const promptText = openingText === '' ? mentions : `${mentions}\n\n${openingText}`
  return { contextDir, targets: params.targets, openingText, promptText }
}
