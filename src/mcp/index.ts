/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server exposing file-based context
 * continuation tools, prompts, and resources.
 *
 * Accepts both newline-delimited JSON (MCP standard stdio) and LSP-style
 * `Content-Length` framing, replying in the framing used by the client.
 */

import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Readable, Writable } from 'node:stream'
import { DEFAULT_CONTEXT_DIR, resolvePromptText } from '../core/config.js'
import { extractContextFiles } from '../core/links.js'
import {
  archiveTaskRecord,
  auditTaskRecords,
  createTaskRecord,
  establishTaskRecord,
  listTaskRecords,
  mimeTypeForPath,
  readContextFile,
  resolveHandoffTarget,
} from '../node/records.js'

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

/** Server construction options shared by {@link createMcpServer} and {@link attachMcpStreams}. */
export interface McpServerOptions {
  readonly rootDir?: string
  readonly contextDir?: string
  readonly placeholderByDefault?: boolean
  readonly locale?: string
}

/** Pure MCP JSON-RPC dispatcher returned by {@link createMcpServer}. */
export interface McpServer {
  handleMessage(message: unknown): JsonRpcResponse | undefined
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  return typeof value === 'string' ? value : undefined
}

function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = optionalString(obj, key)
  if (value === undefined || value.trim() === '') {
    throw new RpcError(-32602, `Missing required string argument "${key}".`)
  }
  return value
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key]
  return typeof value === 'boolean' ? value : undefined
}

function optionalStringArray(obj: Record<string, unknown>, key: string): readonly string[] | undefined {
  const value = obj[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new RpcError(-32602, `Argument "${key}" must be an array of strings.`)
  }
  return value
}

function toolJson(payload: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  }
}

const TOOL_DEFINITIONS = [
  {
    name: 'context_extract_links',
    description: 'Extract Markdown file links pointing strictly inside the configured context directory.',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Assistant reply or Markdown text to scan.' },
        contextDir: { type: 'string', description: 'Override context directory (defaults to server setting).' },
      },
      required: ['markdown'],
    },
  },
  {
    name: 'context_prepare_handoff',
    description: 'Build @file mentions and an opening prompt from Markdown links, an active task record, or explicit context paths.',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Markdown text containing context file links.' },
        task: { type: 'string', description: 'Active task directory name, slug, or path.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Explicit file paths inside the context directory.' },
        contextDir: { type: 'string' },
        openingTemplate: { type: 'string' },
        locale: { type: 'string' },
        includeContents: { type: 'boolean', description: 'Include bounded UTF-8 file contents in the response.' },
      },
    },
  },
  {
    name: 'task_create',
    description: 'Create a dated task record directory under the configured context folder.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'ASCII kebab-case slug without YYYY-MM-DD prefix.' },
        title: { type: 'string' },
        date: { type: 'string', description: 'Optional YYYY-MM-DD date.' },
        placeholder: { type: 'boolean', description: 'Write an empty .deadbeef placeholder marker (defaults to server placeholderByDefault setting).' },
        requireTemplate: { type: 'boolean', description: 'Fail instead of using the built-in template when _template/README.md is missing.' },
        dryRun: { type: 'boolean' },
        contextDir: { type: 'string' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'task_establish',
    description: 'Promote a .deadbeef placeholder record to an active record.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task directory name, active slug, or path.' },
        dryRun: { type: 'boolean' },
        contextDir: { type: 'string' },
      },
      required: ['task'],
    },
  },
  {
    name: 'task_list',
    description: 'List active dated task records and their durable files.',
    inputSchema: {
      type: 'object',
      properties: {
        contextDir: { type: 'string' },
      },
    },
  },
  {
    name: 'task_archive',
    description: 'Atomically archive an active task directory into archive/<contextDir>/<year|deadbeef>/<name>.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task directory name or path.' },
        dropScratch: { type: 'boolean' },
        forcePlaceholder: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        contextDir: { type: 'string' },
      },
      required: ['task'],
    },
  },
  {
    name: 'task_audit',
    description: 'Report duplicate task directories, non-empty scratch folders, and leftover .deadbeef markers.',
    inputSchema: {
      type: 'object',
      properties: {
        contextDir: { type: 'string' },
      },
    },
  },
] as const

