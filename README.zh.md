# @miorin/file-based-context-continuation

[English](README.md) | 中文

零运行时依赖的文件化上下文接续纯共享库，统一提供纯逻辑核心（`./core`）、
适配任意 `contextDir` 的文件系统记录生命周期（`./node`）与 stdio MCP Server（`./mcp`）。
`fbcc` 命令行与 stdio MCP 启动壳独立位于工作区 `mio/fbcc/`（经 `miobin` 全局分发）。

命名理由、架构设计、不变量、其余前端规划及 `tools/task-*.mts` 退役对照见 [DESIGN.md](DESIGN.md)。

## 子路径导出

- `@miorin/file-based-context-continuation` / `./core`：
  零 Node/DOM/React 依赖的类型化 `TemplateConfig`（`builtin` / `disabled` / `custom`）、
  领域错误 `ContextContinuationError` / `ContextErrorCode`（含 `httpStatusForContextErrorCode`）、
  目录校验、点名 `context_records` 的提示词展开、
  两层 MCP 文案常量（`MCP_SERVER_INSTRUCTIONS` / `MCP_CONTEXT_RECORDS_DESCRIPTION`）、
  `DEFAULT_ACTIVE_WARNING_THRESHOLD` / `exceedsActiveThreshold`、8 语默认开场白、
  Markdown 尾簇/全文链接提取（`extractContextTargets`，默认 `scope: 'trailing'`）、`composeHandoffPayload`、
  纯生命周期规则与 `./core/search.ts` 零依赖查询解析、评分及预览裁剪。
- `./node`：统一四动作服务 `ContextContinuationService` / `createContextContinuationService`（`getPrompt`
  / 异步 `executeRecords` / `extractLinks` / `prepareHandoff`）、`LIST_RECORDS_SCOPES`、
  `DEFAULT_RECORDS_LIMIT` / `MAX_RECORDS_LIMIT` / `MAX_SEARCH_MATCHES_PER_RECORD` / `DEFAULT_ACTIVE_WARNING_THRESHOLD`
  / `exceedsActiveThreshold`、`RecordCounts`、`RecordSearchMatch` / `SearchRecordHit`、
  `resolveEffectiveContextConfig`、`readWorkspaceContextConfig` / `writeWorkspaceContextConfig`、
  双模态 `formatContextResult`（在 `surface: 'tool'` 超阈值时前置 `activeWarning`）、
  共享 Schema 与解析器（`CONTEXT_RECORDS_PARAMETERS_SCHEMA` 不含 `requireTemplate`、
  `contextDir` 或 `archiveRootDir`；`parseContextRecordsArgs`（含 `allowWindow`）、
  `parseHandoffArgs`）、精简版 `CONTEXT_RECORDS_TOOL_DESCRIPTION`（供已注入系统提示词的 DSH 复用），
  以及供宿主沙箱检查复用的 `resolveContextPaths` / `isPathWithinRoots`。
  `list` 按最新优先返回滑动窗口（默认 `limit: 20`、`1..100`、`offset: 0`，先切片再读摘要；
  `surface: 'ui'` 与 `--no-limit` 保持全量）；`search` 提供零依赖元数据 + UTF-8 全文检索（默认 `scope: 'all'`，
  活跃优先 → 相关度降序 → 最新优先，每条记录最多 3 条 `file:line` 摘录）。
  摘要异步返回按广度优先（BFS）限制的有界持久文件列表（深度 ≤ 2、最多 32 个文件、最多 64 个子目录，
  跳过含 `.git`/`.jj` 的嵌套仓库、`*.git` 裸仓与构建/缓存目录），以及 `includeDeadbeef`、顶层 `counts`、
  精确 `omittedFiles` 与非空跳过目录 `omittedDirs`（上限 16 项，超出时置 `omittedDirsTruncated: true`）。
  草稿附件检查在超过 5 项后停止并置 `extraFilesTruncated: true`。
  文本输出披露窗口范围、被省略的文件、子目录、`deadbeef/` 废稿与未搜/正式归档计数；
  零命中的 `handoff` 返回 `exitCode: 1`（MCP `continue-from-context` 同步报错）。
  `extractLinks` 与 `prepareHandoff` 默认启用磁盘核验（漏写尾斜杠的目录自动补 `/`、逃逸软链自动过滤）。
- `./mcp`：异步 `createMcpServer`、`attachMcpStreams`（按 FIFO 串行分发并隔离单帧异常）、
  `runMcpStdioServer`（支持换行 JSON 与 `Content-Length` 帧）。
  `initialize` 返回 `instructions: MCP_SERVER_INSTRUCTIONS`，
  `context_records` 暴露自包含的 `MCP_CONTEXT_RECORDS_DESCRIPTION` 供懒加载宿主按需展开。
  每次调用使用服务端目录或可选参数 `workspace` 所指路径处或其最近上级的 `.fbcc/`，并在结果中报告所用工作区；
  `lockRoot: true` 时只用 `rootDir`，隐藏并拒绝 `workspace`。

