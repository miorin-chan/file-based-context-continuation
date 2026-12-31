/**
 * Reads, initializes, and atomically writes `<rootDir>/.fbcc/config.json`.
 *
 * The file says where records are stored, so a missing or invalid one is an error:
 * falling back to defaults would make existing records look gone. Reads and writes
 * share one strict validation, and writes serialize keys in canonical order. Clearing
 * every override leaves `{}`, because the file also marks the workspace as opted in.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir as osHomedir } from 'node:os'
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
import { canonicalizeNearest, countRecords, isInsidePath, resolveContextPaths } from './records.js'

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

/** Whether `dir` contains a Git or Jujutsu repository marker (`.git` or `.jj`). */
export function hasRepoMarker(dir: string): boolean {
  return lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined
    || lstatSync(join(dir, '.jj'), { throwIfNoEntry: false }) !== undefined
}

/** Whether a workspace's `childRepos` setting opts `targetPath` into parent governance or scanning. */
export function coversChildRepo(
  workspaceRoot: string,
  childRepos: WorkspaceContextConfig['childRepos'],
  targetPath: string,
): boolean {
  if (childRepos === undefined) return false
  if (childRepos === true) return true
  const resolvedTarget = resolve(targetPath)
  const canonicalTarget = canonicalizeNearest(resolvedTarget)
  return childRepos.some((rel) => {
    const resolvedEntry = resolve(workspaceRoot, rel)
    const canonicalEntry = canonicalizeNearest(resolvedEntry)
    return resolvedTarget === resolvedEntry
      || isInsidePath(resolvedEntry, resolvedTarget)
      || canonicalTarget === canonicalEntry
      || isInsidePath(canonicalEntry, canonicalTarget)
  })
}

/** Located workspace status distinguishing enabled, inherited, and disabled directories. */
export interface LocatedWorkspace {
  readonly rootDir: string
  readonly enabled: boolean
  readonly inherited: boolean
}

function findGoverningRoot(targetPath: string, homeDir: string, skipSelf = false): string | undefined {
  const target = resolve(targetPath)
  const home = resolve(homeDir)
  const canonicalHome = canonicalizeNearest(home)
  const isHome = (candidate: string): boolean => candidate === home || canonicalizeNearest(candidate) === canonicalHome

  let dir = existsSync(target) && !statSync(target, { throwIfNoEntry: false })?.isDirectory()
    ? dirname(target)
    : target
  let crossedRepo = false

  if (skipSelf) {
    if (hasRepoMarker(dir)) crossedRepo = true
    if (isHome(dir)) return undefined
    const parent = dirname(dir)
    if (parent === dir || isHome(parent)) return undefined
    dir = parent
  }

  while (true) {
    if (isWorkspaceRoot(dir)) {
      if (!crossedRepo) return dir
      const cfg = readWorkspaceContextConfig(dir)
      return coversChildRepo(dir, cfg.childRepos, target) ? dir : undefined
    }
    if (hasRepoMarker(dir)) crossedRepo = true
    if (isHome(dir)) return undefined
    const parent = dirname(dir)
    if (parent === dir || isHome(parent)) return undefined
    dir = parent
  }
}

/**
 * Locate the workspace governing `options.workspace` (or `baseDir` when omitted).
 * Upward lookup stops at `.git`/`.jj` boundaries unless the enclosing `.fbcc/config.json`
 * opts the child repo in via `childRepos`, and caps below `$HOME`.
 */
export function locateWorkspace(
  baseDir: string,
  options?: { readonly workspace?: string; readonly homedir?: string },
): LocatedWorkspace {
  const base = resolve(baseDir)
  const home = resolve(options?.homedir ?? osHomedir())
  if (options?.workspace === undefined) {
    const found = findGoverningRoot(base, home)
    if (found === undefined) return { rootDir: base, enabled: false, inherited: false }
    return {
      rootDir: found,
      enabled: true,
      inherited: canonicalizeNearest(found) !== canonicalizeNearest(base),
    }
  }
  if (options.workspace.trim() === '') {
    throw new ContextContinuationError('invalid-input', 'Argument "workspace" must be a non-empty path.')
  }
  const target = resolve(base, options.workspace.trim())
  if (!existsSync(target)) {
    throw new ContextContinuationError('not-found', `Workspace path does not exist: ${target}`)
  }
  const found = findGoverningRoot(target, home)
  if (found === undefined) {
    throw new ContextContinuationError(
      'not-found',
      `No ${WORKSPACE_HOME_DIR}/ workspace governs ${target}. Omit "workspace" to use the current one, or run "fbcc init" in the project first.`,
    )
  }
  return {
    rootDir: found,
    enabled: true,
    inherited: canonicalizeNearest(found) !== canonicalizeNearest(base),
  }
}

