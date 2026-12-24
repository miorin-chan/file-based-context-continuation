# @miorin/file-based-context-switching

English | [中文](README.zh.md)

Zero-dependency shared package for file-based context switching across agent sessions.
It combines a pure isomorphic core (`./core`), a Node.js record lifecycle (`./node`) that works with any relative,
nested, or external `contextDir`, the `fbcs` CLI, and a stdio MCP server (`./mcp`).

See [DESIGN.md](DESIGN.md) (Chinese) for architecture invariants, future frontend plans,
and the mapping to retire workspace `tools/task-*.mts` scripts.

## Exports

- `@miorin/file-based-context-switching` / `./core`: pure validation, prompt template expansion,
  8-locale default openings, Markdown link extraction, `matchContextFilePaths`, `composeHandoffPayload`,
  and pure record lifecycle rules (date/slug validation, template rendering, status promotion,
  and `.deadbeef` placeholder heuristics).
- `./node`: `resolveContextPaths`, `createTaskRecord`, `establishTaskRecord`, `listTaskRecords`,
  `archiveTaskRecord`, `auditTaskRecords`, `findTaskReferences`, `assessPlaceholderTask`,
  `resolveHandoffTarget`, and `readContextFile`.
- `./mcp`: `createMcpServer`, `attachMcpStreams`, and `runMcpStdioServer` (supports both newline-delimited JSON
  and `Content-Length` framing).
- `./cli` / `fbcs`: command-line and stdio MCP entrypoint.

## CLI Quick Start

```sh
fbcs prompt --dir tasks
fbcs new auth-flow --title "Auth flow review" --dir tasks --placeholder
fbcs establish auth-flow --dir tasks
fbcs list --dir tasks
fbcs extract reply.md --dir tasks --json
fbcs handoff auth-flow --dir tasks --locale en
fbcs audit --dir tasks
fbcs archive 2026-12-24-auth-flow --dir tasks --drop-scratch
fbcs mcp --dir tasks --locale en
```

Common flags: `--dir <dir>`, `--archive-dir <dir>`, `--cwd <dir>`, `--json`, `--dry-run`.
Creation flags: `--require-template`, `--template <path>`, `--placeholder`, `--date YYYY-MM-DD`, `--title <text>`.
Archive flags: `--drop-scratch`, `--force-placeholder` / `--longer-than-usual-deadbeef`, `--audit`.

## MCP Server Configuration

```json
{
  "mcpServers": {
    "context-switching": {
      "command": "node",
      "args": ["/path/to/packages/file-based-context-switching/dist/cli.js", "mcp", "--dir", "tasks", "--locale", "en"]
    }
  }
}
```

Capabilities:

- **Tools**: `context_extract_links`, `context_prepare_handoff`, `task_create`, `task_establish`, `task_list`,
  `task_archive`, and `task_audit`.
- **Prompts**: `context-switching-instructions` and `branch-from-context`.
- **Resources**: lists durable files in active task records (including external absolute `contextDir`)
  and serves read-only UTF-8 contents strictly contained inside the configured context directory.

## Development

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
