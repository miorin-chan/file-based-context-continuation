/**
 * JSON Schema of `context_records` results, for hosts whose tools declare their output.
 *
 * Each description is checked against the result type: a missing, extra or wrongly
 * typed field, or a wrong optional mark, does not compile.
 */

import type { ArchiveBucket } from '../core/lifecycle.js'
import { LIST_RECORDS_SCOPES, type SearchRecordHit, type TaskRecordSummary } from './records.js'
import type { ContextRecordsAction, ContextRecordsExecutionResult } from './service.js'

interface TextNode { readonly type: 'string'; readonly const?: string; readonly enum?: readonly string[] }
interface IntegerNode { readonly type: 'integer'; readonly description?: string }
interface FlagNode { readonly type: 'boolean'; readonly const?: boolean; readonly description?: string }
interface ListNode { readonly type: 'array'; readonly items: ResultSchemaNode; readonly description?: string }
interface ObjectNode {
  readonly type: 'object'
  readonly additionalProperties: false
  readonly required: readonly string[]
  readonly properties: Readonly<Record<string, ResultSchemaNode>>
}

/** The JSON Schema subset used to describe results. */
export type ResultSchemaNode = TextNode | IntegerNode | FlagNode | ListNode | ObjectNode

type NodeFor<V> = V extends string ? TextNode
  : V extends number ? IntegerNode
    : V extends boolean ? FlagNode
      : V extends readonly unknown[] ? ListNode
        : ObjectNode

/** Marks a field that the result type declares optional. */
interface OptionalNode<N> { readonly optional: N }

type Described<T> = {
  readonly [K in keyof T]-?: {} extends Pick<T, K> ? OptionalNode<NodeFor<Exclude<T[K], undefined>>> : NodeFor<T[K]>
}

const TEXT: TextNode = { type: 'string' }
const INTEGER: IntegerNode = { type: 'integer' }
const FLAG: FlagNode = { type: 'boolean' }
const TEXTS: ListNode = { type: 'array', items: TEXT }

function optional<N>(node: N): OptionalNode<N> {
  return { optional: node }
}

function object<T>(fields: Described<T>): ObjectNode {
  const entries = Object.entries(fields as Readonly<Record<string, ResultSchemaNode | OptionalNode<ResultSchemaNode>>>)
  return {
    type: 'object',
    additionalProperties: false,
    required: entries.filter(([, node]) => !('optional' in node)).map(([key]) => key),
    properties: Object.fromEntries(entries.map(([key, node]) => [key, 'optional' in node ? node.optional : node])),
  }
}

function listOf<T>(fields: Described<T>, description?: string): ListNode {
  return { type: 'array', items: object<T>(fields), ...(description !== undefined ? { description } : {}) }
}

type ResultOf<A extends ContextRecordsAction> = Extract<ContextRecordsExecutionResult, { readonly action: A }>
type Item<T> = T extends readonly (infer U)[] ? U : never

const BUCKETS: readonly ArchiveBucket[] = ['formal', 'deadbeef']
const BUCKET: TextNode = { type: 'string', enum: BUCKETS }

const RECORD: Described<TaskRecordSummary> = {
  name: TEXT,
  title: TEXT,
  state: { type: 'string', enum: ['active', 'archived'] },
  archiveBucket: optional(BUCKET),
  taskDir: TEXT,
  readmePath: optional(TEXT),
  files: { ...TEXTS, description: 'Bounded breadth-first excerpt of durable files (depth <= 2, max 32 files).' },
  omittedFiles: optional({ ...INTEGER, description: 'Number of additional durable files omitted beyond files.' }),
  omittedDirs: optional({ ...TEXTS, description: 'Non-empty subdirectories skipped by depth, VCS, or build/cache bounds.' }),
  omittedDirsTruncated: optional({
    type: 'boolean',
    const: true,
    description: 'True when more non-empty subdirectories were skipped beyond omittedDirs.',
  }),
  hasPlaceholder: FLAG,
  scratchEntries: INTEGER,
}

