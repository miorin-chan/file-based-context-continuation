/**
 * Shared configuration constants, typed template configuration, validation,
 * localization defaults, and template expansion helpers for file-based context
 * continuation.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

/** Default workspace-relative directory for durable task records. */
export const DEFAULT_CONTEXT_DIR = 'tasks'

/** Workspace-relative path for project-committed continuation settings. */
export const WORKSPACE_CONFIG_RELATIVE_PATH = '.dsh/context-continuation.json'

/** Built-in lifecycle rule for active-record-by-default mode. */
export const ACTIVE_LIFECYCLE_RULE = '- For substantive work (investigation, design, multi-step implementation, or staged debugging; skip trivial one-off Q&A), manage records under `{{dir}}/` with `context_records` (or the `fbcc` CLI) instead of manual `mkdir`/`mv`: check active records first (`list`), reuse an existing record when continuing that task (including active `{{dir}}/` paths referenced with `@` at session start; treat archived references as read-only background and `create` a new record under `{{dir}}/` for follow-up work), or scaffold `{{dir}}/YYYY-MM-DD-<slug>/README.md` (`create`); archive completed or discarded records (`archive`, with `dropScratch: true` when `scratch/` is non-empty) once no open items remain.'

/** Built-in lifecycle rules for `.deadbeef` placeholder-by-default mode. */
export const PLACEHOLDER_LIFECYCLE_RULE = [
  '- Manage records under `{{dir}}/` with `context_records` (or the `fbcc` CLI) instead of manual `mkdir`/`mv`: check active records first (`list`) and reuse an existing record when continuing that task (including active `{{dir}}/` paths referenced with `@` at session start; treat archived references as read-only background and `create` a new record under `{{dir}}/` for follow-up work). Otherwise start every new session—including exploratory discussions—by creating a `.deadbeef` placeholder record under `{{dir}}/YYYY-MM-DD-<slug>/` (`create`).',
  '- Keep `.deadbeef` intact while an idea remains exploratory (brief notes only: <= 8 substantive lines / 400 chars, no checked items or extra files): call `establish` only once active work is confirmed (removing `.deadbeef` and promoting status), or call `archive` directly with `.deadbeef` intact to route unestablished ideas into `deadbeef/` (pass `forcePlaceholder: true` if an abandoned draft outgrew the heuristic limits; pass `dropScratch: true` when `scratch/` is non-empty).',
].join('\n')

/**
 * Default system-prompt template injected into root conversations.
 * `{{dir}}` is expanded by {@link expandDirPlaceholder} so hosts can keep
 * template interpolation disabled and preserve arbitrary custom braces verbatim.
 */
export const DEFAULT_PROMPT_TEMPLATE = [
  'File-based context continuation (`{{dir}}/`):',
  '- Maintain concise, durable working records under `{{dir}}/` so a fresh session can continue from files alone without prior chat history.',
  ACTIVE_LIFECYCLE_RULE,
  '- Keep only high-signal state in those files: goal and scope, confirmed decisions, current progress and verification status, and concrete remaining steps—update them in place instead of dumping raw logs.',
  '- Whenever an active record under `{{dir}}/` exists for the current task, cite the record directory (with a trailing `/`, e.g. `{{dir}}/YYYY-MM-DD-<slug>/`) or specific files inside `{{dir}}/` as Markdown links at the end of your final response so the user can continue in a fresh session directly from those paths.',
].join('\n')

/**
 * Built-in prompt template used when `placeholderByDefault` is enabled,
 * guiding agents to start new sessions with a `.deadbeef` placeholder record
 * and promote (`establish`) it once confirmed for active work.
 */
export const DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE = [
  'File-based context continuation (`{{dir}}/`):',
  '- Maintain concise, durable working records under `{{dir}}/` so a fresh session can continue from files alone without prior chat history.',
  PLACEHOLDER_LIFECYCLE_RULE,
  '- Keep only high-signal state in those files: goal and scope, confirmed decisions, current progress and verification status, and concrete remaining steps—update them in place instead of dumping raw logs.',
  '- Whenever an active record under `{{dir}}/` exists for the current task, cite the record directory (with a trailing `/`, e.g. `{{dir}}/YYYY-MM-DD-<slug>/`) or specific files inside `{{dir}}/` as Markdown links at the end of your final response so the user can continue in a fresh session directly from those paths.',
].join('\n')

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

