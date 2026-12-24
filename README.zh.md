# @miorin/file-based-context-continuation

[English](README.md) | 中文

零运行时依赖的文件化上下文接续共享包，统一提供纯逻辑核心（`./core`）、
适配任意 `contextDir` 的文件系统记录生命周期（`./node`）、`fbcc` CLI 与 stdio MCP Server（`./mcp`）。

命名理由、架构设计、不变量、其余前端规划及 `tools/task-*.mts` 退役对照见 [DESIGN.md](DESIGN.md)。

## 子路径导出

- `@miorin/file-based-context-continuation` / `./core`：零 Node/DOM/React 依赖的目录校验、提示词模板展开、
  8 语默认开场白、Markdown 链接提取、`matchContextFilePaths`、`composeHandoffPayload`，
  以及纯生命周期规则（命名与日期校验、模板渲染、状态晋升与 `.deadbeef` 占位启发式）。
- `./node`：`resolveContextPaths`、`isPathWithinRoots`、`mimeTypeForPath`、`createTaskRecord`、
  `establishTaskRecord`、`listTaskRecords`、`archiveTaskRecord`、`auditTaskRecords`、`findTaskReferences`、
  `assessPlaceholderTask`、`resolveHandoffTarget`、`readContextFile`。
- `./mcp`：`createMcpServer`、`attachMcpStreams`、`runMcpStdioServer`（支持换行 JSON 与 `Content-Length` 帧）。
- `./cli` / `fbcc`：命令行与 MCP 启动入口。

## CLI 速览

```sh
fbcc prompt --dir tasks
fbcc new auth-flow --title "登录流程排查" --dir tasks --placeholder
fbcc establish auth-flow --dir tasks
fbcc list --dir tasks
fbcc extract reply.md --dir tasks --json
fbcc handoff auth-flow --dir tasks --locale zh
fbcc audit --dir tasks
fbcc archive 2026-12-24-auth-flow --dir tasks --drop-scratch
fbcc mcp --dir tasks --locale zh
```

常用参数：`--dir <dir>`、`--archive-dir <dir>`、`--cwd <dir>`、`--placeholder-by-default`、`--json`、`--dry-run`。
创建参数：`--require-template`、`--template <path>`、`--placeholder`、
`--no-placeholder`、`--date YYYY-MM-DD`、`--title <text>`。
归档参数：`--drop-scratch`、`--force-placeholder` / `--longer-than-usual-deadbeef`、`--audit`。
环境变量：`FBCC_PLACEHOLDER_BY_DEFAULT=1` 开启默认占位模式（通用默认关闭，直接创建正式记录）。
自定义提示词模板支持 `{{dir}}` 与 `{{lifecycle}}`；
开启 `placeholderByDefault` 且非空自定义模板未出现 `{{lifecycle}}` 或 `.deadbeef` 时会自动追加占位状态机规则。

## MCP 配置示例

```json
{
  "mcpServers": {
    "context-continuation": {
      "command": "node",
      "args": ["/path/to/packages/file-based-context-continuation/dist/cli.js", "mcp", "--dir", "tasks", "--locale", "zh"]
    }
  }
}
```

提供以下能力：

- **Tools**：`context_extract_links`、`context_prepare_handoff`、`task_create`、`task_establish`、`task_list`、
  `task_archive`、`task_audit`。
- **Prompts**：`context-continuation-instructions`、`continue-from-context`。
- **Resources**：列出活跃记录的耐久文件 URI（含外部绝对 `contextDir`），并在目录边界与符号链接校验下安全只读返回内容。

## 开发与检查

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
