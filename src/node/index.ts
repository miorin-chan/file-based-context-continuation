/**
 * Public surface of the Node adapter layer.
 *
 * Exports what an interface needs to translate input, ask for permission and show results.
 * Workspace lookup, settings, paths and record primitives stay private, so that no interface
 * can rebuild a call from its parts. `test/node.test.mts` pins this list.
 */

export {
  ContextContinuationError,
  httpStatusForContextErrorCode,
  isContextContinuationError,
  toContextContinuationError,
  type ContextErrorCode,
} from '../core/errors.js'

export {
  isPathWithinRoots,
  type HandoffSource,
  type ListRecordsScope,
  type RecordCounts,
  type SearchRecordHit,
  type TaskRecordSummary,
} from './records.js'

export type { RecordFilePreview } from './preview.js'

export { CONTEXT_RECORDS_RESULT_SCHEMAS, type ResultSchemaNode } from './result-schema.js'

export {
  CONTEXT_RECORDS_PARAMETERS_SCHEMA,
  CONTEXT_RECORDS_TOOL_DESCRIPTION,
  createContextContinuationService,
  formatContextResult,
  parseContextRecordsArgs,
  parseHandoffArgs,
  writeActionOf,
  type ContextContinuationService,
  type ContextExecutionResult,
  type ContextRecordsAction,
  type ContextRecordsExecutionResult,
  type ContextServiceConfig,
  type ExtractLinksExecutionResult,
  type FormattedContextOutput,
  type HandoffExecutionResult,
  type ParsedContextRecordsArgs,
  type ParsedExtractLinksArgs,
  type ParsedHandoffArgs,
  type PromptExecutionResult,
  type RecordWriteAction,
  type RecordWriteRequest,
  type WorkspaceDescription,
} from './service.js'

export {
  initWorkspaceContext,
  uninitWorkspaceContext,
  type InitWorkspaceResult,
  type UninitWorkspaceResult,
} from './workspace-config.js'