/** Localized default opening prompts inserted after prefilled archived `@path` references (`{{dir}}` is expanded). */
export const DEFAULT_ARCHIVED_OPENINGS: Readonly<Record<SupportedLocale, string>> = {
  en: 'Read the archived context above as read-only background to pick up the goal and confirmed decisions; create a new record under {{dir}}/ for new progress instead of modifying the archive in place.',
  zh: '先将上述已归档记录作为只读背景阅读，承接其中的目标与已确认结论；如需继续推进并记录新进展，请在 {{dir}}/ 下新建记录，不要原地改写归档目录。',
  ja: '上記のアーカイブ済み記録を読み取り専用の背景として確認し、目標と確定事項を引き継いでください。新しい進捗を記録する場合はアーカイブを直接書き換えず、{{dir}}/ に新規記録を作成してください。',
  de: 'Lesen Sie den oben referenzierten archivierten Kontext als schreibgeschützten Hintergrund, um Ziel und bestätigte Entscheidungen aufzunehmen; legen Sie für neue Fortschritte einen neuen Eintrag unter {{dir}}/ an, statt das Archiv direkt zu ändern.',
  es: 'Lea primero el contexto archivado anterior como referencia de solo lectura para retomar el objetivo y las decisiones confirmadas; si hay nuevos avances, cree un nuevo registro en {{dir}}/ en lugar de modificar el archivo.',
  fr: 'Lisez d’abord le contexte archivé ci-dessus comme référence en lecture seule pour reprendre l’objectif et les décisions confirmées ; pour consigner de nouvelles avancées, créez une nouvelle note sous {{dir}}/ sans modifier l’archive sur place.',
  pt: 'Leia primeiro o contexto arquivado acima como referência somente leitura para retomar o objetivo e as decisões confirmadas; ao registrar novos avanços, crie um novo registro em {{dir}}/ em vez de editar o arquivo no local.',
  ru: 'Сначала прочитайте указанную выше архивную запись как справочный контекст только для чтения; для фиксации нового прогресса создайте новую запись в {{dir}}/, не изменяя архив на месте.',
}

function lookupLocalizedString(table: Readonly<Record<SupportedLocale, string>>, locale?: string): string {
  if (typeof locale === 'string' && locale.trim() !== '') {
    const normalized = locale.trim().toLowerCase().replaceAll('_', '-')
    const exact = SUPPORTED_LOCALES.find(code => code === normalized)
    if (exact !== undefined) return table[exact]
    const primary = normalized.split('-', 1)[0]
    const matched = SUPPORTED_LOCALES.find(code => code === primary)
    if (matched !== undefined) return table[matched]
  }
  return table.en
}

/** Resolve the default opening prompt for a BCP-47 locale tag, falling back to English. */
export function defaultOpeningForLocale(locale?: string): string {
  return lookupLocalizedString(DEFAULT_OPENINGS, locale)
}

