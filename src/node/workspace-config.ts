/**
 * Reads, initializes, and atomically writes `<rootDir>/.kanon/fbcc.json`.
 *
 * The file says where records are stored, so a missing file beside contained
 * `.kanon/tasks/` or `.kanon/archive/` directories, or an invalid file, is an
 * error: falling back to defaults would make existing records look gone. Reads
 * and writes share one strict validation, and writes serialize keys in
 * canonical order. Clearing every override leaves `{}`, because the file also
 * marks the workspace as opted in.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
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

const MAX_WORKSPACE_CONFIG_BYTES = 64 * 1024
const configCache = new Map<string, CachedWorkspaceConfig>()

function assertRegularWorkspaceConfigPaths(rootDir: string): string {
  const resolvedRoot = resolve(rootDir)
  const homeDir = join(resolvedRoot, WORKSPACE_HOME_DIR)
  const homeStat = lstatSync(homeDir, { throwIfNoEntry: false })
  if (homeStat !== undefined && (homeStat.isSymbolicLink() || !homeStat.isDirectory())) {
    throw new ContextContinuationError('invalid-input', `Cannot use ${homeDir}: must be a real directory, not a symlink or file.`)
  }
  const filePath = workspaceContextConfigPath(resolvedRoot)
  const fileStat = lstatSync(filePath, { throwIfNoEntry: false })
  if (fileStat !== undefined && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new ContextContinuationError('invalid-input', `Cannot use ${filePath}: must be a regular file, not a symlink or directory.`)
  }
  return filePath
}

/** Absolute path of `.kanon/fbcc.json` for `rootDir`. */
export function workspaceContextConfigPath(rootDir: string): string {
  return join(resolve(rootDir), WORKSPACE_CONFIG_RELATIVE_PATH)
}

/**
 * Whether `dir` is an FBCC workspace. `.kanon/` is shared with sibling tools
 * (such as `agents/` and `repositories.json`), so only `.kanon/fbcc.json` opts
 * in, and missing `fbcc.json` is an error only when contained `.kanon/tasks/`
 * or `.kanon/archive/` directories are already present.
 */
export function isWorkspaceRoot(dir: string): boolean {
  if (lstatSync(workspaceContextConfigPath(dir), { throwIfNoEntry: false }) !== undefined) return true
  if (!statSync(join(dir, WORKSPACE_HOME_DIR), { throwIfNoEntry: false })?.isDirectory()) return false
  const contained = Object.values(CONTAINED_LAYOUT).some(path => lstatSync(join(dir, path), { throwIfNoEntry: false }) !== undefined)
  if (!contained) return false
  throw new ContextContinuationError(
    'not-found',
    `${join(dir, WORKSPACE_CONFIG_RELATIVE_PATH)} is missing, so the location of the records is unknown. Run "fbcc init --contained" in ${dir} to restore it.`,
  )
}

/** Located workspace status distinguishing enabled and disabled directories. */
export interface LocatedWorkspace {
  readonly rootDir: string
  readonly enabled: boolean
}

/**
 * Inspect whether `options.workspace` (or `baseDir` when omitted) itself has `.kanon/fbcc.json`.
 * Never walks upward into parent directories.
 */
export function locateWorkspace(
  baseDir: string,
  options?: { readonly workspace?: string },
): LocatedWorkspace {
  const base = resolve(baseDir)
  if (options?.workspace === undefined) {
    return { rootDir: base, enabled: isWorkspaceRoot(base) }
  }
  if (options.workspace.trim() === '') {
    throw new ContextContinuationError('invalid-input', 'Argument "workspace" must be a non-empty path.')
  }
  const target = resolve(base, options.workspace.trim())
  const stats = statSync(target, { throwIfNoEntry: false })
  if (!stats) {
    throw new ContextContinuationError('not-found', `Workspace path does not exist: ${target}`)
  }
  if (!stats.isDirectory() || !isWorkspaceRoot(target)) {
    throw new ContextContinuationError(
      'not-found',
      `Context continuation is not enabled in ${target} (${WORKSPACE_CONFIG_RELATIVE_PATH} not found). Run "fbcc init" in ${target} first.`,
    )
  }
  return { rootDir: target, enabled: true }
}

/**
 * Require `.kanon/fbcc.json` directly in `workspace` (or `baseDir` when omitted).
 */
export function resolveWorkspaceRoot(baseDir: string, workspace?: string): string {
  const located = locateWorkspace(baseDir, { workspace })
  if (!located.enabled) {
    throw new ContextContinuationError(
      'not-found',
      `Context continuation is not enabled in ${located.rootDir} (${WORKSPACE_CONFIG_RELATIVE_PATH} not found). Run "fbcc init" in ${located.rootDir} first.`,
    )
  }
  return located.rootDir
}

/** Read and cache `<rootDir>/.kanon/fbcc.json`. Returns `{}` only when there is no file, and rejects invalid content. */
export function readWorkspaceContextConfig(rootDir: string): WorkspaceContextConfig {
  const filePath = workspaceContextConfigPath(rootDir)
  try {
    assertRegularWorkspaceConfigPaths(rootDir)
    const stats = lstatSync(filePath, { throwIfNoEntry: false })
    if (!stats) {
      configCache.delete(filePath)
      return {}
    }
    if (stats.size > MAX_WORKSPACE_CONFIG_BYTES) {
      throw new ContextContinuationError('invalid-input', `exceeds ${MAX_WORKSPACE_CONFIG_BYTES} bytes.`)
    }
    const cached = configCache.get(filePath)
    if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.config
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(filePath))
    const config = normalizeStrictConfig(JSON.parse(text))
    configCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, config })
    return config
  } catch (error) {
    configCache.delete(filePath)
    const reason = error instanceof Error ? error.message : String(error)
    throw new ContextContinuationError(
      'invalid-input',
      reason.startsWith(`Cannot use ${filePath}:`) ? reason : `Cannot use ${filePath}: ${reason}`,
      { cause: error },
    )
  }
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

