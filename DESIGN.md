# 文件化上下文接续共享包（`@miorin/file-based-context-continuation`）

## 命名定案：为何采用 Context Continuation

选用 **context continuation** 而非 *context switching*：

1. **计算机科学语义贴合**：*continuation* 指把「剩余工作与计算」显式具象化为可携带的值；
   在这里，工作状态被落盘为目录中的文档，新会话脱离旧对话栈与过程噪音直接接续推进。
2. **覆盖完整生命周期并避免歧义**：*context switching* 容易让人联想到多任务切换成本或工
   作区/预设切换器（如 `dsh-workspace-switcher`、`dsh-agent-preset-switch`），
   而 *context continuation* 准确概括 `create → establish → continue/handoff → archive/audit` 整套流程。
3. **与相邻插件分工清晰**：与 `dsh-session-distill` 形成对照——后者面向事后转录提炼，本系列面向进行中的文件化接续。

## 问题与目标

文件化上下文接续同时涉及两类职责：

1. **宿主无关的语义与协议规则**：默认上下文目录校验、系统提示词模板展开、八语默认开场白、
   Markdown 文件链接机械提取、新会话交接文本组装，以及纯记录生命周期规则（日期与 slug 校验、中英文/占位符模板渲染、
   占位状态晋升与 `.deadbeef` 启发式）。
2. **工作区文件系统生命周期**：在任意 `contextDir`（工作区相对、嵌套、符号链接或外部绝对路径）下创建带日期的记录目录、
   将占位目录晋升为正式记录、列出活跃记录、清理 `scratch/`、递归扫描外部 Markdown 引用并原子归档至推导或指定的归档目录，
   以及生成只传路径（不内联正文）的新会话交接目标。

本包把这两类职责收敛进零运行时依赖的纯共享库（导出 `./core`、
`./node`、`./mcp`，不含 `bin` 或 CLI 入口），向 **DSH 插件**、
工作区 `mio/fbcc/` 提供的 **CLI (`fbcc`)** 以及 **stdio MCP Server (`fbcc mcp`)** 三个前端提供同一份实现，
避免各自复制解析逻辑或目录规则。

## 分层与导出契约

| 子路径 | 运行环境 | 职责与约束 |
| --- | --- | --- |
| `.` / `./core` | 任意 JS 运行时 | 严格零 Node、DOM 与 React 依赖（由 `tsconfig.core.json` 校验）。提供类型化 `TemplateConfig`（`builtin` / `disabled` / `custom`）、领域错误 `ContextContinuationError` / `ContextErrorCode` 与 `httpStatusForContextErrorCode`、目录校验、点名 `context_records`（`list` / `search`）/ `fbcc` 的提示词展开、8 语默认开场白、Markdown 尾簇/全文链接提取（`extractContextTargets` 支持 `scope: 'trailing' | 'all'`）、`composeHandoffPayload`、`./core/lifecycle.ts` 纯规则，以及 `./core/search.ts` 零依赖查询解析、NFKC/大小写折叠、评分与预览窗裁剪。 |
| `./node` | Node.js `>=22.18.0` | 提供统一四动作服务 `ContextContinuationService` / `createContextContinuationService`（`getPrompt` / 异步 `executeRecords` / `extractLinks` / `prepareHandoff`）、`LIST_RECORDS_SCOPES`、窗口与搜索常量（`DEFAULT_RECORDS_LIMIT` / `MAX_RECORDS_LIMIT` / `MAX_SEARCH_MATCHES_PER_RECORD`）、双模态渲染器 `formatContextResult`、共享入参 Schema 与解析器（`CONTEXT_RECORDS_PARAMETERS_SCHEMA` / `parseContextRecordsArgs`、`parseHandoffArgs`），以及供宿主沙箱检查复用的 `resolveContextPaths` / `isPathWithinRoots`。底层记录与链接原语保持包内私有，不再平行导出旧过程式包装函数。 |
| `./mcp` | Node.js `>=22.18.0` | 基于 `ContextContinuationService` 的零依赖异步 stdio JSON-RPC 2.0 MCP Server（同时兼容换行 JSON 与 `Content-Length` 帧，按 FIFO 串行回写响应），仅向模型暴露 1 个统一工具 `context_records`（`list` / `search` / `create` / `establish` / `archive` / `restore` / `audit`，开启 `allowPathOverrides` 以支持 `contextDir` / `archiveRootDir` 覆盖；`content[0].text` 输出精简 `formatContextResult` 摘要、`structuredContent` 返回统一信封）与 2 个 Prompts（支持 `promptTemplate` 与换行分隔 `paths`），不暴露 `resources/*`。 |

