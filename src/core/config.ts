/**
 * Shared configuration constants, typed template configuration, validation,
 * localization defaults, and template expansion helpers for file-based context
 * continuation.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

/** Default workspace-relative directory for durable task records. */
export const DEFAULT_CONTEXT_DIR = 'tasks'

/** Default workspace-relative archive root. */
export const DEFAULT_ARCHIVE_DIR = 'archive'

/** Default active-record count above which tool surfaces emit an advisory archive reminder. */
export const DEFAULT_ACTIVE_WARNING_THRESHOLD = 40

/** Return true when `active` exceeds a positive warning `threshold` (`0` disables warnings). */
export function exceedsActiveThreshold(active: number, threshold: number): boolean {
  return threshold > 0 && active > threshold
}

/** Workspace-relative directory owned by FBCC. Hosts treat its presence as the workspace opting in. */
export const WORKSPACE_HOME_DIR = '.fbcc'

/** Workspace-relative path for project-committed continuation settings. */
export const WORKSPACE_CONFIG_RELATIVE_PATH = `${WORKSPACE_HOME_DIR}/config.json`

/** Directory settings that keep both records and archives inside {@link WORKSPACE_HOME_DIR}. */
export const CONTAINED_LAYOUT = {
  contextDir: `${WORKSPACE_HOME_DIR}/${DEFAULT_CONTEXT_DIR}`,
  archiveRootDir: `${WORKSPACE_HOME_DIR}/${DEFAULT_ARCHIVE_DIR}`,
} as const

/**
 * Join an archive root with a normalized context directory. The home directory is only a container,
 * so `.fbcc/tasks` archives to `<archiveRootDir>/tasks`.
 */
export function composeArchiveRef(archiveRootDir: string, contextDir: string): string {
  const home = `${WORKSPACE_HOME_DIR}/`
  return `${archiveRootDir}/${contextDir.startsWith(home) ? contextDir.slice(home.length) : contextDir}`
}

function lifecycleRule(scope: string, creation: string): string {
  return [
    `- ${scope}, manage \`{{dir}}/\` via \`context_records\`. Reuse the active record (\`@\` reference, \`list\` or \`search\`). Archives are read-only background.`,
    `- For new work, \`create\` with the full Markdown \`body\`. ${creation} Use \`archive\` when no open items remain.`,
  ].join('\n')
}

export const ACTIVE_LIFECYCLE_RULE = lifecycleRule('For substantive work', 'Records start established.')
export const PLACEHOLDER_LIFECYCLE_RULE = lifecycleRule(
  'For every session, including exploration',
  'Drafts are the default. Use `placeholder: false` for confirmed work or `establish` an existing draft when confirmed.',
)

const SHARED_CONTINUATION_RULES = [
  '- Keep README.md current with goals, decisions, verified progress and next steps. FBCC handles metadata.',
  '- Pass a path in the target project as `workspace` when targeting another repository/subproject or over unlocked MCP (server cwd may differ from the session workspace).',
  '- Use available session history only on request or for missing evidence that affects the next step. Verify attribution against the original message.',
  '- End the final reply with a single trailing list of Markdown links to this task’s active record directory (trailing `/`) or its files, if any.',
] as const

function composeBuiltinPrompt(lifecycleRule: string): string {
  return [lifecycleRule, ...SHARED_CONTINUATION_RULES].join('\n')
}

/**
 * Startup rule returned in MCP `initialize.instructions`. Hosts that lazy-load tools show the model
 * only this text at first, so it states when `context_records` must be used.
 */
export const MCP_SERVER_INSTRUCTIONS =
  'In a workspace with a .fbcc/ folder (here, in an opted-in parent, or in a child project with .fbcc/), call context_records before starting work (pass a project path as workspace when accepted): reuse the matching active record or create one, keep it current as you go, and archive it when no open items remain. In other workspaces, use it only on request. Root session only, no subagents.'

/**
 * Self-contained operational specification exposed as `context_records` tool
 * `description` over MCP, where hosts lazy-load tool definitions instead of
 * injecting a per-workspace system-prompt section.
 */
