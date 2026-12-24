/**
 * Shared configuration constants, validation, localization defaults, and
 * template expansion helpers for file-based context continuation.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

/** Default workspace-relative directory for durable task records. */
export const DEFAULT_CONTEXT_DIR = 'tasks'

/**
 * Default system-prompt template injected into root conversations.
 * `{{dir}}` is expanded by {@link expandDirPlaceholder} so hosts can keep
 * template interpolation disabled and preserve arbitrary custom braces verbatim.
 */
export const DEFAULT_PROMPT_TEMPLATE = [
  'File-based context continuation (`{{dir}}/`):',
  '- For substantive work (investigation, design, multi-step implementation, or staged debugging; skip trivial one-off Q&A), maintain concise, durable working records under `{{dir}}/` so a fresh session can continue from files alone without prior chat history.',
  '- Reuse an existing record under `{{dir}}/` when continuing that task (including files referenced with `@` at session start); otherwise scaffold `{{dir}}/YYYY-MM-DD-<slug>/README.md` (preferring registered context-record lifecycle tools when available, or any workspace templates/scripts for `{{dir}}/`), and archive completed or discarded records when the task wraps up with no open items.',
  '- Keep only high-signal state in those files: goal and scope, confirmed decisions, current progress and verification status, and concrete remaining steps—update them in place instead of dumping raw logs.',
  '- Whenever active record files under `{{dir}}/` exist for the current task, cite them as Markdown file links (pointing to their path inside `{{dir}}/`) at the end of your final response so the user can continue in a fresh session directly from those context files.',
].join('\n')

/**
 * Built-in prompt template used when `placeholderByDefault` is enabled,
 * guiding agents to start new sessions with a `.deadbeef` placeholder record
 * and promote (`establish`) it once confirmed for active work.
 */
export const DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE = [
  'File-based context continuation (`{{dir}}/`):',
  '- Maintain concise, durable working records under `{{dir}}/` so a fresh session can continue from files alone without prior chat history.',
  '- Reuse an existing record under `{{dir}}/` when continuing that task (including files referenced with `@` at session start); otherwise start every new session (including exploratory discussions) by scaffolding a `.deadbeef` placeholder record under `{{dir}}/YYYY-MM-DD-<slug>/` (preferring registered context-record lifecycle tools when available), promote it (`establish`) once confirmed for active work, and archive completed or unestablished placeholder records when wrapping up with no open items.',
  '- Keep only high-signal state in those files: goal and scope, confirmed decisions, current progress and verification status, and concrete remaining steps—update them in place instead of dumping raw logs.',
  '- Whenever active record files under `{{dir}}/` exist for the current task, cite them as Markdown file links (pointing to their path inside `{{dir}}/`) at the end of your final response so the user can continue in a fresh session directly from those context files.',
].join('\n')

/** Return the built-in system-prompt template for the given placeholder mode. */
export function builtinPromptTemplate(placeholderByDefault = false): string {
  return placeholderByDefault ? DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE : DEFAULT_PROMPT_TEMPLATE
}

/** Supported built-in locales for default handoff opening prompts. */
export const SUPPORTED_LOCALES = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru'] as const

/** One built-in locale identifier. */
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

/** Localized default opening prompts inserted after prefilled `@file` references. */
export const DEFAULT_OPENINGS: Readonly<Record<SupportedLocale, string>> = {
  en: 'Read the referenced context files above to pick up the goal, confirmed decisions, and remaining items, then continue.',
  zh: '先阅读上述上下文文件，承接其中的目标、已确认结论与未完事项，继续推进。',
  ja: '上記のコンテキストファイルを読み取り、目標・確定事項・残りの作業を引き継いで進めてください。',
  de: 'Lesen Sie zuerst die oben referenzierten Kontextdateien, übernehmen Sie Ziel, bestätigte Entscheidungen und offene Punkte und fahren Sie fort.',
  es: 'Lea primero los archivos de contexto citados arriba para retomar el objetivo, las decisiones confirmadas y las tareas pendientes, y continúe.',
  fr: 'Lisez d’abord les fichiers de contexte référencés ci-dessus pour reprendre l’objectif, les décisions confirmées et les points restants, puis poursuivez.',
  pt: 'Leia primeiro os arquivos de contexto referenciados acima para retomar o objetivo, as decisões confirmadas e os itens pendentes, e continue.',
  ru: 'Сначала прочитайте указанные выше контекстные файлы, чтобы принять цель, подтверждённые решения и оставшиеся шаги, затем продолжите работу.',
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

/** Live persisted plugin/tool configuration. */
export interface ContextContinuationConfig {
  readonly contextDir: string
  readonly placeholderByDefault: boolean
  readonly promptTemplate: string
  readonly openingTemplate: string
}

/**
 * Default configuration values. `placeholderByDefault` stays `false` so
 * general installs create active records without `.deadbeef`, and
 * `openingTemplate` stays empty so uncustomized installs resolve
 * {@link defaultOpeningForLocale} for the active language.
 */
export const DEFAULT_CONFIG: ContextContinuationConfig = {
  contextDir: DEFAULT_CONTEXT_DIR,
  placeholderByDefault: false,
  promptTemplate: DEFAULT_PROMPT_TEMPLATE,
  openingTemplate: '',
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

/**
 * Check whether a user override layer explicitly sets `field`.
 * Presence distinguishes an intentionally empty override from an uncustomized default.
 */
export function hasUserOverride(userLayer: unknown, field: keyof ContextContinuationConfig): boolean {
  return typeof userLayer === 'object'
    && userLayer !== null
    && !Array.isArray(userLayer)
    && Object.hasOwn(userLayer, field)
}

/** Replace every literal `{{dir}}` token with the normalized context directory. */
export function expandDirPlaceholder(template: string, contextDir: string): string {
  return template.replaceAll('{{dir}}', () => contextDir)
}

/**
 * Resolve the effective system-prompt text for the current config.
 * An explicitly blank `promptTemplate` pauses injection by returning `''`.
 */
export function resolvePromptText(config: {
  readonly contextDir?: unknown
  readonly placeholderByDefault?: unknown
  readonly promptTemplate?: unknown
  readonly hasPromptOverride?: boolean
}): string {
  const dir = normalizeContextDir(config.contextDir)
  const builtin = builtinPromptTemplate(config.placeholderByDefault === true)
  const useCustom = typeof config.promptTemplate === 'string'
    && (config.hasPromptOverride ?? (
      config.promptTemplate !== DEFAULT_PROMPT_TEMPLATE
      && config.promptTemplate !== DEFAULT_PLACEHOLDER_PROMPT_TEMPLATE
    ))
  const template = useCustom ? (config.promptTemplate as string) : builtin
  if (template.trim() === '') return ''
  return expandDirPlaceholder(template, dir).trim()
}

/**
 * Resolve the opening text inserted after prefilled `@file` references.
 * Uncustomized installs use the active locale's built-in opening prompt; an
 * explicit empty user override prefills file references only.
 */
export function resolveOpeningText(params: {
  readonly contextDir: string
  readonly configuredOpening: string
  readonly hasOpeningOverride: boolean
  readonly localizedDefaultOpening: string
}): string {
  const raw = params.hasOpeningOverride ? params.configuredOpening : params.localizedDefaultOpening
  if (raw.trim() === '') return ''
  return expandDirPlaceholder(raw, normalizeContextDir(params.contextDir)).trim()
}
