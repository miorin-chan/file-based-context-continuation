# Changelog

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
