/**
 * Pure handoff payload composer turning matched context paths and an optional
 * opening prompt into a portable new-session prompt string.
 */

import { normalizeContextDir, resolveOpeningText, type TemplateConfig } from './config.js'
import type { MatchedContextTarget } from './links.js'

/** Structured handoff payload shared across CLI, MCP, and GUI adapters. */
export interface HandoffPayload {
  readonly contextDir: string
  readonly targets: readonly MatchedContextTarget[]
  readonly openingText: string
  readonly promptText: string
  readonly archived?: boolean
}

/** Compose `@path` mentions and the resolved opening prompt into one handoff payload. */
export function composeHandoffPayload(params: {
  readonly targets: readonly MatchedContextTarget[]
  readonly contextDir?: string
  readonly opening?: TemplateConfig
  readonly locale?: string
  readonly archived?: boolean
}): HandoffPayload {
  const contextDir = normalizeContextDir(params.contextDir)
  const openingText = resolveOpeningText({
    contextDir,
    opening: params.opening,
    locale: params.locale,
    archived: params.archived,
  })
  const archivedFlag = params.archived ? { archived: true } : {}
  if (params.targets.length === 0) {
    return { contextDir, targets: [], openingText, promptText: '', ...archivedFlag }
  }
  const mentions = params.targets.map(target => target.mention).join(' ')
  const promptText = openingText === '' ? mentions : `${mentions}\n\n${openingText}`
  return { contextDir, targets: params.targets, openingText, promptText, ...archivedFlag }
}
