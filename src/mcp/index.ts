/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server exposing file-based context
 * continuation tools and prompts as a thin adapter over
 * {@link ContextContinuationService}.
 *
 * Accepts both newline-delimited JSON (MCP standard stdio) and LSP-style
 * `Content-Length` framing, replying in the framing used by the client.
 */

import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  MCP_CONTEXT_RECORDS_DESCRIPTION,
  MCP_SERVER_INSTRUCTIONS,
  isPlainObject,
  templateConfigFromOptionalString,
  type TemplateConfig,
} from '../core/config.js'
import {
  ContextContinuationError,
  toContextContinuationError,
} from '../core/errors.js'
import {
  CONTEXT_RECORDS_PARAMETERS_SCHEMA,
  createContextContinuationService,
  formatContextResult,
  parseContextRecordsArgs,
  parseHandoffArgs,
  type ContextExecutionResult,
} from '../node/service.js'

const SERVER_NAME = '@miorin/file-based-context-continuation'
const SERVER_VERSION = '0.1.0'
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const

type FramingMode = 'newline' | 'content-length'

interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: unknown
}

interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/** Explicit overrides that take precedence over `.dsh/context-continuation.json`. */
export interface McpOverrideOptions {
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly activeWarningThreshold?: number
  readonly opening?: TemplateConfig
}

/** Server construction options shared by {@link createMcpServer} and {@link attachMcpStreams}. */
export interface McpServerOptions {
  readonly rootDir?: string
  readonly lockRoot?: boolean
  readonly contextDir?: string
  readonly archiveRootDir?: string
  readonly placeholderByDefault?: boolean
  readonly requireTemplate?: boolean
  readonly activeWarningThreshold?: number
  readonly prompt?: TemplateConfig
  readonly opening?: TemplateConfig
  readonly locale?: string
  readonly defaultOverrides?: McpOverrideOptions
}

/** Async MCP JSON-RPC dispatcher returned by {@link createMcpServer}. */
export interface McpServer {
  handleMessage(message: unknown): Promise<JsonRpcResponse | undefined>
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  return typeof value === 'string' ? value : undefined
}

function checkedOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ContextContinuationError('invalid-input', `Argument "${key}" must be a string.`)
  }
  return value
}

function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = optionalString(obj, key)
  if (value === undefined || value.trim() === '') {
    throw new RpcError(-32602, `Missing required string argument "${key}".`)
  }
  return value
}

function toolSuccess(payload: ContextExecutionResult) {
  return {
    content: [{ type: 'text', text: formatContextResult(payload).text }],
    structuredContent: payload,
  }
}

function resolvePerCallRootDir(raw: unknown, lockRoot: boolean): string | undefined {
  if (raw === undefined) return undefined
  if (lockRoot) {
    throw new ContextContinuationError('invalid-input', 'Argument "rootDir" is not allowed when the server workspace root is locked.')
  }
  if (typeof raw !== 'string') {
    throw new ContextContinuationError('invalid-input', 'Argument "rootDir" must be a string.')
  }
  const trimmed = raw.trim()
  if (trimmed === '' || !(isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed))) {
    throw new ContextContinuationError('invalid-input', 'Argument "rootDir" must be an absolute directory path.')
  }
  const resolved = resolve(trimmed)
  if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ContextContinuationError('invalid-input', `Workspace rootDir "${trimmed}" does not exist or is not a directory.`)
  }
  return resolved
}

function buildToolDefinitions(lockRoot: boolean) {
  const inputSchema = lockRoot
    ? CONTEXT_RECORDS_PARAMETERS_SCHEMA
    : {
      ...CONTEXT_RECORDS_PARAMETERS_SCHEMA,
      properties: {
        ...CONTEXT_RECORDS_PARAMETERS_SCHEMA.properties,
        rootDir: { type: 'string', description: 'Absolute workspace root (pass whenever known; overrides server cwd).' },
      },
    }
  return [
    {
      name: 'context_records',
      description: MCP_CONTEXT_RECORDS_DESCRIPTION,
      inputSchema,
    },
  ] as const
}

function buildPromptDefinitions(lockRoot: boolean) {
  const rootArg = lockRoot
    ? []
    : [{ name: 'rootDir', description: 'Absolute workspace root.', required: false }]
  return [
    {
      name: 'context-continuation-instructions',
      description: 'System prompt instructing an agent to record high-signal state in the context folder and cite paths at the end.',
      arguments: [
        ...rootArg,
        { name: 'contextDir', description: 'Override context directory.', required: false },
        { name: 'promptTemplate', description: 'Override prompt template (empty string disables prompt text).', required: false },
      ],
    },
    {
      name: 'continue-from-context',
      description: 'Create a fresh-session continuation prompt referencing matched context paths and the localized opening prompt.',
      arguments: [
        ...rootArg,
        { name: 'task', description: 'Active task name or slug.', required: false },
        { name: 'markdown', description: 'Markdown reply citing context files or directories.', required: false },
        { name: 'paths', description: 'Explicit paths inside the context directory (newline-separated).', required: false },
        { name: 'contextDir', description: 'Override context directory.', required: false },
        { name: 'openingTemplate', description: 'Custom opening prompt template.', required: false },
        { name: 'locale', description: 'Locale code for default opening text.', required: false },
        { name: 'scope', description: 'Link extraction scope: trailing (default) or all.', required: false },
      ],
    },
  ] as const
}