/** Resolve the default read-only opening prompt for archived handoffs (`{{dir}}` placeholder preserved). */
export function defaultArchivedOpeningForLocale(locale?: string): string {
  return lookupLocalizedString(DEFAULT_ARCHIVED_OPENINGS, locale)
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

/** Live persisted plugin/tool configuration. */
export interface ContextContinuationConfig {
  readonly contextDir: string
  readonly placeholderByDefault: boolean
  readonly prompt: TemplateConfig
  readonly opening: TemplateConfig
}

/**
 * Default configuration values. `placeholderByDefault` stays `false` so
 * general installs create active records without `.deadbeef`, while `prompt`
 * and `opening` track the built-in templates cleanly as `{ mode: 'builtin' }`.
 */
export const DEFAULT_CONFIG: ContextContinuationConfig = {
  contextDir: DEFAULT_CONTEXT_DIR,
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
 * Constrained project-level overrides stored in `<rootDir>/.dsh/context-continuation.json`.
 * Custom system-prompt templates (`prompt`) and non-relative `contextDir` values are
 * intentionally excluded so repository config files cannot escape the workspace or
 * inject arbitrary system prompt instructions.
 */
export interface WorkspaceContextConfig {
  readonly contextDir?: string
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly opening?: TemplateConfig
}

/** Strict patch accepted when updating `.dsh/context-continuation.json` (`null` clears a key). */
export interface WorkspaceContextPatch {
  readonly contextDir?: string | null
  readonly placeholderByDefault?: boolean | null
  readonly requireTemplate?: boolean | null
  readonly opening?: TemplateConfig | null
}

const WORKSPACE_CONFIG_KEYS = new Set(['contextDir', 'placeholderByDefault', 'requireTemplate', 'opening'])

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
 * Validate a context directory declared inside `.dsh/context-continuation.json`.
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

/** Return true when no workspace-level overrides are set. */
export function isEmptyWorkspaceContextConfig(cfg: WorkspaceContextConfig): boolean {
  return cfg.contextDir === undefined
    && cfg.placeholderByDefault === undefined
    && cfg.requireTemplate === undefined
    && cfg.opening === undefined
}

/**
 * Tolerantly parse untrusted `.dsh/context-continuation.json` content.
 * Invalid fields, `prompt`, absolute `contextDir` values, and unknown keys are ignored.
 */
export function parseWorkspaceContextConfig(raw: unknown): WorkspaceContextConfig {
  if (!isPlainObject(raw)) return {}
  let contextDir: string | undefined
  if (typeof raw.contextDir === 'string') {
    const checked = validateWorkspaceContextDir(raw.contextDir)
    if (checked.ok) contextDir = checked.normalized
  }
  const placeholderByDefault = typeof raw.placeholderByDefault === 'boolean' ? raw.placeholderByDefault : undefined
  const requireTemplate = typeof raw.requireTemplate === 'boolean' ? raw.requireTemplate : undefined
  const opening = parseStrictTemplateConfig(raw.opening)
  return {
    ...(contextDir !== undefined ? { contextDir } : {}),
    ...(placeholderByDefault !== undefined ? { placeholderByDefault } : {}),
    ...(requireTemplate !== undefined ? { requireTemplate } : {}),
    ...(opening !== undefined ? { opening } : {}),
  }
}

/**
 * Strictly validate a patch targeting `.dsh/context-continuation.json`.
 * Rejects unknown keys (including `prompt`), non-relative `contextDir` values,
 * and malformed `opening` unions.
 */
export function parseWorkspaceContextPatch(
  raw: unknown,
): { readonly ok: true; readonly value: WorkspaceContextPatch } | { readonly ok: false; readonly message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Workspace config patch must be a JSON object.' }
  }
  for (const key of Object.keys(raw)) {
    if (!WORKSPACE_CONFIG_KEYS.has(key)) {
      return { ok: false, message: `Unsupported workspace config key "${key}".` }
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
      ...(contextDir !== undefined ? { contextDir } : {}),
      ...(placeholderByDefault !== undefined ? { placeholderByDefault } : {}),
      ...(requireTemplate !== undefined ? { requireTemplate } : {}),
      ...(opening !== undefined ? { opening } : {}),
    },
  }
}

/** Merge a validated patch onto a workspace config, returning keys in canonical order. */
export function applyWorkspaceContextPatch(
  current: WorkspaceContextConfig,
  patch: WorkspaceContextPatch,
): WorkspaceContextConfig {
  const contextDir = Object.hasOwn(patch, 'contextDir')
    ? (patch.contextDir ?? undefined)
    : current.contextDir
  const placeholderByDefault = Object.hasOwn(patch, 'placeholderByDefault')
    ? (patch.placeholderByDefault ?? undefined)
    : current.placeholderByDefault
  const requireTemplate = Object.hasOwn(patch, 'requireTemplate')
    ? (patch.requireTemplate ?? undefined)
    : current.requireTemplate
  const opening = Object.hasOwn(patch, 'opening')
    ? (patch.opening ?? undefined)
    : current.opening
  return parseWorkspaceContextConfig({
    ...(contextDir !== undefined ? { contextDir } : {}),
    ...(placeholderByDefault !== undefined ? { placeholderByDefault } : {}),
    ...(requireTemplate !== undefined ? { requireTemplate } : {}),
    ...(opening !== undefined ? { opening } : {}),
  })
}

/** Check whether a user override layer explicitly sets `field`. */
export function hasUserOverride(userLayer: unknown, field: keyof ContextContinuationConfig): boolean {
  return isPlainObject(userLayer) && Object.hasOwn(userLayer, field)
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
      if (placeholder && !promptCfg.template.includes('{{lifecycle}}') && !promptCfg.template.includes('.deadbeef')) {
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
  readonly archived?: boolean
}): string {
  const dir = normalizeContextDir(params.contextDir)
  const openingCfg = normalizeTemplateConfig(params.opening)
  switch (openingCfg.mode) {
    case 'disabled':
      return ''
    case 'builtin': {
      const raw = params.localizedDefaultOpening
        ?? (params.archived ? defaultArchivedOpeningForLocale(params.locale) : defaultOpeningForLocale(params.locale))
      return raw.trim() === '' ? '' : expandDirPlaceholder(raw, dir).trim()
    }
    case 'custom':
      return openingCfg.template.trim() === '' ? '' : expandDirPlaceholder(openingCfg.template, dir).trim()
  }
}