/**
 * Locate the workspace that keeps records for `workspace`, any existing path in a project, or for
 * `baseDir` when omitted. Only an omitted `workspace` falls back to `baseDir`, so a wrong path
 * never writes to another project.
 */
export function resolveWorkspaceRoot(baseDir: string, workspace?: string, homedir?: string): string {
  return locateWorkspace(baseDir, { workspace, homedir }).rootDir
}

/**
 * Spell a workspace's `contextDir` for text and links read from `baseDir`: unchanged when `baseDir`
 * is the workspace itself, absolute when the workspace was found elsewhere.
 */
export function contextPathFrom(baseDir: string, workspaceRoot: string, contextDir: string): string {
  return resolve(baseDir) === workspaceRoot ? contextDir : resolve(workspaceRoot, contextDir)
}

/** Read and cache `<rootDir>/.fbcc/config.json`. Returns `{}` only when there is no file, and rejects invalid content. */
export function readWorkspaceContextConfig(rootDir: string): WorkspaceContextConfig {
  const filePath = workspaceContextConfigPath(rootDir)
  try {
    const stats = statSync(filePath, { throwIfNoEntry: false })
    if (!stats?.isFile()) {
      configCache.delete(filePath)
      return {}
    }
    const cached = configCache.get(filePath)
    if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.config
    const config = normalizeStrictConfig(JSON.parse(readFileSync(filePath, 'utf8')))
    configCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, config })
    return config
  } catch (error) {
    configCache.delete(filePath)
    const reason = error instanceof Error ? error.message : String(error)
    throw new ContextContinuationError('invalid-input', `Cannot use ${filePath}: ${reason}`, { cause: error })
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

/**
 * Create or update `<rootDir>/.fbcc/config.json`, changing only the keys in `patch`; `null` clears every key.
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

function assertWorkspaceHomeRemovable(homeDir: string): void {
  const stack: string[] = [homeDir]
  while (stack.length > 0) {
    const currentDir = stack.pop()!
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      if (currentDir === homeDir && entry.name === 'config.json') continue
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(join(currentDir, entry.name))
        continue
      }
      throw new ContextContinuationError(
        'already-exists',
        `Cannot remove ${WORKSPACE_HOME_DIR}/ while files remain inside it.`,
      )
    }
  }
}

/**
 * Remove `<rootDir>/.fbcc/config.json` and the empty `<rootDir>/.fbcc/` folder.
 * Refuses to delete invalid config, hide existing records, or remove remaining files inside `.fbcc/`.
 */
export async function uninitWorkspaceContext(params: {
  readonly rootDir: string
  readonly homedir?: string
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
  const ancestor = findGoverningRoot(dir, resolve(params.homedir ?? osHomedir()), true)
  const afterCfg = ancestor !== undefined ? readWorkspaceContextConfig(ancestor) : {}
  const after = resolveContextPaths({ rootDir: ancestor ?? dir, ...afterCfg })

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

  const homeDir = join(dir, WORKSPACE_HOME_DIR)
  assertWorkspaceHomeRemovable(homeDir)

  if (!dryRun) {
    const configFile = workspaceContextConfigPath(dir)
    unlinkSync(configFile)
    configCache.delete(configFile)
    rmSync(homeDir, { recursive: true, force: true })
  }
  return {
    ok: true,
    action: 'uninit',
    status: 'removed',
    configPath: WORKSPACE_CONFIG_RELATIVE_PATH,
    dryRun,
  }
}
