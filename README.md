# @miorin/file-based-context-continuation

English | [中文](README.zh.md)

Zero-dependency shared package for file-based context continuation across agent sessions.
It combines a pure isomorphic core (`./core`), a Node.js record lifecycle (`./node`) that works with any relative,
nested, or external `contextDir`, the `fbcc` CLI, and a stdio MCP server (`./mcp`).

See [DESIGN.md](DESIGN.md) (Chinese) for the naming rationale, architecture invariants, future frontend plans,
and the mapping to retire workspace `tools/task-*.mts` scripts.

## Exports

- `@miorin/file-based-context-continuation` / `./core`: pure `TemplateConfig` (`builtin` / `disabled` / `custom`),
  validation, prompt template expansion naming `context_records` / `fbcc`, 8-locale default openings,
  Markdown link extraction (`extractContextTargets` with `scope: 'trailing' | 'all'`), `composeHandoffPayload`,
and pure record lifecycle rules.
- `./node`: `resolveContextPaths`, `isPathWithinRoots`, `createTaskRecord`,
  `establishTaskRecord`, `listTaskRecords`, `archiveTaskRecord`,
  `auditTaskRecords` (single-pass `.gitignore`-aware scan), `findTaskReferences`, path-only `resolveHandoffTarget`,
  and shared `CONTEXT_RECORDS_PARAMETERS_SCHEMA` / `parseContextRecordsArgs` / `executeContextRecords`.
- `./mcp`: `createMcpServer`, `attachMcpStreams`, and `runMcpStdioServer` (supports both newline-delimited JSON
  and `Content-Length` framing).
- `./cli` / `fbcc`: command-line and stdio MCP entrypoint.

## CLI Quick Start

```sh
fbcc prompt --dir tasks
fbcc create auth-flow --title "Auth flow review" --dir tasks --placeholder
fbcc establish auth-flow --dir tasks
fbcc list --dir tasks
fbcc extract reply.md --dir tasks --json
fbcc extract reply.md --dir tasks --all --json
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

- **Tools**: `context_records` (`list`, `create`, `establish`, `archive`, `audit`), `context_extract_links`,
  and `context_prepare_handoff`.
- **Prompts**: `context-continuation-instructions`
  and `continue-from-context` (path-only `@path` / `@folder/` mentions).

## Development

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
