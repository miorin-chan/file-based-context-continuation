# Agent Guidelines

Package-specific rules for `@miorin/file-based-context-continuation`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, and `packages/AGENTS.md`.

- [DESIGN.md](DESIGN.md) owns architecture boundaries, `/core`, `/node`, and `/mcp` library contracts,
  workspace `tools/task-*.mts` retirement mapping, and future frontend plans in Chinese.
- This package is a pure library (no `bin` or `./cli` export); the `fbcc` CLI and stdio MCP launcher live
  in the workspace's `mio/fbcc/`.
- [README.md](README.md) and [README.zh.md](README.zh.md) cover installation and usage in English and Chinese.
- Keep zero runtime `dependencies` and zero `@deepseek-ai/*` references across `package.json`, `src/`,
  `test/`, and `dist/`.
- Keep `./core` (`src/core/` and `src/index.ts`) strictly free of Node built-ins, DOM types,
  and React imports (enforced by `tsconfig.core.json` with `lib: ["ES2022"]`, `types: []`).
- Run `npm run check` and `npm pack --dry-run` before reporting complete.