export const MCP_CONTEXT_RECORDS_DESCRIPTION = [
  'Manage dated work records (in `tasks/` unless `.fbcc/config.json` names another folder). Root session only; subagents must not call. List and search omit discarded drafts; restore accepts them.',
  '- Reuse the active record (`@` reference, `list` or `search`). Archives are read-only background.',
  '- For new work, `create` with the full Markdown `body` (`placeholder: false` for confirmed work, `true` for drafts, or omit for workspace default; `establish` promotes a draft). Use `archive` when no open items remain.',
  ...SHARED_CONTINUATION_RULES,
].join('\n')

/**
 * Default system-prompt template injected into root conversations.
 * `{{dir}}` is expanded by {@link expandDirPlaceholder} so hosts can keep
 * template interpolation disabled and preserve arbitrary custom braces verbatim.
 */
export const DEFAULT_PROMPT_TEMPLATE = composeBuiltinPrompt(ACTIVE_LIFECYCLE_RULE)

/** Built-in prompt for workspaces that record exploratory drafts by default. */
export const DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE = composeBuiltinPrompt(PLACEHOLDER_LIFECYCLE_RULE)

/** Return the built-in system-prompt template for the given placeholder mode. */
export function builtinPromptTemplate(placeholderByDefault = false): string {
  return placeholderByDefault ? DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE : DEFAULT_PROMPT_TEMPLATE
}

/** Supported built-in locales for default handoff opening prompts. */
export const SUPPORTED_LOCALES = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru'] as const

/** One built-in locale identifier. */
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

/** Localized default opening prompts inserted after prefilled `@path` references. */
export const DEFAULT_OPENINGS: Readonly<Record<SupportedLocale, string>> = {
  en: 'Read the referenced context above to pick up the goal, confirmed decisions, and remaining items, then continue.',
  zh: '先阅读上述上下文记录，承接其中的目标、已确认结论与未完事项，继续推进。',
  ja: '上記のコンテキスト記録を読み取り、目標・確定事項・残りの作業を引き継いで進めてください。',
  de: 'Lesen Sie zuerst den oben referenzierten Kontext, übernehmen Sie Ziel, bestätigte Entscheidungen und offene Punkte und fahren Sie fort.',
  es: 'Lea primero el contexto citado arriba para retomar el objetivo, las decisiones confirmadas y las tareas pendientes, y continúe.',
  fr: 'Lisez d’abord le contexte référencé ci-dessus pour reprendre l’objectif, les décisions confirmées et les points restants, puis poursuivez.',
  pt: 'Leia primeiro o contexto referenciado acima para retomar o objetivo, as decisões confirmadas e os itens pendentes, e continue.',
  ru: 'Сначала прочитайте указанный выше контекст, чтобы принять цель, подтверждённые решения и оставшиеся шаги, затем продолжите работу.',
}

/** Resolve the default opening prompt for a BCP-47 locale tag, falling back to English. */
export function defaultOpeningForLocale(locale?: string): string {
  if (typeof locale === 'string' && locale.trim() !== '') {
    const normalized = locale.trim().toLowerCase().replaceAll('_', '-')
    const exact = SUPPORTED_LOCALES.find(code => code === normalized)
    if (exact !== undefined) return DEFAULT_OPENINGS[exact]
    const primary = normalized.split('-', 1)[0]
    const matched = SUPPORTED_LOCALES.find(code => code === primary)
    if (matched !== undefined) return DEFAULT_OPENINGS[matched]
  }
  return DEFAULT_OPENINGS.en
}

/** Three-state template configuration distinguishing built-in, disabled, and custom text. */
export type TemplateConfig =
  | { readonly mode: 'builtin' }
  | { readonly mode: 'disabled' }
  | { readonly mode: 'custom'; readonly template: string }

/** Narrow an unknown value to a non-null, non-array record. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize an untrusted runtime value into a valid {@link TemplateConfig}. */
export function normalizeTemplateConfig(raw: unknown): TemplateConfig {
  if (!isPlainObject(raw)) {
    return { mode: 'builtin' }
  }
  const mode = raw.mode
  if (mode === 'disabled') return { mode: 'disabled' }
  if (mode === 'custom') {
    const template = raw.template
    if (typeof template === 'string' && template.trim() !== '') {
      return { mode: 'custom', template }
    }
    return { mode: 'disabled' }
  }
  return { mode: 'builtin' }
}