`fbcc` 命令行与 `fbcc mcp` 启动壳作为独立工具置于工作区 `mio/fbcc/`（经 `miobin` 全局分发），只通过本包的 `./core`、
`./node` 和 `./mcp` 公开模块接线。

### 核心不变量

- **任意 `contextDir` 通用性**：不硬编码 `tasks/` 或特定仓库顶层目录。
  归档根目录支持显式 `archiveRootDir`；缺省时，工作区内目录归档至 `<root>/archive/<contextRef>/`，
  外部绝对目录归档至 `<parent>/archive/<basename>/`（若直挂磁盘根目录则落入 `<contextDir>/_archive/`）。
  路径包含判定兼容 macOS `/var` ↔ `/private/var` 等符号链接前缀，同时保留用户书写拼写用于展示。
- **工作区级配置文件（`.dsh/context-continuation.json`）与四层优先级**：
  `./core` 定义纯校验与归并函数（`DEFAULT_ARCHIVE_DIR`、`validateWorkspaceContextDir`、`isArchiveInsideContextDir`、
  `parseWorkspaceContextConfig`、`parseWorkspaceContextPatch`、`applyWorkspaceContextPatch`、
  `isEmptyWorkspaceContextConfig`），`./node` 提供带 `mtime`/`size` 缓存与原子写入（清空全部覆盖时自动删除
  文件）的 `readWorkspaceContextConfig` / `writeWorkspaceContextConfig` / `resolveEffectiveContextConfig`。
  允许覆盖的字段仅限工作区相对 `contextDir`、`archiveRootDir`（均拒绝绝对路径、
  盘符、UNC 与 `..`）、`placeholderByDefault`、`requireTemplate` 与 `opening`；
  全局 `ContextContinuationConfig` / `DEFAULT_CONFIG` 不再包含 `contextDir`，
  仅保留 `placeholderByDefault`、`prompt` 与 `opening`。
  活跃目录与归档目录禁止重叠（`<archiveRootDir>/<contextDir>` 不得等于或落入 `<contextDir>`，
  `resolveContextPaths` 对工作区内路径及显式 `archiveRootDir` 同样校验双向不重叠）；
  自定义系统提示词 `prompt` 禁止出现在工作区文件中，以免仓库内容注入任意系统提示词。
  读取时对缺失、损坏、非法或重叠字段静默回退，写入时严格拒绝未知键与重叠路径。
  所有 Node 前端（`ContextContinuationService`、`fbcc` CLI、stdio MCP 与 DSH 插件）统一按
  **显式调用参数 / CLI 标志 > `<rootDir>/.dsh/context-continuation.json` > 全局配置 > 内置默认** 解析。
