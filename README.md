# @miorin/file-based-context-continuation

English | [中文](README.zh.md)

Zero-dependency shared library for file-based context continuation across agent sessions.
It provides a pure isomorphic core (`./core`), a Node.js record lifecycle (`./node`) that works with any relative,
nested, or external `contextDir`, and a stdio MCP server (`./mcp`).
The `fbcc` CLI and stdio MCP launcher shell live outside this library
in the workspace's `mio/fbcc/` (distributed globally via `miobin`).

See [DESIGN.md](DESIGN.md) (Chinese) for the naming rationale, architecture invariants, future frontend plans,
and the mapping to retire workspace `tools/task-*.mts` scripts.

## Exports

- `@miorin/file-based-context-continuation` / `./core`: pure `TemplateConfig` (`builtin` / `disabled` / `custom`),
  typed `ContextContinuationError` / `ContextErrorCode` (`httpStatusForContextErrorCode`),
  validation, prompt template expansion naming `context_records`,
  `CONTAINED_LAYOUT` / `composeArchiveRef` (keeping records and archives inside `.kanon/`),
  `MCP_SERVER_INSTRUCTIONS` / `MCP_CONTEXT_RECORDS_DESCRIPTION` (two-tier MCP startup rule
  and self-contained tool description), `DEFAULT_ACTIVE_WARNING_THRESHOLD` / `exceedsActiveThreshold`,
  8-locale default openings,
  Markdown link extraction (`extractContextTargets` with `scope: 'trailing' | 'all'`), `composeHandoffPayload`,