/** Convert an optional string flag (e.g. CLI `--opening` or MCP `openingTemplate`) into {@link TemplateConfig}. */
export function templateConfigFromOptionalString(raw: string | undefined): TemplateConfig {
  if (raw === undefined) return { mode: 'builtin' }
  if (raw.trim() === '') return { mode: 'disabled' }
  return { mode: 'custom', template: raw }
}

/** Live global plugin/tool configuration. */
export interface ContextContinuationConfig {
  readonly placeholderByDefault: boolean
  readonly prompt: TemplateConfig
  readonly opening: TemplateConfig
}

/** Default installations create established records and use built-in templates. */
export const DEFAULT_CONFIG: ContextContinuationConfig = {
  placeholderByDefault: false,
  prompt: { mode: 'builtin' },
  opening: { mode: 'builtin' },
}

/** Failure reasons returned when validating a configured context directory. */
export type ContextDirError = 'empty' | 'control-or-quote' | 'traversal' | 'root'

/** Failure reasons returned when validating a workspace-relative context directory. */
export type WorkspaceContextDirError = ContextDirError | 'absolute'

/** Parsed outcome for validating a user-supplied context directory path. */
export type ContextDirValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: ContextDirError }

/** Parsed outcome for validating a repository-committed workspace context directory path. */
export type WorkspaceContextDirValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: WorkspaceContextDirError }

/**
 * Constrained project-level overrides stored in `<rootDir>/.fbcc/config.json`.
 * Custom system-prompt templates (`prompt`) and non-relative directory values are
 * intentionally excluded so repository config files cannot escape the workspace or
 * inject arbitrary system prompt instructions.
 */
export interface WorkspaceContextConfig {
  readonly childRepos?: true | readonly string[]
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly opening?: TemplateConfig
}

/** Strict patch accepted when updating `.fbcc/config.json` (`null` clears a key). */
export interface WorkspaceContextPatch {
  readonly childRepos?: boolean | readonly string[] | null
  readonly contextDir?: string | null
  readonly archiveRootDir?: string | null
  readonly placeholderByDefault?: boolean | null
  readonly requireTemplate?: boolean | null
  readonly opening?: TemplateConfig | null
}

const WORKSPACE_CONFIG_KEYS = new Set([
  'childRepos',
  'contextDir',
  'archiveRootDir',
  'placeholderByDefault',
  'requireTemplate',
  'opening',
])

const CONTROL_OR_QUOTE_RE = /[\u0000-\u001f\u007f-\u009f"]/u
const WINDOWS_DRIVE_RE = /^([a-zA-Z]):(?:\/(.*))?$/u

/**
 * Validate and normalize a context directory path (workspace-relative, POSIX
 * absolute, or Windows drive absolute) without a trailing separator.
 */
export function validateContextDir(raw: string): ContextDirValidation {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  if (CONTROL_OR_QUOTE_RE.test(trimmed)) return { ok: false, reason: 'control-or-quote' }

  const slashed = trimmed.replaceAll('\\', '/')
  if (slashed.startsWith('//')) return { ok: false, reason: 'root' }

  let prefix = ''
  let rest = slashed
  let isRooted = false

  const driveMatch = WINDOWS_DRIVE_RE.exec(slashed)
  if (driveMatch !== null) {
    prefix = `${driveMatch[1]!}:`
    rest = driveMatch[2] ?? ''
    isRooted = true
  } else if (slashed.startsWith('/')) {
    rest = slashed.slice(1)
    isRooted = true
  }

  const segments: string[] = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return { ok: false, reason: 'traversal' }
    segments.push(segment)
  }

  if (segments.length === 0) return { ok: false, reason: 'root' }
  if (prefix !== '') return { ok: true, normalized: `${prefix}/${segments.join('/')}` }
  if (isRooted) return { ok: true, normalized: `/${segments.join('/')}` }
  return { ok: true, normalized: segments.join('/') }
}

/** Return a valid normalized context directory, falling back to `DEFAULT_CONTEXT_DIR`. */
export function normalizeContextDir(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_CONTEXT_DIR
  const checked = validateContextDir(raw)
  return checked.ok ? checked.normalized : DEFAULT_CONTEXT_DIR
}

/**
 * Validate a context directory declared inside `.fbcc/config.json`.
 * Rejects POSIX absolute paths, UNC paths, and Windows drive prefixes so a
 * repository config file cannot redirect records outside the workspace.
 */
