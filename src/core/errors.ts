/**
 * Typed domain errors shared across core validators, Node lifecycle primitives,
 * CLI, MCP, and DSH Host adapters.
 *
 * Pure module with zero Node, DOM, or framework imports.
 */

/** Exhaustive domain error codes produced by context continuation operations. */
export type ContextErrorCode =
  | 'invalid-input'
  | 'not-found'
  | 'already-exists'
  | 'missing-template'
  | 'reserved-directory'
  | 'outside-context'
  | 'not-a-directory'
  | 'scratch-not-empty'
  | 'discard-protected'
  | 'write-denied'

/** Domain error carrying a stable {@link ContextErrorCode}. */
export class ContextContinuationError extends Error {
  readonly code: ContextErrorCode

  constructor(code: ContextErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ContextContinuationError'
    this.code = code
  }
}

/** Narrow an unknown thrown value to {@link ContextContinuationError}. */
export function isContextContinuationError(error: unknown): error is ContextContinuationError {
  return error instanceof ContextContinuationError
}

/** Convert an unknown thrown value into a {@link ContextContinuationError}. */
export function toContextContinuationError(
  error: unknown,
  fallbackCode: ContextErrorCode = 'invalid-input',
): ContextContinuationError {
  if (error instanceof ContextContinuationError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new ContextContinuationError(fallbackCode, message, error instanceof Error ? { cause: error } : undefined)
}

/** Map a {@link ContextErrorCode} to the corresponding HTTP status code. */
export function httpStatusForContextErrorCode(code: ContextErrorCode): 400 | 403 | 404 | 409 {
  switch (code) {
    case 'not-found':
      return 404
    case 'write-denied':
      return 403
    case 'already-exists':
    case 'scratch-not-empty':
    case 'discard-protected':
      return 409
    case 'invalid-input':
    case 'missing-template':
    case 'reserved-directory':
    case 'outside-context':
    case 'not-a-directory':
      return 400
  }
}