/** Validate and atomically write `<rootDir>/.kanon/fbcc.json`. */
export function writeWorkspaceContextConfig(
  rootDir: string,
  next: WorkspaceContextConfig,
): WorkspaceContextConfig {
  const normalized = normalizeStrictConfig(next)
  const filePath = assertRegularWorkspaceConfigPaths(rootDir)
  const payload = `${JSON.stringify(normalized, null, 2)}\n`
  if (Buffer.byteLength(payload, 'utf8') > MAX_WORKSPACE_CONFIG_BYTES) {
    throw new ContextContinuationError('invalid-input', `Cannot use ${filePath}: exceeds ${MAX_WORKSPACE_CONFIG_BYTES} bytes.`)
  }
  mkdirSync(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, payload, { encoding: 'utf8', flag: 'wx', flush: true })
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
    const stats = lstatSync(filePath)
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

/**
 * Create or update `<rootDir>/.kanon/fbcc.json`, changing only the keys in `patch`; `null` clears every key.
 * Refuses a directory change that would hide records still stored in the previous location.
 */
export async function initWorkspaceContext(params: {
  readonly rootDir: string
  readonly patch?: WorkspaceContextPatch | null
  readonly dryRun?: boolean
}): Promise<InitWorkspaceResult> {
  const { rootDir, patch = {}, dryRun = false } = params
  const existing = existsSync(workspaceContextConfigPath(rootDir)) ? readWorkspaceContextConfig(rootDir) : undefined
  const current = existing ?? {}
  const next = normalizeStrictConfig(patch === null ? {} : applyWorkspaceContextPatch(current, patch))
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
      `Records exist in the current location. Move ${moves.join(' and ')}, then try again.`,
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

/** Structured result returned by {@link uninitWorkspaceContext}. */
export interface UninitWorkspaceResult {
  readonly ok: true
  readonly action: 'uninit'
  readonly status: 'removed' | 'unchanged'
  readonly configPath: string
  readonly dryRun: boolean
}

function hasOnlyEmptySubdirsOrDsStore(rootDir: string): boolean {
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const currentDir = stack.pop()!
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(join(currentDir, entry.name))
        continue
      }
      return false
    }
  }
  return true
}

function assertContainedDirRemovable(targetDir: string, label: string): void {
  const info = lstatSync(targetDir, { throwIfNoEntry: false })
  if (info === undefined) return
  if (!info.isDirectory() || info.isSymbolicLink() || !hasOnlyEmptySubdirsOrDsStore(targetDir)) {
    throw new ContextContinuationError(
      'already-exists',
      `Cannot uninit while files remain inside ${label}/.`,
    )
  }
}

/**
 * Remove `<rootDir>/.kanon/fbcc.json`, empty contained `.kanon/tasks/` and
 * `.kanon/archive/` trees, and `<rootDir>/.kanon/` itself only when no sibling
 * entries (such as `agents/` or `repositories.json`) remain inside it.
 * Refuses to delete invalid config, hide existing records, or remove remaining
 * files inside `.kanon/tasks/` or `.kanon/archive/`.
 */
export async function uninitWorkspaceContext(params: {
  readonly rootDir: string
  readonly dryRun?: boolean
}): Promise<UninitWorkspaceResult> {
  const dir = resolve(params.rootDir)
  const dryRun = params.dryRun === true
  if (!isWorkspaceRoot(dir)) {
    return {
      ok: true,
      action: 'uninit',
      status: 'unchanged',
      configPath: WORKSPACE_CONFIG_RELATIVE_PATH,
      dryRun,
    }
  }
  const current = readWorkspaceContextConfig(dir)
  const before = resolveContextPaths({ rootDir: dir, ...current })
  const counts = await countRecords(before)
  const archived = counts.archivedFormal + counts.archivedDeadbeef
  const after = resolveContextPaths({ rootDir: dir })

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
      `Records exist in the current location. Move ${moves.join(' and ')}, then try again.`,
    )
  }

  for (const rel of Object.values(CONTAINED_LAYOUT)) {
    assertContainedDirRemovable(join(dir, rel), rel)
  }

  if (!dryRun) {
    const configFile = workspaceContextConfigPath(dir)
    unlinkSync(configFile)
    configCache.delete(configFile)
    for (const rel of Object.values(CONTAINED_LAYOUT)) {
      const containedDir = join(dir, rel)
      if (lstatSync(containedDir, { throwIfNoEntry: false }) !== undefined) {
        rmSync(containedDir, { recursive: true, force: true })
      }
    }
    const homeDir = join(dir, WORKSPACE_HOME_DIR)
    if (lstatSync(homeDir, { throwIfNoEntry: false })?.isDirectory() && hasOnlyEmptySubdirsOrDsStore(homeDir)) {
      rmSync(homeDir, { recursive: true, force: true })
    }
  }
  return {
    ok: true,
    action: 'uninit',
    status: 'removed',
    configPath: WORKSPACE_CONFIG_RELATIVE_PATH,
    dryRun,
  }
}