export function validateWorkspaceContextDir(raw: string): WorkspaceContextDirValidation {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  if (CONTROL_OR_QUOTE_RE.test(trimmed)) return { ok: false, reason: 'control-or-quote' }
  const slashed = trimmed.replaceAll('\\', '/')
  if (slashed.startsWith('/') || WINDOWS_DRIVE_RE.test(slashed)) {
    return { ok: false, reason: 'absolute' }
  }
  return validateContextDir(raw)
}

function parseStrictTemplateConfig(raw: unknown): TemplateConfig | undefined {
  if (!isPlainObject(raw)) return undefined
  if (raw.mode === 'builtin') return { mode: 'builtin' }
  if (raw.mode === 'disabled') return { mode: 'disabled' }
  if (raw.mode === 'custom' && typeof raw.template === 'string' && raw.template.trim() !== '') {
    return { mode: 'custom', template: raw.template }
  }
  return undefined
}

/** Return true when the composed archive path would equal or fall inside `<contextDir>`. */
export function isArchiveInsideContextDir(contextDir: string, archiveRootDir: string): boolean {
  const normCtx = normalizeContextDir(contextDir)
  const checkedArc = validateContextDir(archiveRootDir)
  if (!checkedArc.ok) return false
  const archiveBase = composeArchiveRef(checkedArc.normalized, normCtx)
  return archiveBase === normCtx || archiveBase.startsWith(`${normCtx}/`)
}

/** Return true when no workspace-level overrides are set. */
export function isEmptyWorkspaceContextConfig(cfg: WorkspaceContextConfig): boolean {
  return cfg.childRepos === undefined
    && cfg.contextDir === undefined
    && cfg.archiveRootDir === undefined
    && cfg.placeholderByDefault === undefined
    && cfg.requireTemplate === undefined
    && cfg.opening === undefined
}

/**
 * Tolerantly decode a workspace config that the Host already validated, for browser clients.
 * Reading `.fbcc/config.json` itself uses the strict {@link parseWorkspaceContextPatch}.
 * Invalid fields, `prompt`, absolute directory values, overlapping paths, and unknown keys are ignored.
 */
export function parseWorkspaceContextConfig(raw: unknown): WorkspaceContextConfig {
  if (!isPlainObject(raw)) return {}
  let childRepos: true | readonly string[] | undefined
  if (raw.childRepos === true) {
    childRepos = true
  } else if (Array.isArray(raw.childRepos)) {
    const normalized: string[] = []
    for (const item of raw.childRepos) {
      if (typeof item !== 'string') continue
      const checked = validateWorkspaceContextDir(item)
      if (checked.ok) normalized.push(checked.normalized)
    }
    const items = [...new Set(normalized)].sort()
    if (items.length > 0) childRepos = items
  }
  let contextDir: string | undefined
  if (typeof raw.contextDir === 'string') {
    const checked = validateWorkspaceContextDir(raw.contextDir)
    if (checked.ok) contextDir = checked.normalized
  }
  let archiveRootDir: string | undefined
  if (typeof raw.archiveRootDir === 'string') {
    const checked = validateWorkspaceContextDir(raw.archiveRootDir)
    if (checked.ok) archiveRootDir = checked.normalized
  }
  if (archiveRootDir !== undefined && isArchiveInsideContextDir(contextDir ?? DEFAULT_CONTEXT_DIR, archiveRootDir)) {
    archiveRootDir = undefined
  }
  if (contextDir !== undefined && isArchiveInsideContextDir(contextDir, archiveRootDir ?? DEFAULT_ARCHIVE_DIR)) {
    contextDir = undefined
  }
  const placeholderByDefault = typeof raw.placeholderByDefault === 'boolean' ? raw.placeholderByDefault : undefined
  const requireTemplate = typeof raw.requireTemplate === 'boolean' ? raw.requireTemplate : undefined
  const opening = parseStrictTemplateConfig(raw.opening)
  return {
    ...(childRepos !== undefined ? { childRepos } : {}),
    ...(contextDir !== undefined ? { contextDir } : {}),
    ...(archiveRootDir !== undefined ? { archiveRootDir } : {}),
    ...(placeholderByDefault !== undefined ? { placeholderByDefault } : {}),
    ...(requireTemplate !== undefined ? { requireTemplate } : {}),
    ...(opening !== undefined ? { opening } : {}),
  }
}

