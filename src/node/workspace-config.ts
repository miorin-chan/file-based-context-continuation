/**
 * Reads, initializes, and atomically writes `<rootDir>/.fbcc/config.json`.
 *
 * Reads fail open to `{}` so an unreadable or malformed repository file never
 * breaks prompt assembly, tools, or session creation. Locating a workspace
 * rejects a `.fbcc/` folder without the file, since its records would look gone. Writes
 * validate strictly and serialize keys in canonical order. Clearing every
 * override leaves `{}`, because the file also marks the workspace as opted in.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  CONTAINED_LAYOUT,
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_CONTEXT_DIR,
  WORKSPACE_CONFIG_RELATIVE_PATH,
  WORKSPACE_HOME_DIR,
  applyWorkspaceContextPatch,
  composeArchiveRef,
  isArchiveInsideContextDir,
  parseWorkspaceContextConfig,
  parseWorkspaceContextPatch,
  type WorkspaceContextConfig,
  type WorkspaceContextPatch,
} from '../core/config.js'
import { ContextContinuationError } from '../core/errors.js'
import { countRecords, resolveContextPaths } from './records.js'

interface CachedWorkspaceConfig {
  readonly mtimeMs: number
  readonly size: number
  readonly config: WorkspaceContextConfig
}

const configCache = new Map<string, CachedWorkspaceConfig>()

/** Absolute path of `.fbcc/config.json` for `rootDir`. */
export function workspaceContextConfigPath(rootDir: string): string {
  return join(resolve(rootDir), WORKSPACE_CONFIG_RELATIVE_PATH)
}

/**
 * Whether `dir` is a workspace. A `.fbcc/` folder that lost its `config.json` is an error: only that
 * file says where the records are, so guessing would show an empty list and write to the wrong place.
 */
export function isWorkspaceRoot(dir: string): boolean {
  if (statSync(workspaceContextConfigPath(dir), { throwIfNoEntry: false })?.isFile()) return true
  if (!statSync(join(dir, WORKSPACE_HOME_DIR), { throwIfNoEntry: false })?.isDirectory()) return false
  const contained = Object.values(CONTAINED_LAYOUT).some(path => existsSync(join(dir, path)))
  throw new ContextContinuationError(
    'not-found',
    `${join(dir, WORKSPACE_CONFIG_RELATIVE_PATH)} is missing, so the location of the records is unknown. Run "fbcc init${contained ? ' --contained' : ''}" in ${dir} to restore it.`,
  )
}

