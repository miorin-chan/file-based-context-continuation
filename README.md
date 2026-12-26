# @miorin/file-based-context-continuation

English | [中文](README.zh.md)

Zero-dependency shared package for file-based context continuation across agent sessions.
It combines a pure isomorphic core (`./core`), a Node.js record lifecycle (`./node`) that works with any relative,
nested, or external `contextDir`, the `fbcc` CLI, and a stdio MCP server (`./mcp`).

See [DESIGN.md](DESIGN.md) (Chinese) for the naming rationale, architecture invariants, future frontend plans,
and the mapping to retire workspace `tools/task-*.mts` scripts.

## Exports

- `@miorin/file-based-context-continuation` / `./core`: pure `TemplateConfig` (`builtin` / `disabled` / `custom`),
  typed `ContextContinuationError` / `ContextErrorCode` (`httpStatusForContextErrorCode`), validation,
  prompt template expansion naming `context_records` / `fbcc`, 8-locale default active and archived read-only openings,
  Markdown link extraction (`extractContextTargets` with `scope: 'trailing' | 'all'`), `composeHandoffPayload`,
and pure record lifecycle rules.
- `./node`: unified `ContextContinuationService` / `createContextContinuationService` (`getPrompt`,
  async `executeRecords`, `extractLinks`, `prepareHandoff`), `LIST_RECORDS_SCOPES`, `resolveEffectiveContextConfig`,
  `readWorkspaceContextConfig` / `writeWorkspaceContextConfig`, dual-modal `formatContextResult`,
  shared parameter schema and parsers (`CONTEXT_RECORDS_PARAMETERS_SCHEMA`, `parseContextRecordsArgs`,
  `parseHandoffArgs`), and sandbox path helpers (`resolveContextPaths`, `isPathWithinRoots`).
  `extractLinks` and `prepareHandoff` verify links on disk by default (bare directories upgraded
  to trailing `/`, escaping symlinks filtered).
  Archived task handoffs set `archived: true` and select the localized read-only opening in built-in mode;
  `list` accepts an optional positive integer `limit` to cap archived entries before scanning files.
- `./mcp`: async `createMcpServer`, `attachMcpStreams` (serialized FIFO dispatch),
  and `runMcpStdioServer` (supports both newline-delimited JSON and `Content-Length` framing).
- `./cli` / `fbcc`: command-line and stdio MCP entrypoint.

## CLI Quick Start

```sh
fbcc prompt --dir tasks --prompt "Keep records under {{dir}}/"
fbcc create auth-flow --title "Auth flow review" --dir tasks --placeholder
fbcc establish auth-flow --dir tasks
fbcc list --dir tasks
fbcc list --all --dir tasks
fbcc extract reply.md --dir tasks --json
fbcc extract reply.md --dir tasks --all --no-verify --json
fbcc handoff --task auth-flow --dir tasks --locale en
fbcc handoff --path tasks/2026-12-24-auth-flow --dir tasks --locale en --json
fbcc audit --dir tasks
fbcc archive 2026-12-24-auth-flow --dir tasks --drop-scratch
fbcc mcp --dir tasks --locale en
```

Common flags: `--dir <dir>`, `--archive-dir <dir>`, `--cwd <dir>`, `--placeholder-by-default`,
`--prompt <template>`, `--opening <template>`, `--json`, `--dry-run`.
Extraction/handoff flags: `--all`, `--no-verify` (syntax-only `extract`),
`--task <task>`, `--path <path>...`, `--stdin`.
Creation flags: `--require-template`, `--template <path>`, `--placeholder`,
`--no-placeholder`, `--date YYYY-MM-DD`, `--title <text>`.
List flags: `--archived`, `--all` (formal year buckets only; `deadbeef/` is excluded).
Archive flags: `--drop-scratch`, `--force-placeholder`.
Env: `FBCC_PLACEHOLDER_BY_DEFAULT=1` enables placeholder-by-default mode (off by default
so regular users create active records directly).
Workspace config: `<rootDir>/.dsh/context-continuation.json` accepts relative `contextDir`,
`placeholderByDefault`, `requireTemplate`, and `opening` (never `prompt` or absolute paths),
with precedence **explicit call/CLI flags > workspace file > global config > defaults**.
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

- **Tools**: `context_records` (`list`, `create`, `establish`, `archive`, `audit`).
- **Prompts**: `context-continuation-instructions` (optional `contextDir`,
  `promptTemplate`) and `continue-from-context` (path-only `@path` / `@folder/` mentions from `task`, `markdown`,
  or newline-separated `paths`).

## Development

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