/**
 * Strictly validate a patch targeting `.fbcc/config.json`.
 * Rejects unknown keys (including `prompt`), non-relative directory values,
 * and malformed `opening` unions.
 */
export function parseWorkspaceContextPatch(
  raw: unknown,
): { readonly ok: true; readonly value: WorkspaceContextPatch } | { readonly ok: false; readonly message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Workspace config must be a JSON object.' }
  }
  for (const key of Object.keys(raw)) {
    if (!WORKSPACE_CONFIG_KEYS.has(key)) {
      return { ok: false, message: `Unsupported workspace config key "${key}".` }
    }
  }
  let childRepos: true | readonly string[] | null | undefined
  if (Object.hasOwn(raw, 'childRepos')) {
    if (raw.childRepos === null || raw.childRepos === false) {
      childRepos = null
    } else if (raw.childRepos === true) {
      childRepos = true
    } else if (Array.isArray(raw.childRepos)) {
      const normalized: string[] = []
      for (const item of raw.childRepos) {
        if (typeof item !== 'string') {
          return { ok: false, message: 'Workspace "childRepos" entries must be relative path strings.' }
        }
        const checked = validateWorkspaceContextDir(item)
        if (!checked.ok) {
          return { ok: false, message: `Invalid workspace "childRepos" entry: ${checked.reason}.` }
        }
        normalized.push(checked.normalized)
      }
      const items = [...new Set(normalized)].sort()
      childRepos = items.length === 0 ? null : items
    } else {
      return { ok: false, message: 'Workspace "childRepos" must be a boolean, an array of relative paths, or null.' }
    }
  }
  let contextDir: string | null | undefined
  if (Object.hasOwn(raw, 'contextDir')) {
    if (raw.contextDir === null) {
      contextDir = null
    } else if (typeof raw.contextDir === 'string') {
      const checked = validateWorkspaceContextDir(raw.contextDir)
      if (!checked.ok) {
        return { ok: false, message: `Invalid workspace "contextDir": ${checked.reason}.` }
      }
      contextDir = checked.normalized
    } else {
      return { ok: false, message: 'Workspace "contextDir" must be a relative path string or null.' }
    }
  }
  let archiveRootDir: string | null | undefined
  if (Object.hasOwn(raw, 'archiveRootDir')) {
    if (raw.archiveRootDir === null) {
      archiveRootDir = null
    } else if (typeof raw.archiveRootDir === 'string') {
      const checked = validateWorkspaceContextDir(raw.archiveRootDir)
      if (!checked.ok) {
        return { ok: false, message: `Invalid workspace "archiveRootDir": ${checked.reason}.` }
      }
      archiveRootDir = checked.normalized
    } else {
      return { ok: false, message: 'Workspace "archiveRootDir" must be a relative path string or null.' }
    }
  }
  let placeholderByDefault: boolean | null | undefined
  if (Object.hasOwn(raw, 'placeholderByDefault')) {
    if (raw.placeholderByDefault === null || typeof raw.placeholderByDefault === 'boolean') {
      placeholderByDefault = raw.placeholderByDefault
    } else {
      return { ok: false, message: 'Workspace "placeholderByDefault" must be a boolean or null.' }
    }
  }
  let requireTemplate: boolean | null | undefined
  if (Object.hasOwn(raw, 'requireTemplate')) {
    if (raw.requireTemplate === null || typeof raw.requireTemplate === 'boolean') {
      requireTemplate = raw.requireTemplate
    } else {
      return { ok: false, message: 'Workspace "requireTemplate" must be a boolean or null.' }
    }
  }
  let opening: TemplateConfig | null | undefined
  if (Object.hasOwn(raw, 'opening')) {
    if (raw.opening === null) {
      opening = null
    } else {
      const parsedOpening = parseStrictTemplateConfig(raw.opening)
      if (parsedOpening === undefined) {
        return { ok: false, message: 'Workspace "opening" must be a valid TemplateConfig union or null.' }
      }
      opening = parsedOpening
    }
  }
  return {
    ok: true,
    value: {
      ...(childRepos !== undefined ? { childRepos } : {}),
      ...(contextDir !== undefined ? { contextDir } : {}),
      ...(archiveRootDir !== undefined ? { archiveRootDir } : {}),
      ...(placeholderByDefault !== undefined ? { placeholderByDefault } : {}),
      ...(requireTemplate !== undefined ? { requireTemplate } : {}),
      ...(opening !== undefined ? { opening } : {}),
    },
  }
}