const PROMPT_DEFINITIONS = [
  {
    name: 'context-continuation-instructions',
    description: 'System prompt instructing an agent to record high-signal state in the context folder and cite files at the end.',
    arguments: [
      { name: 'contextDir', description: 'Override context directory.', required: false },
    ],
  },
  {
    name: 'continue-from-context',
    description: 'Create a fresh-session continuation prompt embedding matched context files and the localized opening prompt.',
    arguments: [
      { name: 'task', description: 'Active task name or slug.', required: false },
      { name: 'markdown', description: 'Markdown reply citing context files.', required: false },
      { name: 'contextDir', description: 'Override context directory.', required: false },
      { name: 'openingTemplate', description: 'Custom opening prompt template.', required: false },
      { name: 'locale', description: 'Locale code for default opening text.', required: false },
    ],
  },
] as const

/** Create a framework-free MCP JSON-RPC dispatcher bound to `options`. */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const defaultDir = options.contextDir ?? DEFAULT_CONTEXT_DIR
  const defaultPlaceholder = options.placeholderByDefault === true
  const defaultLocale = options.locale

  function callTool(name: string, args: Record<string, unknown>) {
    const contextDir = optionalString(args, 'contextDir') ?? defaultDir
    switch (name) {
      case 'context_extract_links': {
        const markdown = requiredString(args, 'markdown')
        return toolJson({
          contextDir,
          files: extractContextFiles({ markdown, contextDir, cwd: rootDir }),
        })
      }
      case 'context_prepare_handoff': {
        const openingTemplate = optionalString(args, 'openingTemplate')
        return toolJson(resolveHandoffTarget({
          rootDir,
          contextDir,
          markdown: optionalString(args, 'markdown'),
          task: optionalString(args, 'task'),
          files: optionalStringArray(args, 'files'),
          openingTemplate,
          hasOpeningOverride: Object.hasOwn(args, 'openingTemplate'),
          locale: optionalString(args, 'locale') ?? defaultLocale,
          includeContents: optionalBoolean(args, 'includeContents'),
        }))
      }
      case 'task_create': {
        const created = createTaskRecord({
          rootDir,
          contextDir,
          slug: requiredString(args, 'slug'),
          title: optionalString(args, 'title'),
          date: optionalString(args, 'date'),
          placeholder: optionalBoolean(args, 'placeholder') ?? defaultPlaceholder,
          requireTemplate: optionalBoolean(args, 'requireTemplate'),
          dryRun: optionalBoolean(args, 'dryRun'),
        })
        return toolJson(
          created.placeholderPath !== undefined
            ? {
              ...created,
              nextStep: 'Keep .deadbeef while exploring; call task_establish once active work is confirmed, or task_archive directly to route an unestablished placeholder into deadbeef/.',
            }
            : created,
        )
      }
      case 'task_establish': {
        return toolJson(establishTaskRecord({
          rootDir,
          contextDir,
          task: requiredString(args, 'task'),
          dryRun: optionalBoolean(args, 'dryRun'),
        }))
      }
      case 'task_list': {
        return toolJson({
          contextDir,
          records: listTaskRecords({ rootDir, contextDir }),
        })
      }
      case 'task_archive': {
        return toolJson(archiveTaskRecord({
          rootDir,
          contextDir,
          task: requiredString(args, 'task'),
          dropScratch: optionalBoolean(args, 'dropScratch'),
          forcePlaceholder: optionalBoolean(args, 'forcePlaceholder'),
          dryRun: optionalBoolean(args, 'dryRun'),
        }))
      }
      case 'task_audit': {
        return toolJson(auditTaskRecords({ rootDir, contextDir }))
      }
      default:
        throw new RpcError(-32601, `Unknown tool: ${name}`)
    }
  }

  function getPrompt(name: string, args: Record<string, unknown>) {
    const contextDir = optionalString(args, 'contextDir') ?? defaultDir
    if (name === 'context-continuation-instructions') {
      const text = resolvePromptText({ contextDir, placeholderByDefault: defaultPlaceholder })
      return {
        description: 'File-based context continuation guidance',
        messages: [{ role: 'user', content: { type: 'text', text } }],
      }
    }
    if (name === 'continue-from-context') {
      const result = resolveHandoffTarget({
        rootDir,
        contextDir,
        markdown: optionalString(args, 'markdown'),
        task: optionalString(args, 'task'),
        openingTemplate: optionalString(args, 'openingTemplate'),
        hasOpeningOverride: Object.hasOwn(args, 'openingTemplate'),
        locale: optionalString(args, 'locale') ?? defaultLocale,
        includeContents: true,
      })
      const messages = [
        ...(result.fileContents ?? []).map(item => ({
          role: 'user',
          content: {
            type: 'resource',
            resource: {
              uri: item.uri,
              mimeType: item.mimeType,
              text: item.text,
            },
          },
        })),
        {
          role: 'user',
          content: { type: 'text', text: result.promptText },
        },
      ]
      return {
        description: 'Context files and opening prompt for a fresh session',
        messages,
      }
    }
    throw new RpcError(-32601, `Unknown prompt: ${name}`)
  }

  function listResources() {
    const resources = listTaskRecords({ rootDir, contextDir: defaultDir }).flatMap(record =>
      record.files.map((rel) => {
        const abs = isAbsolute(record.taskDir)
          ? resolve(record.taskDir, rel)
          : resolve(rootDir, record.taskDir, rel)
        return {
          uri: pathToFileURL(abs).href,
          name: `${record.name}/${rel}`,
          mimeType: mimeTypeForPath(rel),
        }
      }),
    )
    return { resources }
  }

  function readResource(params: Record<string, unknown>) {
    const uri = requiredString(params, 'uri')
    try {
      const content = readContextFile({ rootDir, contextDir: defaultDir, uriOrPath: uri })
      return {
        contents: [{
          uri: content.uri,
          mimeType: content.mimeType,
          text: content.text,
        }],
      }
    } catch (error) {
      throw new RpcError(-32602, error instanceof Error ? error.message : String(error))
    }
  }

  return {
    handleMessage(raw: unknown): JsonRpcResponse | undefined {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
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
                capabilities: { tools: {}, prompts: {}, resources: {} },
                serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
              },
            }
          }
          case 'ping':
            return { jsonrpc: '2.0', id, result: {} }
          case 'tools/list':
            return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } }
          case 'tools/call': {
            const toolName = requiredString(params, 'name')
            const toolArgs = asRecord(params.arguments)
            try {
              return { jsonrpc: '2.0', id, result: callTool(toolName, toolArgs) }
            } catch (error) {
              if (error instanceof RpcError && error.code === -32601) throw error
              return {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
                  isError: true,
                },
              }
            }
          }
          case 'prompts/list':
            return { jsonrpc: '2.0', id, result: { prompts: PROMPT_DEFINITIONS } }
          case 'prompts/get': {
            const promptName = requiredString(params, 'name')
            const promptArgs = asRecord(params.arguments)
            return { jsonrpc: '2.0', id, result: getPrompt(promptName, promptArgs) }
          }
          case 'resources/list':
            return { jsonrpc: '2.0', id, result: listResources() }
          case 'resources/read':
            return { jsonrpc: '2.0', id, result: readResource(params) }
          default:
            throw new RpcError(-32601, `Method not found: ${req.method}`)
        }
      } catch (error) {
        const code = error instanceof RpcError ? error.code : -32603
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
  let lastFraming: FramingMode = 'newline'

  const dispatchText = (rawText: string, mode: FramingMode): void => {
    lastFraming = mode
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
    const response = server.handleMessage(parsed)
    if (response !== undefined) writeFrame(output, response, mode)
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
          writeFrame(output, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Invalid Content-Length header.' },
          }, lastFraming)
          continue
        }
        const length = Number(match[1])
        const bodyStart = sepIdx + 4
        if (buffer.length < bodyStart + length) return
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
        buffer = buffer.subarray(bodyStart + length)
        dispatchText(body, 'content-length')
        continue
      }

      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (line === '') continue
      dispatchText(line, 'newline')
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
        dispatchText(leftover, 'newline')
      }
      input.off('data', onData)
      done()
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