/** Create a framework-free MCP JSON-RPC dispatcher bound to `options`. */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const lockRoot = options.lockRoot === true
  const toolDefinitions = buildToolDefinitions(lockRoot)
  const promptDefinitions = buildPromptDefinitions(lockRoot)
  const service = createContextContinuationService({
    ...options,
    rootDir: resolve(options.rootDir ?? process.cwd()),
    surface: 'tool',
  })

  async function callTool(name: string, args: Record<string, unknown>) {
    switch (name) {
      case 'context_records': {
        const { rootDir: rawRootDir, ...recordArgs } = args
        const rootDir = resolvePerCallRootDir(rawRootDir, lockRoot)
        const parsed = parseContextRecordsArgs(recordArgs)
        if (!parsed.ok) throw new ContextContinuationError(parsed.code, parsed.message)
        return toolSuccess(await service.executeRecords(parsed.value, {
          ...(rootDir !== undefined ? { rootDir } : {}),
          ...(options.defaultOverrides?.contextDir !== undefined ? { contextDir: options.defaultOverrides.contextDir } : {}),
          ...(options.defaultOverrides?.archiveRootDir !== undefined ? { archiveRootDir: options.defaultOverrides.archiveRootDir } : {}),
          ...(options.defaultOverrides?.placeholderByDefault !== undefined ? { placeholderByDefault: options.defaultOverrides.placeholderByDefault } : {}),
          ...(options.defaultOverrides?.requireTemplate !== undefined ? { requireTemplate: options.defaultOverrides.requireTemplate } : {}),
          ...(options.defaultOverrides?.activeWarningThreshold !== undefined ? { activeWarningThreshold: options.defaultOverrides.activeWarningThreshold } : {}),
        }))
      }
      default:
        throw new RpcError(-32601, `Unknown tool: ${name}`)
    }
  }

  function getPrompt(name: string, args: Record<string, unknown>) {
    const { rootDir: rawRootDir, ...restArgs } = args
    const rootDir = resolvePerCallRootDir(rawRootDir, lockRoot)
    const contextDir = checkedOptionalString(restArgs, 'contextDir') ?? options.defaultOverrides?.contextDir
    if (name === 'context-continuation-instructions') {
      const promptTemplate = checkedOptionalString(restArgs, 'promptTemplate')
      const prompt = promptTemplate !== undefined
        ? templateConfigFromOptionalString(promptTemplate)
        : undefined
      const result = service.getPrompt({
        ...(rootDir !== undefined ? { rootDir } : {}),
        ...(contextDir !== undefined ? { contextDir } : {}),
        ...(options.defaultOverrides?.placeholderByDefault !== undefined
          ? { placeholderByDefault: options.defaultOverrides.placeholderByDefault }
          : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      })
      return {
        description: 'File-based context continuation guidance',
        messages: [{ role: 'user', content: { type: 'text', text: result.prompt } }],
      }
    }
    if (name === 'continue-from-context') {
      const parsed = parseHandoffArgs(restArgs, { allowDelimitedPathsString: true })
      if (!parsed.ok) throw new RpcError(-32602, parsed.message)
      const opening = parsed.value.opening ?? options.defaultOverrides?.opening
      const result = service.prepareHandoff(
        { ...parsed.value, ...(opening !== undefined ? { opening } : {}) },
        {
          ...(rootDir !== undefined ? { rootDir } : {}),
          ...(contextDir !== undefined ? { contextDir } : {}),
          ...(options.defaultOverrides?.archiveRootDir !== undefined
            ? { archiveRootDir: options.defaultOverrides.archiveRootDir }
            : {}),
        },
      )
      if (result.targets.length === 0) {
        throw new ContextContinuationError('not-found', `No matching context links found under ${result.contextDir}/.`)
      }
      return {
        description: 'Context path mentions and opening prompt for a fresh session',
        messages: [{
          role: 'user',
          content: { type: 'text', text: result.promptText },
        }],
      }
    }
    throw new RpcError(-32601, `Unknown prompt: ${name}`)
  }

  return {
    async handleMessage(raw: unknown): Promise<JsonRpcResponse | undefined> {
      if (!isPlainObject(raw)) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } }
      }
      const req = raw as JsonRpcRequest
      if (typeof req.method !== 'string') {
        if (req.id === undefined) return undefined
        return { jsonrpc: '2.0', id: req.id ?? null, error: { code: -32600, message: 'Missing method.' } }
      }
      if (req.method.startsWith('notifications/') || req.id === undefined) {
        return undefined
      }
      const id = req.id ?? null
      const params = asRecord(req.params)

      try {
        switch (req.method) {
          case 'initialize': {
            const requested = optionalString(params, 'protocolVersion')
            const protocolVersion = requested !== undefined && SUPPORTED_PROTOCOL_VERSIONS.includes(requested as (typeof SUPPORTED_PROTOCOL_VERSIONS)[number])
              ? requested
              : SUPPORTED_PROTOCOL_VERSIONS[0]
            return {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion,
                capabilities: { tools: {}, prompts: {} },
                serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
                instructions: MCP_SERVER_INSTRUCTIONS,
              },
            }
          }
          case 'ping':
            return { jsonrpc: '2.0', id, result: {} }
          case 'tools/list':
            return { jsonrpc: '2.0', id, result: { tools: toolDefinitions } }
          case 'tools/call': {
            const toolName = requiredString(params, 'name')
            const toolArgs = asRecord(params.arguments)
            try {
              return { jsonrpc: '2.0', id, result: await callTool(toolName, toolArgs) }
            } catch (error) {
              if (error instanceof RpcError && error.code === -32601) throw error
              const domainError = toContextContinuationError(error)
              return {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: domainError.message }],
                  structuredContent: {
                    ok: false,
                    code: domainError.code,
                    message: domainError.message,
                  },
                  isError: true,
                },
              }
            }
          }
          case 'prompts/list':
            return { jsonrpc: '2.0', id, result: { prompts: promptDefinitions } }
          case 'prompts/get': {
            const promptName = requiredString(params, 'name')
            const promptArgs = asRecord(params.arguments)
            return { jsonrpc: '2.0', id, result: getPrompt(promptName, promptArgs) }
          }
          default:
            throw new RpcError(-32601, `Method not found: ${req.method}`)
        }
      } catch (error) {
        const code = error instanceof RpcError
          ? error.code
          : error instanceof ContextContinuationError && error.code === 'invalid-input'
            ? -32602
            : -32603
        const message = error instanceof Error ? error.message : String(error)
        return { jsonrpc: '2.0', id, error: { code, message } }
      }
    },
  }
}