本包不包含 `bin` 或 `./cli` 导出；命令行入口 `fbcc` 由工作区 `mio/fbcc/cli.mts` 提供。

`executeRecords` 和 MCP 的 `create` 都接受 `body`，直接写入完整 Markdown，省略时才使用模板。
`placeholder: false` 直接立项，`true` 保留草稿。FBCC 独立维护 `.fbcc.json`，编辑正文即可。
必需的元数据和误弃保护见[产品设计](DESIGN.md#正文和记录阶段)。

## CLI 速览

```sh
fbcc init
fbcc init --contained
fbcc prompt --dir tasks --prompt "请把记录写在 {{dir}}/"
fbcc create auth-flow --title "登录流程排查" --no-placeholder --body "复现登录跳转失败。"
fbcc list --dir tasks
fbcc list --archived --limit 10 --offset 20 --dir tasks
fbcc list --all --no-limit --dir tasks
fbcc search "schema carriers" --dir tasks
fbcc extract reply.md --dir tasks --json
fbcc extract reply.md --dir tasks --all --no-verify --json
fbcc handoff --task auth-flow --dir tasks --locale zh
fbcc handoff --path tasks/2026-12-24-auth-flow --dir tasks --locale zh --json
fbcc audit --dir tasks
fbcc archive 2026-12-24-auth-flow --dir tasks --drop-scratch
fbcc restore 2026-12-24-auth-flow --dir tasks
fbcc mcp --dir tasks --locale zh
```

`fbcc init` 建立 `.fbcc/config.json`，各宿主据此判断该工作区已启用 FBCC。
记录默认留在 `tasks/` 与 `archive/tasks/`；`--contained` 改放 `.fbcc/tasks/` 与 `.fbcc/archive/tasks/`，
`--dir` 与 `--archive-dir` 可指定其他相对路径。
重复运行只改动传入的设置；旧目录仍有记录时拒绝改目录。

常用参数：`--dir <dir>`、`--archive-dir <dir>`、`--cwd <dir>`、`--placeholder-by-default`、
`--prompt <template>`、`--opening <template>`、`--json`、`--dry-run`。
提取与交接参数：`--all`、`--no-verify`（纯语法 `extract`）、`--task <task>`、`--path <path>...`、`--stdin`。
创建参数：`--body <Markdown>` 或 `--stdin`、`--require-template`、`--template <path>`、
`--placeholder`、`--no-placeholder`、`--date YYYY-MM-DD`、`--title <text>`。
列表与搜索参数：`--active`、`--archived`、`--all`、`--include-deadbeef`（缺省排除 `deadbeef/`，
需配合 `--archived` 或 `--all` 显式开启）、`--limit <n>`（`1..100`，默认 `20`）、`--offset <n>`、`--no-limit`。
归档与恢复参数：`--drop-scratch`、`--establish`（在 `archive` 或 `restore` 时一步立项）、`--force-placeholder`。
环境变量：`FBCC_PLACEHOLDER_BY_DEFAULT=1` 开启默认占位模式（通用默认关闭，直接创建正式记录）。
工作区配置文件：`<rootDir>/.fbcc/config.json` 支持相对 `contextDir`、`archiveRootDir`（不得与 `contextDir` 重叠）、
`placeholderByDefault`、`requireTemplate` 与 `opening`（禁止 `prompt` 与绝对路径），
优先级为 **显式参数 / CLI 标志 > 工作区文件 > 全局配置 > 默认值**。
全局 `ContextContinuationConfig` / `DEFAULT_CONFIG` 仅包含 `placeholderByDefault`、`prompt` 与 `opening`。
自定义提示词模板支持 `{{dir}}` 与 `{{lifecycle}}`；
开启 `placeholderByDefault` 且非空自定义模板未出现 `{{lifecycle}}` 时会自动追加占位状态机规则。

## MCP 配置示例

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

也可以直接从 `@miorin/file-based-context-continuation/mcp` 调用 `runMcpStdioServer` 嵌入宿主进程。

提供以下能力：

- **Tools**：`context_records`（`list` / `search` / `create` / `establish` / `archive` / `restore` / `audit`）。
- **Prompts**：`context-continuation-instructions`（可选 `contextDir`、`promptTemplate`）、
  `continue-from-context`（支持 `task`、`markdown` 或换行分隔的 `paths`，仅返回 `@path` / `@folder/` 路径与开头提示）。

## 开发与检查

```sh
pnpm install --frozen-lockfile
npm run check
npm pack --dry-run --json
```
