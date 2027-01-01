# Changelog

## Unreleased

- Read workspace settings from `.fbcc/config.json` strictly in the session start directory:
  remove upward directory lookup, `.git`/`.jj` boundary checks, `$HOME` capping, `childRepos`, `contextPathFrom`,
  `openingDir`, and `inherited` / `localRootDir` / `contextPath` fields.
- Require `.fbcc/config.json` directly in the target directory for `executeRecords` (returning an empty list only
  on `surface: 'ui'` `list`), `previewRecord`, `prepareHandoff`, and MCP `context-continuation-instructions`;
  `extractLinks` continues to work without prior `init`.
- Remove `workspace` from `CONTEXT_RECORDS_PARAMETERS_SCHEMA` (keeping it only on unlocked MCP
  to receive the session start directory) and from `SHARED_CONTINUATION_RULES`.
- Add `initWorkspaceContext` / `uninitWorkspaceContext`, `enableWorkspace` / `disableWorkspace`,
  `CONTAINED_LAYOUT`, `describeWorkspace`, `configureWorkspace`, `previewRecord`, `authorizeWrite`,
  `confineToWorkspace`, and `CONTEXT_RECORDS_RESULT_SCHEMAS`.
- Report a `.fbcc/` folder without `config.json` or an invalid `config.json` as an error instead of falling back
  or ignoring invalid settings.
- Skip nested `.fbcc/` workspaces during reference scans and reset inherited `anyDepth` `.gitignore` rules
  across nested VCS roots.
- Report the absolute `workspace` in every `context_records` result and on its own line in the text.
- Stop exporting workspace lookup, settings, path, and search helpers from `./node`.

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
