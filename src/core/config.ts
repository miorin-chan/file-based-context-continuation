/**
 * Shared configuration constants, typed template configuration, validation,
 * localization defaults, and template expansion helpers for file-based context
 * continuation.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

/** Default workspace-relative directory for durable task records. */
export const DEFAULT_CONTEXT_DIR = 'tasks'

/** Built-in lifecycle rule for active-record-by-default mode. */
export const ACTIVE_LIFECYCLE_RULE = '- For substantive work (investigation, design, multi-step implementation, or staged debugging; skip trivial one-off Q&A), manage records under `{{dir}}/` with `context_records` (or the `fbcc` CLI) instead of manual `mkdir`/`mv`: check active records first (`list`), reuse an existing record when continuing that task (including paths referenced with `@` at session start), or scaffold `{{dir}}/YYYY-MM-DD-<slug>/README.md` (`create`); archive completed or discarded records (`archive`, with `dropScratch: true` when `scratch/` is non-empty) once no open items remain.'

/** Built-in lifecycle rules for `.deadbeef` placeholder-by-default mode. */
export const PLACEHOLDER_LIFECYCLE_RULE = [
  '- Manage records under `{{dir}}/` with `context_records` (or the `fbcc` CLI) instead of manual `mkdir`/`mv`: check active records first (`list`) and reuse an existing record when continuing that task (including paths referenced with `@` at session start). Otherwise start every new session—including exploratory discussions—by creating a `.deadbeef` placeholder record under `{{dir}}/YYYY-MM-DD-<slug>/` (`create`).',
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

/** Parsed outcome for validating a user-supplied context directory path. */
export type ContextDirValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: ContextDirError }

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