pure record lifecycle rules, and pure search query parsing/scoring/preview helpers (`./core/search.ts`).
- `./node`: `createContextContinuationService`, one service that runs a whole call:
  it locates the workspace, merges settings, asks for write permission (`authorizeWrite`) and acts.
  Its methods are `getPrompt` (returning `enabled`), `executeRecords`, `extractLinks`, `prepareHandoff`,
  `previewRecord`, `describeWorkspace`, `enableWorkspace`, `disableWorkspace` and `configureWorkspace`.
  Around it are `initWorkspaceContext`, `uninitWorkspaceContext`, the shared parsers (`parseContextRecordsArgs`,
  `parseHandoffArgs`), the parameter and result schemas (`CONTEXT_RECORDS_PARAMETERS_SCHEMA`,
  `CONTEXT_RECORDS_RESULT_SCHEMAS`), the text output `formatContextResult` (prepending `activeWarning`
  when active records exceed the threshold on `surface: 'tool'`), the concise `CONTEXT_RECORDS_TOOL_DESCRIPTION`
  (for hosts like DSH that already inject a workspace system-prompt section),
  and two helpers for permission checks, `writeActionOf` and `isPathWithinRoots`.
  Lookup, settings and path functions are [private on purpose](DESIGN.md#一个服务三个入口).
  `list` returns newest-first records in a sliding window (default `limit: 20`, `1..100`,
  `offset: 0`, unbounded for `surface: 'ui'` and CLI `--no-limit`) slicing candidates before summarizing;
  `search` performs zero-dependency metadata + UTF-8 full-text search (default `scope: 'all'`,
  active-first then relevance then newest-first, up to 3 `file:line` excerpts per record).
  Summaries use async breadth-first bounded durable `files` excerpts (depth <= 2,
  max 32 files, max 64 subdirs, skipping nested `.git`/`.jj` repositories, bare `*.git` dirs,
  and build/cache dirs) together with `includeDeadbeef`, top-level `counts`, exact `omittedFiles`,
  and non-empty skipped `omittedDirs` (capped at 16 with `omittedDirsTruncated: true`).
  Placeholder audits also stop after 5 extra entries with `extraFilesTruncated: true`.
  Text outputs disclose window ranges, omitted files, subdirs, `deadbeef/` discards, and unsearched/formal archives;
  empty `handoff` results return `exitCode: 1` (and MCP `continue-from-context` returns an error).
  `extractLinks` and `prepareHandoff` verify links on disk by default (bare directories upgraded to trailing `/`,
  escaping symlinks filtered).
- `./mcp`: async `createMcpServer`, `attachMcpStreams` (serialized fault-tolerant FIFO dispatch),
  and `runMcpStdioServer` (supports both newline-delimited JSON and `Content-Length` framing).
  `initialize` returns `instructions: MCP_SERVER_INSTRUCTIONS`,
  and `context_records` exposes the self-contained `MCP_CONTEXT_RECORDS_DESCRIPTION` for lazy-loading hosts.
  Each call checks `<dir>/.kanon/fbcc.json` directly on the server's directory
  (or the optional `workspace` argument holding the session start directory),
  with no upward lookup and no repository concept, and its result names the workspace used.
  Unequipped directories return `not-found` without creating folders.
  `lockRoot: true` uses exactly `rootDir` and rejects `workspace`.

This package ships no `bin` or `./cli` export; install `fbcc` from the enclosing workspace
via `miobin` (`mio/fbcc/cli.mts`).

Pass the complete Markdown as `body` to `create` in `executeRecords` or MCP.
Omit it to use a template. Use `placeholder: false` to start work directly or `true` to keep a draft.
Edit the body freely. FBCC maintains `.fbcc.json` separately.
See [record stages](DESIGN.md#正文和记录阶段) for required metadata and discard protection.

## CLI Quick Start

```sh
fbcc init
fbcc init --contained
fbcc prompt --dir tasks --prompt "Keep records under {{dir}}/"
fbcc create auth-flow --title "Auth flow review" --no-placeholder --body "Reproduce the login redirect failure."
fbcc list --dir tasks
fbcc list --archived --limit 10 --offset 20 --dir tasks
fbcc list --all --no-limit --dir tasks
fbcc search "schema carriers" --dir tasks
fbcc extract reply.md --dir tasks --json
fbcc extract reply.md --dir tasks --all --no-verify --json
fbcc handoff --task auth-flow --dir tasks --locale en
fbcc handoff --path tasks/2026-12-24-auth-flow --dir tasks --locale en --json
fbcc audit --dir tasks
fbcc archive 2026-12-24-auth-flow --dir tasks --drop-scratch
fbcc restore 2026-12-24-auth-flow --dir tasks
fbcc mcp --dir tasks --locale en
```

`fbcc init` creates `.kanon/fbcc.json`, which tells every host to keep records in this workspace.
Records stay in `tasks/` and `archive/tasks/` by default.
`--contained` keeps them in `.kanon/tasks/` and `.kanon/archive/tasks/` instead,
and `--dir` / `--archive-dir` choose other relative paths.
Rerunning it changes only the settings you pass.
It refuses to change folders while the old ones still hold records.

Common flags: `--dir <dir>`, `--archive-dir <dir>`, `--cwd <dir>`, `--placeholder-by-default`,
`--prompt <template>`, `--opening <template>`, `--json`, `--dry-run`.
Extraction/handoff flags: `--all`, `--no-verify` (syntax-only `extract`),
`--task <task>`, `--path <path>...`, `--stdin`.
Creation flags: `--body <markdown>` or `--stdin`, `--require-template`, `--template <path>`,
`--placeholder`, `--no-placeholder`, `--date YYYY-MM-DD`, `--title <text>`.
List/search flags: `--active`, `--archived`, `--all`, `--include-deadbeef` (`deadbeef/` is excluded
unless requested with `--archived` or `--all`), `--limit <n>` (1..100, default 20), `--offset <n>`, `--no-limit`.
Archive/restore flags: `--drop-scratch`, `--establish` (one-step promotion on `archive`
or `restore`), `--force-placeholder`.
Env: `FBCC_PLACEHOLDER_BY_DEFAULT=1` enables placeholder-by-default mode (off by default
so regular users create active records directly).
Workspace config: `<rootDir>/.kanon/fbcc.json` accepts relative `contextDir`,
`archiveRootDir` (must not overlap `contextDir`), `placeholderByDefault`,
`requireTemplate`, and `opening` (never `prompt` or absolute paths),
with precedence **explicit call/CLI flags > workspace file > global config > defaults**.
Global `ContextContinuationConfig` / `DEFAULT_CONFIG` holds `placeholderByDefault`, `prompt`, and `opening` only.
Custom prompt templates support `{{dir}}` and `{{lifecycle}}`; when `placeholderByDefault` is enabled
and a non-empty custom template omits `{{lifecycle}}`, the placeholder rules are appended automatically.

## MCP Server Configuration

```json
{
  "mcpServers": {
    "fbcc": {
      "command": "fbcc",
      "args": ["mcp"]
    }
  }
}
```

Or invoke `runMcpStdioServer` programmatically from `@miorin/file-based-context-continuation/mcp`.

Capabilities:

- **Tools**: `context_records` (`list`, `search`, `create`, `establish`, `archive`, `restore`, `audit`).
- **Prompts**: `context-continuation-instructions` (optional `contextDir`,
  `promptTemplate`) and `continue-from-context` (path-only `@path` / `@folder/` mentions from `task`, `markdown`,
  or newline-separated `paths`).

## Development

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