function writeFrame(output: Writable, response: JsonRpcResponse, mode: FramingMode): void {
  const json = JSON.stringify(response)
  if (mode === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8')
    output.write(`Content-Length: ${bytes}\r\n\r\n${json}`)
    return
  }
  output.write(`${json}\n`)
}

/** Attach an MCP server to arbitrary streams (supporting newline JSON and `Content-Length`). */
export function attachMcpStreams(
  input: Readable,
  output: Writable,
  options: McpServerOptions = {},
): Promise<void> {
  const server = createMcpServer(options)
  let buffer = Buffer.alloc(0)
  let pending = Promise.resolve()

  const dispatchText = async (rawText: string, mode: FramingMode): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      writeFrame(output, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      }, mode)
      return
    }
    let response: JsonRpcResponse | undefined
    try {
      response = await server.handleMessage(parsed)
    } catch (error) {
      response = {
        jsonrpc: '2.0',
        id: isPlainObject(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number') ? parsed.id : null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      }
    }
    if (response !== undefined) writeFrame(output, response, mode)
  }

  const enqueueFrame = (rawText: string, mode: FramingMode): void => {
    pending = pending.then(() => dispatchText(rawText, mode)).catch(() => undefined)
  }

  const drain = (): void => {
    while (buffer.length > 0) {
      const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii')
      if (/^content-length:/i.test(preview)) {
        const sepIdx = buffer.indexOf('\r\n\r\n')
        if (sepIdx === -1) return
        const header = buffer.subarray(0, sepIdx).toString('ascii')
        const match = /^content-length:\s*(\d+)\s*$/im.exec(header)
        if (match === null) {
          buffer = buffer.subarray(sepIdx + 4)
          pending = pending.then(() => {
            writeFrame(output, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Invalid Content-Length header.' },
            }, 'content-length')
          }).catch(() => undefined)
          continue
        }
        const length = Number(match[1])
        const bodyStart = sepIdx + 4
        if (buffer.length < bodyStart + length) return
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
        buffer = buffer.subarray(bodyStart + length)
        enqueueFrame(body, 'content-length')
        continue
      }

      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (line === '') continue
      enqueueFrame(line, 'newline')
    }
  }

  return new Promise((done) => {
    const onData = (chunk: Buffer | string): void => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      buffer = buffer.length === 0 ? Buffer.from(bytes) : Buffer.concat([buffer, bytes])
      drain()
    }
    const onEnd = (): void => {
      const leftover = buffer.toString('utf8').trim()
      buffer = Buffer.alloc(0)
      if (leftover !== '' && !/^content-length:/i.test(leftover)) {
        enqueueFrame(leftover, 'newline')
      }
      input.off('data', onData)
      void pending.finally(done)
    }
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('close', onEnd)
  })
}

/** Run the MCP server over `process.stdin` and `process.stdout`. */
export function runMcpStdioServer(options: McpServerOptions = {}): Promise<void> {
  return attachMcpStreams(process.stdin, process.stdout, options)
}