- **严格目录边界、磁盘核验与只传路径**：
  `ContextContinuationService.extractLinks` 与 `prepareHandoff` 默认启用磁盘核验（`verifyOnDisk: true`，
  CLI 可用 `--no-verify` 关闭），自动将漏写尾斜杠的目录链接升级为带尾斜杠的 `directory` 目标、
  过滤逃出 `contextDir` 的符号链接与指向普通文件的尾斜杠链接；
  回复尾簇提取（`scope: 'trailing'`）仅允许跨越夹在引用块之间的单个无链接冒号引导行（不超过 80 字，
  以 `:` 或 `：` 结尾，可带尾随强调符），所有 Markdown 标题与无冒号短句均作为边界切分；
  内置提示词同步要求将待接续路径集中在回复末尾的单一列表中（不拆散在多个标题下），避免误吸或漏提。
  按记录名交接时直接返回单个目录目标（`@/abs/.../<record>/`），活跃记录优先，
  未命中时支持回查 `<archiveBase>/<year>/` 正式归档（始终排除 `deadbeef/` 废稿与符号链接），
  统一沿用所见即所得的单一开场白配置（归档只读约束由系统提示词对会话开头的 `@` 引用统一说明），
  且全程不读取或内联任何文件内容。
  回复链接提取仍严格限定于活跃 `contextDir`。
  所有领域错误统一抛出带稳定 `ContextErrorCode` 的 `ContextContinuationError`（`httpStatusForContextErrorCode`
  给出 HTTP 状态码映射），工具解析器按 `action` 精确校验参数键并拒绝跨动作无关参数，
  默认拒绝 `templatePath`（仅 CLI `--template` 开启 `allowTemplatePath: true`）、
  `includeDeadbeef`（仅 CLI `--include-deadbeef` 与受控 UI 路由开启 `allowIncludeDeadbeef: true`，
  不进入面向模型的 `CONTEXT_RECORDS_PARAMETERS_SCHEMA`）以及 `contextDir` / `archiveRootDir`（仅 MCP 工具
  入口开启 `allowPathOverrides: true` 且校验字符串类型）。
  - `list` 改为**最新优先**（`scope: 'all'` 时活跃记录在前、正式归档在后，组内均按目录名倒序），
    并在工具与 CLI 面启用滑动窗口（`limit` 默认 `20`，范围 `1..100`；`offset` 默认 `0`；
    先对目录候选切片再读取摘要，`surface: 'ui'` 与 `unbounded: true` / `--no-limit` 保持全量）。
    返回值携带 `total`、`offset`、`limit`（有界时）、`nextOffset`（尚有更早记录时）、`archiveDir`、`includeDeadbeef`、
    `counts`（`{ active, archivedFormal, archivedDeadbeef }`，仅做顶层目录枚举且年份桶始终校验 `YYYY` 前缀匹配）、
    记录 `state`（`active` / `archived`）、归档桶 `archiveBucket`（`formal` / `deadbeef`）、完整 `taskDir`、
    有界持久文件摘要（`files`，按广度优先 BFS 异步非阻塞枚举以保留浅层文档，排除 `scratch/`、
    点文件、符号链接、`SKIP_SCAN_DIRS`、`*.git` 裸仓与含 `.git`/`.jj` 的嵌套仓库，
    限定深度 ≤ 2、最多 32 个文件与 64 个子目录；被截断时补充精确 `omittedFiles`，
    被跳过的非空子目录记录在 `omittedDirs`（上限 16 项，超出时置 `omittedDirsTruncated: true`）；
    占位启发式同样按广度优先扫描并在超过 5 项时置 `extraFilesTruncated: true`）以及活跃 `.deadbeef` 是否已展开的
  `placeholderEstablished` 标记（未展开时省略），并支持 `scope: 'active' | 'archived' | 'all'`（默认 `active`，
缺省排除 `deadbeef/`）。
  - `search` 提供零依赖元数据 + 全文检索（默认 `scope: 'all'`，支持空格 AND 多词、双引号短语与 NFKC/大小写折叠），
    跳过符号链接、点路径、`scratch/`、嵌套 VCS 与构建/缓存目录以及二进制文件（单文件上限 256 KiB、每记录最多 64 个文件、
    深度 ≤ 2），按 **活跃优先 → 相关度降序 → 最新优先** 排序，复用相同滑动窗口（默认 `limit: 20`、`offset: 0`），
    每条记录最多返回 3 条 `file:line` 摘录（多文件命中时尽量兼顾伴生文件，单行预览上限 160 字符）。
    DSH 界面路由通过 `surface: 'ui'` 与 `allowWindow: false` 保持全量列表并拒绝 `limit`/`offset`/`search`。