// Shared parts are typed on their own, because spreading them below hides extra fields from the compiler.
type EnvelopeKey = 'ok' | 'action' | 'workspace' | 'contextDir'

function envelope(action: ContextRecordsAction): Described<Pick<ContextRecordsExecutionResult, EnvelopeKey>> {
  return {
    ok: { type: 'boolean', const: true },
    action: { type: 'string', const: action },
    workspace: TEXT,
    contextDir: TEXT,
  }
}

const PAGE: Described<Omit<ResultOf<'list'>, EnvelopeKey | 'records'>> = {
  activeWarning: optional(TEXT),
  archiveDir: TEXT,
  scope: { type: 'string', enum: LIST_RECORDS_SCOPES },
  includeDeadbeef: FLAG,
  counts: object<ResultOf<'list'>['counts']>({ active: INTEGER, archivedFormal: INTEGER, archivedDeadbeef: INTEGER }),
  total: INTEGER,
  offset: INTEGER,
  limit: optional(INTEGER),
  nextOffset: optional(INTEGER),
}

const MOVE: Described<Omit<ResultOf<'restore'>, EnvelopeKey | 'activeWarning'>> = {
  name: TEXT,
  source: TEXT,
  destination: TEXT,
  bucket: BUCKET,
  establishedPlaceholder: FLAG,
  externalReferences: listOf<Item<ResultOf<'archive'>['externalReferences']>>({ file: TEXT, line: INTEGER }),
  dryRun: FLAG,
}

const RESULTS: { readonly [A in ContextRecordsAction]: ObjectNode } = {
  list: object<ResultOf<'list'>>({
    ...envelope('list'),
    ...PAGE,
    records: listOf<TaskRecordSummary>(RECORD),
  }),
  search: object<ResultOf<'search'>>({
    ...envelope('search'),
    ...PAGE,
    query: TEXT,
    records: listOf<SearchRecordHit>({
      ...RECORD,
      matches: listOf<Item<SearchRecordHit['matches']>>(
        { file: TEXT, line: INTEGER, preview: TEXT },
        'Up to 3 line-level excerpt matches for this record.',
      ),
    }),
  }),
  create: object<ResultOf<'create'>>({
    ...envelope('create'),
    activeWarning: optional(TEXT),
    name: TEXT,
    taskDir: TEXT,
    readmePath: TEXT,
    metadataPath: TEXT,
    hasPlaceholder: FLAG,
    dryRun: FLAG,
  }),
  establish: object<ResultOf<'establish'>>({
    ...envelope('establish'),
    name: TEXT,
    taskDir: TEXT,
    readmePath: optional(TEXT),
    metadataPath: TEXT,
    hadPlaceholder: FLAG,
    dryRun: FLAG,
  }),
  archive: object<ResultOf<'archive'>>({
    ...envelope('archive'),
    ...MOVE,
    forcedPlaceholder: FLAG,
    droppedScratchEntries: TEXTS,
  }),
  restore: object<ResultOf<'restore'>>({
    ...envelope('restore'),
    ...MOVE,
    activeWarning: optional(TEXT),
  }),
  audit: object<ResultOf<'audit'>>({
    ...envelope('audit'),
    duplicates: listOf<Item<ResultOf<'audit'>['duplicates']>>({ name: TEXT, taskDir: TEXT, archiveDir: TEXT }),
    nonEmptyScratch: listOf<Item<ResultOf<'audit'>['nonEmptyScratch']>>({ name: TEXT, scratchDir: TEXT, entries: TEXTS }),
    placeholders: listOf<Item<ResultOf<'audit'>['placeholders']>>({
      name: TEXT,
      taskDir: TEXT,
      assessment: object<Item<ResultOf<'audit'>['placeholders']>['assessment']>({
        discardProtected: FLAG,
        extraFiles: TEXTS,
        extraFilesTruncated: optional({ type: 'boolean', const: true }),
        reasons: TEXTS,
      }),
    }),
  }),
}

/** One schema per successful `context_records` action. Hosts add their own shape for failures. */
export const CONTEXT_RECORDS_RESULT_SCHEMAS: readonly ObjectNode[] = Object.values(RESULTS)
