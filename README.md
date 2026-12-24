# @miorin/file-based-context-continuation

English | [中文](README.zh.md)

Zero-dependency shared package for file-based context continuation across agent sessions.
It combines a pure isomorphic core (`./core`), a Node.js record lifecycle (`./node`) that works with any relative,
nested, or external `contextDir`, the `fbcc` CLI, and a stdio MCP server (`./mcp`).

See [DESIGN.md](DESIGN.md) (Chinese) for the naming rationale, architecture invariants, future frontend plans,
and the mapping to retire workspace `tools/task-*.mts` scripts.

## Exports

- `@miorin/file-based-context-continuation` / `./core`: pure validation, prompt template expansion,
  8-locale default openings, Markdown link extraction, `matchContextFilePaths`, `composeHandoffPayload`,
  and pure record lifecycle rules (date/slug validation, template rendering, status promotion,
  and `.deadbeef` placeholder heuristics).
- `./node`: `resolveContextPaths`, `isPathWithinRoots`, `mimeTypeForPath`, `createTaskRecord`,
  `establishTaskRecord`, `listTaskRecords`, `archiveTaskRecord`, `auditTaskRecords`, `findTaskReferences`,
  `assessPlaceholderTask`, `resolveHandoffTarget`, and `readContextFile`.
- `./mcp`: `createMcpServer`, `attachMcpStreams`, and `runMcpStdioServer` (supports both newline-delimited JSON
  and `Content-Length` framing).
- `./cli` / `fbcc`: command-line and stdio MCP entrypoint.

## CLI Quick Start

```sh
fbcc prompt --dir tasks
fbcc new auth-flow --title "Auth flow review" --dir tasks --placeholder
fbcc establish auth-flow --dir tasks
fbcc list --dir tasks
fbcc extract reply.md --dir tasks --json
fbcc handoff auth-flow --dir tasks --locale en
fbcc audit --dir tasks
fbcc archive 2026-12-24-auth-flow --dir tasks --drop-scratch
fbcc mcp --dir tasks --locale en
```

Common flags: `--dir <dir>`, `--archive-dir <dir>`, `--cwd <dir>`, `--placeholder-by-default`, `--json`, `--dry-run`.
Creation flags: `--require-template`, `--template <path>`, `--placeholder`,
`--no-placeholder`, `--date YYYY-MM-DD`, `--title <text>`.
Archive flags: `--drop-scratch`, `--force-placeholder` / `--longer-than-usual-deadbeef`, `--audit`.
Env: `FBCC_PLACEHOLDER_BY_DEFAULT=1` enables placeholder-by-default mode (off by default
so regular users create active records directly).
Custom prompt templates support `{{dir}}` and `{{lifecycle}}`; when `placeholderByDefault` is enabled
and a non-empty custom template mentions neither `{{lifecycle}}` nor `.deadbeef`,
the placeholder rules are appended automatically.

## MCP Server Configuration

```json
{
  "mcpServers": {
    "context-continuation": {
      "command": "node",
      "args": ["/path/to/packages/file-based-context-continuation/dist/cli.js", "mcp", "--dir", "tasks", "--locale", "en"]
    }
  }
}
```

Capabilities:

- **Tools**: `context_extract_links`, `context_prepare_handoff`, `task_create`, `task_establish`, `task_list`,
  `task_archive`, and `task_audit`.
- **Prompts**: `context-continuation-instructions` and `continue-from-context`.
- **Resources**: lists durable files in active task records (including external absolute `contextDir`)
  and serves read-only UTF-8 contents strictly contained inside the configured context directory.

## Development

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
