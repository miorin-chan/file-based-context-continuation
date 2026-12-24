# 文件化上下文切换共享包（`@miorin/file-based-context-switching`）

## 问题与目标

文件化上下文切换同时涉及两类职责：

1. **宿主无关的语义与协议规则**：默认上下文目录校验、系统提示词模板展开、八语默认开场白、
   Markdown 文件链接机械提取、目录段边界校验，以及新会话交接文本组装。
2. **工作区文件系统生命周期**：创建带日期的记录目录（如 `tasks/YYYY-MM-DD-<slug>/README.md`）、
   列出活跃记录、清理 `scratch/`、检查外部引用并原子归档至 `archive/<contextDir>/<year|deadbeef>/<name>`，
   以及安全读取目录内的文件内容。

本包把这两类职责收敛进零运行时依赖的共享仓库，向 **DSH 插件**、
**CLI (`fbcs`)** 与 **stdio MCP Server (`fbcs mcp`)** 三个前端提供同一份实现，避免各自复制解析逻辑或目录规则。

## 分层与导出契约

| 子路径 | 运行环境 | 职责与约束 |
| --- | --- | --- |
| `.` / `./core` | 任意 JS 运行时 | 严格零 Node、DOM 与 React 依赖（由 `tsconfig.core.json` 校验）。提供目录校验、提示词展开、8 语默认开场白、Markdown 链接提取与 `composeHandoffPayload`。 |
| `./node` | Node.js `>=22.18.0` | 提供 `createTaskRecord`、`listTaskRecords`、`archiveTaskRecord`、`auditTaskRecords`、`findTaskReferences`、`assessPlaceholderTask`、`resolveHandoffTarget`、`readContextFile`。 |
| `./mcp` | Node.js `>=22.18.0` | 零依赖 stdio JSON-RPC 2.0 MCP Server（同时兼容换行 JSON 与 `Content-Length` 帧），暴露 Tools（6 个）、Prompts（2 个）与受目录边界保护的 Resources。 |
| `./cli` / `bin.fbcs` | Node.js `>=22.18.0` | 面向人类、脚本与终端 Agent 的 CLI：`prompt`、`extract`、`handoff`、`new`、`list`、`archive`、`audit`、`mcp`。 |

### 核心不变量

- **严格目录边界**：所有链接匹配、
  `resolveHandoffTarget`（显式文件列表）与 `readContextFile`（MCP `resources/read` 与内嵌文件内容）均拒绝根目录、
  `..` 越界、相似前缀（如 `tasks-old/`、`archive/tasks/`）、外部 URL、尾斜杠目录与指向目录外的符号链接。
- **零侵入模板兼容**：若 `<contextDir>/_template/README.md` 存在，`createTaskRecord` 直接复用该模板渲染标题、
  状态与日期；否则使用内置精简英文模板。
  `.deadbeef` 占位标记默认**不**创建，仅在显式传 `--placeholder` / `placeholder: true` 时启用，
  确保与既有工作区约定无缝兼容。
- **MCP 安全边界**：`resources/read` 使用 `realpathSync` 校验规范路径严格位于 `<contextDir>` 内，
  单文件读取上限 `256 KiB`；`tools/call` 的业务错误以 `isError: true` 返回，不破坏传输层连接。

## 已落地前端

1. **DSH 插件**（`plugins/dsh-file-based-context-switching`）：消费 `./core`，提供根会话 `systemPrompt.section` 注入、
   回复动作栏「按上下文文件分支」按钮与详情页实时设置面板，不执行磁盘写入。
2. **CLI `fbcs`**：覆盖提示词输出、链接提取、交接文本生成、记录创建/列表/归档/审计与启动 MCP Server，
   支持 `--json` 与 `--dry-run`。
3. **stdio MCP Server**：开箱接入支持 MCP 的客户端（Claude Code、Codex、Cursor、Antigravity 等），
   通过 Tools 操作记录生命周期、通过 Prompts 注入指令或带嵌入资源的分支提示、通过 Resources 安全只读浏览活跃记录。

## 后续前端规划（暂未实现）

以下前端工作量或宿主绑定较重，本轮仅保留接口规划，均无需修改 `./core` 或 `./node`：

| 规划前端 | 定位 | 复用路径 | 为什么本轮只做规划 |
| --- | --- | --- | --- |
| 便携 `.agents/skills/` Skill 包 | 面向不挂载 MCP 或 DSH 插件的 Agent，提供极短 `SKILL.md` 指引模型调用 `fbcs` CLI | 调用 `fbcs prompt` / `new` / `archive` / `handoff` | 属于工作区规范层变动，待确认退役 `tools/task-*.mts` 时一并收拢 |
| 编辑器 / 终端斜杠命令包装（如 VS Code、Neovim、Claude Code `/handoff`） | 把当前选中回复或活跃任务一键复制/填入新会话草稿 | 调 `fbcs handoff --stdin --json` 或 MCP `prompts/get` | 依赖各宿主命令面板与剪贴板/窗口管理 API，维护面分散 |
| 轻量 Web / TUI 任务看板 | 浏览活跃记录、查看 `scratch/` 与外部引用、触发归档与交接 | 直接调用 `./node`（`listTaskRecords`、`auditTaskRecords`、`archiveTaskRecord`、`resolveHandoffTarget`） | UI 体积大于核心本身，当前阶段 DSH 会话列表与 `fbcs list`/`audit` 已够用 |

## 与工作区 `tools/task-*.mts` 的退役对应关系

本包 `./node` 与 `fbcs` CLI 已完整覆盖工作区现有任务脚本的能力：

| 原工作区脚本 | 本包替代入口 | 差异说明 |
| --- | --- | --- |
| `tools/task-new.mts` | `fbcs new <slug>` / `createTaskRecord` | 兼容 `tasks/_template/README.md` 与碰撞检测；默认不写入 `.deadbeef`，需占位语义时加 `--placeholder`。 |
| `tools/task-archive.mts` | `fbcs archive <task>` / `fbcs audit` | 支持 `dropScratch`、`forcePlaceholder`、外部引用告警与非破坏性审计。 |
| `tools/task-deadbeef-heuristics.mts` | `assessPlaceholderTask`（内置于 `./node`） | 仅在目录包含 `.deadbeef` 时触发启发式判定；阈值收紧为 6 行 / 240 字符。 |

待确认切换根工作区约定后，可把 `AGENTS.local.md` 与 `tasks/README.md` 改为指向 `fbcs`（或
`node packages/file-based-context-switching/dist/cli.js`），再移除 `tools/task-*.mts`。

## 验收标准

- `tsconfig.core.json` 严格通过，确保 `./core` 不引入 Node、DOM 或 React 符号。
- `npm run check` 覆盖 `core`、`node`、`mcp`、`cli` 全部单测与子进程端到端测试、类型检查及 `dist/` 新鲜度检查。
- MCP 同时通过 `Content-Length` 帧与换行 JSON 帧往返校验，且越界 URI 与目录外符号链接均被拒绝。
- `plugins/dsh-file-based-context-switching` 仅通过 `link:` 依赖消费 `./core`，不重复维护链接解析与提示词模板代码。