面向模型的文本输出显式披露截断、窗口偏移与省略：`create` 不附加教学性 `nextStep` / `Next:` 提示，
`list` / `search` 在 `scope: 'active'` 时省略重复目录前缀、
对 `[placeholder]` / `[archived]` 标签去重并标注 `established`、在 `README.md` 缺失时始终标注 `no README.md`、
按真实总数输出 `+N more` 与 `omitted subdirs:`，在有剩余记录或 `offset > 0` 时提示范围与下一个 `offset`，
并在省略 `deadbeef/` 记录、`list` 活跃为空但存在正式归档或 `search` 仅查活跃但存在未搜正式归档时给出计数说明；
`handoff` 未匹配到任何上下文链接时返回 `exitCode: 1` 与提示（MCP `continue-from-context` 同步报错）；
`archive` 与 `restore` 仅在检出旧路径外部引用时附加警告行。
`archive` 支持 `establish: true`（`--establish`，与 `forcePlaceholder` 互斥）一步完成移除 `.deadbeef`、
晋升状态并正式归档至 `<year>/`；对称动作 `restore` 从 `<archiveBase>/<year>/`（优先）或 `deadbeef/` 将
记录原子迁回活跃 `contextDir/`（默认保留 `.deadbeef`，传 `establish: true` 可一步晋升），
拦截符号链接、缺失 `README.md`、同名活跃目录与跨日期同 `slug` 活跃记录冲突，并异步扫描指向旧归档路径的外部引用。
`create` 在活跃 `contextDir` 下拦截跨日期同 `slug` 重复记录（已归档的同 `slug` 记录仍允许在新日期重建）。
所有路径均拒绝 `contextDir` 根目录本身、`..` 越界、相似前缀（如 `tasks-old/`、
`archive/tasks/`）、外部 URL、指向普通文件的尾斜杠路径以及逃出目录的符号链接。
`matchContextTargets` 直接处理已解码路径，避免 `%` 文件名（如 `100%-coverage.md`）被二次解码损坏。
- **零侵入模板与占位默认开关**：`<contextDir>/_template/README.md`（或显式 `templatePath`）存在时直接复用并
  支持 `{{title}}` / `{{date}}` / `{{slug}}` / `{{name}}` / `{{dir}}` / `{{status}}` 与中英文状态/日期行；
  缺省时使用内置精简英文模板，传 `--require-template` / `requireTemplate: true` 时严格报错。
  通用默认值 `placeholderByDefault: false`（直接建正式记录，内置提示词不提 `.deadbeef`）；
  启用 `placeholderByDefault: true`（或 `--placeholder-by-default` / `FBCC_PLACEHOLDER_BY_DEFAULT=1` / 单
  次 `--placeholder`）时默认写入 `.deadbeef` 并切换到包含 `list` → 保留占位 → `establish` / `archive` 状
  态机的内置规则（自定义非空提示词也可用 `{{lifecycle}}` 定位，未包含时自动追加；
  `prompt`/`opening` 通过 `{ mode: 'builtin' | 'disabled' | 'custom', template? }` 明确区分三态，不再靠字符串比对）；
`create` / `archive` / `restore` 报错均给出可操作提示，`establish`、
`archive` 与 `restore` 使用 `lstatSync` 拒绝符号链接记录目录。
- **通用外部引用扫描与单一异步服务入口**：
  `service.executeRecords` 统一返回 `Promise`（MCP `handleMessage` 同步升级为异步，
  并在流队列中对异常做隔离恢复以防止单帧故障卡死后续请求），不再维护同步/异步双轨扫描代码。
  引用扫描使用异步 `node:fs/promises` 实现并响应 `AbortSignal`，共享单次批扫描（无占位目录时零扫描），
  按 16 文件批读取 `rootDir` 下的 `*.md` / `*.markdown` 并跳过符号链接、点目录、常见构建/缓存目录、
  逐级子树 `.gitignore`（在嵌套 `.git` 子仓库边界重置继承的 `anyDepth` 规则，避免跨仓误漏）、
  活跃 `contextDir` 与归档目录。
- **MCP 边界**：仅声明 `tools` 与 `prompts` 能力（不提供 `resources/list` 或 `resources/read`）；
  `tools/call` 的业务错误以 `isError: true` 返回，不破坏传输层连接。

## 已落地前端

1. **DSH 插件**（`plugins/dsh-file-based-context-continuation`）：
   客户端消费 `./core` 提供回复动作栏「按上下文接续」按钮（具体文件插入 `file` 芯片，
   尾斜杠目录插入 `folder` 芯片）、右侧栏「上下文记录」视图（浏览、原生文件预览、接续、
   归档与恢复并接续）、工作区右键菜单（管理记录跳转与相对路径 `Modal`）与详情页实时设置面板；
   宿主消费 `./core` 与 `./node` 提供根会话 `systemPrompt.section` 注入、
   `context_records` 智能体工具（受 `sandboxPolicy` 与 `approval` 门控）及同源 owner 路由。
