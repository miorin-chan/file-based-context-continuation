# Changelog

## Unreleased

- Read workspace settings from `.fbcc/config.json`.
  Move an existing `.dsh/context-continuation.json` there; the old path is no longer read.
- Add `initWorkspaceContext` to create or update that file, and `CONTAINED_LAYOUT`
  to keep records and archives inside `.fbcc/`.
  Records in `.fbcc/tasks` archive to `.fbcc/archive/tasks`.
- Clearing all workspace settings leaves `{}` instead of deleting the file.
- State in the MCP server instructions when `context_records` must be used, based on the `.fbcc/` folder.
- Use the nearest folder at or above the session directory that has `.fbcc/config.json`,
  instead of always using the session directory.
- Accept `workspace`, any path in a project, on every `context_records` action and both MCP prompts.
  A path outside every workspace is an error.
  It replaces the MCP argument `rootDir` and the service override of the same name.
- Report a `.fbcc/` folder without `config.json` as an error that names the restore command,
  instead of showing an empty list.
- Report a `config.json` with broken JSON, an invalid value or an unknown key as an error.
  Previously the affected settings were ignored without notice.
- Run every call through the one service, and stop exporting the workspace lookup, settings, path and
  search functions from `./node`. Use `describeWorkspace`, `configureWorkspace` and `previewRecord` instead.
- Ask for write permission through `authorizeWrite`, which names the action and the folders about to change.
- Add `CONTEXT_RECORDS_RESULT_SCHEMAS`, checked against the result types.
- Add `confineToWorkspace` for hosts that act without asking, and drop `ignoreWorkspaceConfig`:
  omit `rootDir` to render the prompt from global settings.
- Report the absolute `workspace` in every `context_records` result and on its own line in the text.
- Stop upward workspace lookup at `.git`/`.jj` boundaries unless the enclosing `.fbcc/config.json`
  opts the child repository in via `childRepos` (`true` or relative path array), never leap over a
  non-covering `.fbcc/` to a higher ancestor, and cap upward lookup below `$HOME`.
- Skip nested `.fbcc/` workspaces and uncovered `.git`/`.jj` child repositories during reference scans.
- Add `uninitWorkspaceContext`, `enableWorkspace`, and `disableWorkspace`, add `enabled`, `inherited`,
  and `localRootDir` to `WorkspaceDescription`, add `enabled` to `PromptExecutionResult`, and scope
  `configureWorkspace` to the local directory instead of silently editing an inherited parent.
- Add `openingDir` to `composeHandoffPayload` and `resolveHandoff` so `{{dir}}` expands to the
  session-usable absolute path in subfolder handoffs while keeping `HandoffPayload.contextDir` unchanged.
- Add the `workspace` delegation rule to `SHARED_CONTINUATION_RULES` and update
  `MCP_SERVER_INSTRUCTIONS` for opted-in parents and child projects with `.fbcc/`.

## 0.1.2 — 2026-12-30

- Create records from verbatim Markdown and track draft status in separate metadata.

## 0.1.1 — 2026-12-29

- Added windowed record listing and full-text search.
- Bounded record file summaries, added async scoped list counts, and disclosed omitted files, subdirectories,
  and `.deadbeef` counts in agent outputs.
- Synced common `.gitignore` rules.

## 0.1.0

- Initial extraction of the pure core (`./core`), Node filesystem record lifecycle (`./node`),
  and zero-dependency stdio MCP server (`./mcp`).
- Renamed package and CLI from `file-based-context-switching` (`fbcs`) to `file-based-context-continuation` (`fbcc`).