/** Merge a validated patch onto a workspace config, returning keys in canonical order without dropping colliding paths. */
export function applyWorkspaceContextPatch(
  current: WorkspaceContextConfig,
  patch: WorkspaceContextPatch,
): WorkspaceContextConfig {
  let childRepos: true | readonly string[] | undefined = current.childRepos
  if (Object.hasOwn(patch, 'childRepos')) {
    if (patch.childRepos === null || patch.childRepos === false || patch.childRepos === undefined) {
      childRepos = undefined
    } else if (patch.childRepos === true) {
      childRepos = true
    } else {
      const items = [...new Set(patch.childRepos)].sort()
      childRepos = items.length === 0 ? undefined : items
    }
  }
  const contextDir = Object.hasOwn(patch, 'contextDir')
    ? (patch.contextDir ?? undefined)
    : current.contextDir
  const archiveRootDir = Object.hasOwn(patch, 'archiveRootDir')
    ? (patch.archiveRootDir ?? undefined)
    : current.archiveRootDir
  const placeholderByDefault = Object.hasOwn(patch, 'placeholderByDefault')
    ? (patch.placeholderByDefault ?? undefined)
    : current.placeholderByDefault
  const requireTemplate = Object.hasOwn(patch, 'requireTemplate')
    ? (patch.requireTemplate ?? undefined)
    : current.requireTemplate
  const opening = Object.hasOwn(patch, 'opening')
    ? (patch.opening ?? undefined)
    : current.opening
  return {
    ...(childRepos !== undefined ? { childRepos } : {}),
    ...(contextDir !== undefined ? { contextDir } : {}),
    ...(archiveRootDir !== undefined ? { archiveRootDir } : {}),
    ...(placeholderByDefault !== undefined ? { placeholderByDefault } : {}),
    ...(requireTemplate !== undefined ? { requireTemplate } : {}),
    ...(opening !== undefined ? { opening } : {}),
  }
}

/** Replace every literal `{{dir}}` token with the normalized context directory. */
export function expandDirPlaceholder(template: string, contextDir: string): string {
  return template.replaceAll('{{dir}}', () => contextDir)
}

/** Resolve the effective system-prompt text for the current config. */
export function resolvePromptText(config: {
  readonly contextDir?: unknown
  readonly placeholderByDefault?: unknown
  readonly prompt?: unknown
}): string {
  const dir = normalizeContextDir(config.contextDir)
  const placeholder = config.placeholderByDefault === true
  const promptCfg = normalizeTemplateConfig(config.prompt)
  switch (promptCfg.mode) {
    case 'disabled':
      return ''
    case 'builtin':
      return expandDirPlaceholder(builtinPromptTemplate(placeholder), dir).trim()
    case 'custom': {
      const lifecycleRule = placeholder ? PLACEHOLDER_LIFECYCLE_RULE : ACTIVE_LIFECYCLE_RULE
      let assembled = promptCfg.template.replaceAll('{{lifecycle}}', () => lifecycleRule)
      if (placeholder && !promptCfg.template.includes('{{lifecycle}}')) {
        assembled = `${assembled.trimEnd()}\n\n${PLACEHOLDER_LIFECYCLE_RULE}`
      }
      return expandDirPlaceholder(assembled, dir).trim()
    }
  }
}

/** Resolve the opening text inserted after prefilled `@path` references. */
export function resolveOpeningText(params: {
  readonly contextDir: string
  readonly opening?: unknown
  readonly locale?: string
  readonly localizedDefaultOpening?: string
}): string {
  const dir = normalizeContextDir(params.contextDir)
  const openingCfg = normalizeTemplateConfig(params.opening)
  switch (openingCfg.mode) {
    case 'disabled':
      return ''
    case 'builtin': {
      const raw = params.localizedDefaultOpening ?? defaultOpeningForLocale(params.locale)
      return raw.trim() === '' ? '' : expandDirPlaceholder(raw, dir).trim()
    }
    case 'custom':
      return openingCfg.template.trim() === '' ? '' : expandDirPlaceholder(openingCfg.template, dir).trim()
  }
}