2. **CLI `fbcc`**（位于工作区 `mio/fbcc/`，经 `miobin` 全局分发）：覆盖提示词输出、链接提取、交接文本生成、
   记录创建/晋升/列表/归档/审计与启动 MCP Server，支持 `--dir`、`--archive-dir`、`--require-template`、
   `--template`、`--force-placeholder`、`--json` 与 `--dry-run`。
3. **stdio MCP Server**：开箱接入支持 MCP 的客户端（Claude Code、Codex、Cursor、
   Antigravity 等），通过 1 个统一工具 `context_records` 管理记录生命周期，
   通过 Prompts 注入指令或返回仅含 `@path` / `@folder/` 引用的分支提示。

## 后续前端规划（暂未实现）

| 规划前端 | 定位 | 复用路径 | 为什么本轮只做规划 |
| --- | --- | --- | --- |
| 便携 `.agents/skills/` Skill 包 | 面向不挂载 MCP 或 DSH 插件的 Agent，提供极短 `SKILL.md` 指引模型调用 `fbcc` CLI | 调用 `fbcc prompt` / `create` / `establish` / `archive` / `handoff` | 属于工作区规范层变动，待确认退役 `tools/task-*.mts` 时一并收拢 |
| 编辑器 / 终端斜杠命令包装（如 VS Code、Neovim、Claude Code `/handoff`） | 把当前选中回复或活跃任务一键复制/填入新会话草稿 | 调 `fbcc handoff --stdin --json` 或 MCP `prompts/get` | 依赖各宿主命令面板与剪贴板/窗口管理 API，维护面分散 |
| 轻量 Web / TUI 任务看板 | 浏览活跃记录、查看 `scratch/` 与外部引用、触发归档与交接 | 直接调用 `./node` | UI 体积大于核心本身，当前阶段 DSH 插件与 `fbcc list`/`audit` 已够用 |

## 与工作区 `tools/task-*.mts` 的退役对应关系

| 原工作区脚本 | 本包替代入口 | 差异说明 |
| --- | --- | --- |
| `tools/task-new.mts` | `fbcc create <slug>` / `service.executeRecords({ action: 'create', ... })` | 完全兼容 `tasks/_template/README.md`、日期/slug 校验与归档碰撞检测；需强制要求模板时传 `--require-template`，需占位标记时传 `--placeholder`，晋升用 `fbcc establish`。 |
| `tools/task-archive.mts` | `fbcc archive <task>` / `fbcc audit` | 支持 `dropScratch`、`--force-placeholder`、跨分区 `EXDEV` 搬迁及一般仓库 Markdown 引用扫描（审计统一使用 `fbcc audit`，已移除旧别名 `--longer-than-usual-deadbeef` 与 `archive --audit`）。 |
| `tools/task-deadbeef-heuristics.mts` | `evaluatePlaceholderContent`（`./core`）与内部 `assessPlaceholderTask`（由 `archive` / `audit` 调用） | 保持 `8 lines / 400 chars` 阈值，并从模板动态识别元数据键，覆盖中英文与自定义字段。 |

`default-workspace` 已退役 `tools/task-*.mts`，并在 `AGENTS.local.md`、
`tasks/README.md` 与 `tasks/_template/README.md` 中改用 `fbcc`（源码位于 `mio/fbcc/cli.mts`，
通过 `.dsh/context-continuation.json` 保持本地占位与模板要求）。

## 验收标准

- `tsconfig.core.json` 严格通过，确保 `./core` 不引入 Node、DOM 或 React 符号。
- `npm run check` 覆盖 `core`、`node`、`mcp` 全部单测、类型检查及 `dist/` 新鲜度检查，
  完整覆盖原 `tools/task-*.test.mts` 语义及嵌套/外部 `contextDir`、
  `establish` 与含 `%` 文件名场景（`fbcc` CLI 子进程测试位于工作区 `mio/fbcc/cli.test.mts`）。
- MCP 同时通过 `Content-Length` 帧与换行 JSON 帧往返校验，支持外部绝对 `contextDir`，
  不暴露 `resources/list` 与 `resources/read`，且 `continue-from-context` 仅返回纯路径提示文本。
- `plugins/dsh-file-based-context-continuation` 仅通过 `link:` 依赖消费 `./core` 与 `./node`，不重复维护链接解析、
  提示词模板或记录生命周期代码。
