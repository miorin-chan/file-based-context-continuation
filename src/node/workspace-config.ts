/**
 * Reads and atomically writes `<rootDir>/.dsh/context-continuation.json`.
 *
 * Reads fail open to `{}` so a missing, unreadable, or malformed repository
 * file never breaks prompt assembly, tools, or session creation. Writes
 * validate strictly, serialize keys in canonical order, and remove the file
 * when all workspace overrides are cleared.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_CONTEXT_DIR,
  WORKSPACE_CONFIG_RELATIVE_PATH,
  applyWorkspaceContextPatch,
  isArchiveInsideContextDir,
  isEmptyWorkspaceContextConfig,
  parseWorkspaceContextConfig,
  parseWorkspaceContextPatch,
  type WorkspaceContextConfig,
} from '../core/config.js'
import { ContextContinuationError } from '../core/errors.js'

interface CachedWorkspaceConfig {
  readonly mtimeMs: number
  readonly size: number
  readonly config: WorkspaceContextConfig
}

const configCache = new Map<string, CachedWorkspaceConfig>()

/** Absolute path of `.dsh/context-continuation.json` for `rootDir`. */
export function workspaceContextConfigPath(rootDir: string): string {
  return join(resolve(rootDir), WORKSPACE_CONFIG_RELATIVE_PATH)
}

/** Read and cache `<rootDir>/.dsh/context-continuation.json`, degrading to `{}` on error. */
export function readWorkspaceContextConfig(rootDir: string): WorkspaceContextConfig {
  const filePath = workspaceContextConfigPath(rootDir)
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(filePath)
  } catch {
    configCache.delete(filePath)
    return {}
  }
  if (!stats.isFile()) {
    configCache.delete(filePath)
    return {}
  }
  const cached = configCache.get(filePath)
  if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.config
  }
  let config: WorkspaceContextConfig = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    config = parseWorkspaceContextConfig(parsed)
  } catch {
    config = {}
  }
  configCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, config })
  return config
}

/** Validate and atomically write `<rootDir>/.dsh/context-continuation.json`, unlinking when empty. */
export function writeWorkspaceContextConfig(
  rootDir: string,
  next: WorkspaceContextConfig,
): WorkspaceContextConfig {
  const validated = parseWorkspaceContextPatch(next)
  if (!validated.ok) {
    throw new ContextContinuationError('invalid-input', validated.message)
  }
  const normalized = applyWorkspaceContextPatch({}, validated.value)
  const effectiveContextDir = normalized.contextDir ?? DEFAULT_CONTEXT_DIR
  const effectiveArchiveRootDir = normalized.archiveRootDir ?? DEFAULT_ARCHIVE_DIR
  if (isArchiveInsideContextDir(effectiveContextDir, effectiveArchiveRootDir)) {
    throw new ContextContinuationError(
      'invalid-input',
      `Archive directory "${effectiveArchiveRootDir}/${effectiveContextDir}" cannot resolve inside context directory "${effectiveContextDir}".`,
    )
  }
  const filePath = workspaceContextConfigPath(rootDir)
  if (isEmptyWorkspaceContextConfig(normalized)) {
    rmSync(filePath, { force: true })
    configCache.delete(filePath)
    return {}
  }

  mkdirSync(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
    renameSync(temporary, filePath)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error
  }
  try {
    const stats = statSync(filePath)
    configCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, config: normalized })
  } catch {
    configCache.delete(filePath)
  }
  return normalized
}