function findWorkspaceRoot(startPath: string): string | undefined {
  let dir = startPath
  while (true) {
    if (isWorkspaceRoot(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Locate the workspace that keeps records for `workspace`, any existing path in a project, or for
 * `baseDir` when omitted: the nearest directory at or above it with `.fbcc/config.json`.
 * Only an omitted `workspace` falls back to `baseDir`, so a wrong path never writes to another project.
 */
export function resolveWorkspaceRoot(baseDir: string, workspace?: string): string {
  const base = resolve(baseDir)
  if (workspace === undefined) return findWorkspaceRoot(base) ?? base
  if (workspace.trim() === '') {
    throw new ContextContinuationError('invalid-input', 'Argument "workspace" must be a non-empty path.')
  }
  const target = resolve(base, workspace.trim())
  if (!existsSync(target)) {
    throw new ContextContinuationError('not-found', `Workspace path does not exist: ${target}`)
  }
  const found = findWorkspaceRoot(target)
  if (found === undefined) {
    throw new ContextContinuationError(
      'not-found',
      `No ${WORKSPACE_HOME_DIR}/ folder at or above ${target}. Omit "workspace" to use the current one, or run "fbcc init" in the project first.`,
    )
  }
  return found
}

/**
 * Spell a workspace's `contextDir` for text and links read from `baseDir`: unchanged when `baseDir`
 * is the workspace itself, absolute when the workspace was found elsewhere.
 */
export function contextPathFrom(baseDir: string, workspaceRoot: string, contextDir: string): string {
  return resolve(baseDir) === workspaceRoot ? contextDir : resolve(workspaceRoot, contextDir)
}

/** Read and cache `<rootDir>/.fbcc/config.json`, degrading to `{}` on error. */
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

function normalizeStrictConfig(raw: unknown): WorkspaceContextConfig {
  const validated = parseWorkspaceContextPatch(raw)
  if (!validated.ok) {
    throw new ContextContinuationError('invalid-input', validated.message)
  }
  const config = applyWorkspaceContextPatch({}, validated.value)
  const contextDir = config.contextDir ?? DEFAULT_CONTEXT_DIR
  const archiveRootDir = config.archiveRootDir ?? DEFAULT_ARCHIVE_DIR
  if (isArchiveInsideContextDir(contextDir, archiveRootDir)) {
    throw new ContextContinuationError(
      'invalid-input',
      `Archive directory "${composeArchiveRef(archiveRootDir, contextDir)}" cannot resolve inside context directory "${contextDir}".`,
    )
  }
  return config
}

/** Validate and atomically write `<rootDir>/.fbcc/config.json`. */
export function writeWorkspaceContextConfig(
  rootDir: string,
  next: WorkspaceContextConfig,
): WorkspaceContextConfig {
  const normalized = normalizeStrictConfig(next)
  const filePath = workspaceContextConfigPath(rootDir)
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

/** Structured result returned by {@link initWorkspaceContext}. */
export interface InitWorkspaceResult {
  readonly ok: true
  readonly action: 'init'
  readonly status: 'created' | 'updated' | 'unchanged'
  readonly configPath: string
  readonly config: WorkspaceContextConfig
  readonly contextDir: string
  readonly archiveDir: string
  readonly dryRun: boolean
}

/** Read the config for `init`, which must not overwrite content that ordinary reads would ignore. */
function readConfigForInit(rootDir: string): WorkspaceContextConfig | undefined {
  const filePath = workspaceContextConfigPath(rootDir)
  if (!existsSync(filePath)) return undefined
  try {
    return normalizeStrictConfig(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new ContextContinuationError(
      'invalid-input',
      `Cannot initialize over invalid ${WORKSPACE_CONFIG_RELATIVE_PATH}: ${reason}`,
      { cause: error },
    )
  }
}

/**
 * Create or update `<rootDir>/.fbcc/config.json`, changing only the keys in `patch`.
 * Refuses a directory change that would hide records still stored in the previous location.
 */
export async function initWorkspaceContext(params: {
  readonly rootDir: string
  readonly patch?: WorkspaceContextPatch
  readonly dryRun?: boolean
}): Promise<InitWorkspaceResult> {
  const { rootDir, patch = {}, dryRun = false } = params
  const existing = readConfigForInit(rootDir)
  const current = existing ?? {}
  const next = normalizeStrictConfig(applyWorkspaceContextPatch(current, patch))
  const before = resolveContextPaths({ rootDir, ...current })
  const after = resolveContextPaths({ rootDir, ...next })

  const counts = await countRecords(before)
  const archived = counts.archivedFormal + counts.archivedDeadbeef
  const moves = [
    ...(before.contextDirAbs !== after.contextDirAbs && counts.active > 0
      ? [`${before.contextRef}/ (${counts.active} active) to ${after.contextRef}/`]
      : []),
    ...(before.archiveBaseAbs !== after.archiveBaseAbs && archived > 0
      ? [`${before.archiveBaseRef}/ (${archived} archived) to ${after.archiveBaseRef}/`]
      : []),
  ]
  if (moves.length > 0) {
    throw new ContextContinuationError(
      'already-exists',
      `Records exist in the current location. Move ${moves.join(' and ')}, then run init again.`,
    )
  }

  const status = existing === undefined
    ? 'created'
    : JSON.stringify(existing) === JSON.stringify(next) ? 'unchanged' : 'updated'
  if (!dryRun && status !== 'unchanged') writeWorkspaceContextConfig(rootDir, next)
  return {
    ok: true,
    action: 'init',
    status,
    configPath: WORKSPACE_CONFIG_RELATIVE_PATH,
    config: next,
    contextDir: after.contextRef,
    archiveDir: after.archiveBaseRef,
    dryRun,
  }
}
