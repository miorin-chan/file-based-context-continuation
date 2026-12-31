# 文件化上下文接续共享包（`@miorin/file-based-context-continuation`）

## 命名定案：为何采用 Context Continuation

选用 **context continuation** 而非 *context switching*：

1. **计算机科学语义贴合**：*continuation* 指把「剩余工作与计算」显式具象化为可携带的值；
   在这里，工作状态被落盘为目录中的文档，新会话脱离旧对话栈与过程噪音直接接续推进。
2. **覆盖完整生命周期并避免歧义**：*context switching* 容易让人联想到多任务切换成本或工
   作区/预设切换器（如 `dsh-workspace-switcher`、`dsh-agent-preset-switch`），
   而 *context continuation* 准确概括 `create → continue/handoff → archive/audit` 整套流程。
3. **与相邻插件分工清晰**：与 `dsh-session-distill` 形成对照——后者面向事后转录提炼，本系列面向进行中的文件化接续。

## 问题与目标

文件化上下文接续同时涉及两类职责：

1. **宿主无关的语义与协议规则**：默认上下文目录校验、系统提示词模板展开、八语默认开场白、
   Markdown 文件链接机械提取、新会话交接文本组装，以及纯记录生命周期规则（日期与 slug 校验、备用模板渲染和废稿保护）。
2. **工作区文件系统生命周期**：在任意 `contextDir`（工作区相对、嵌套、符号链接或外部绝对路径）下创建带日期的记录目录、
   将占位目录晋升为正式记录、列出活跃记录、清理 `scratch/`、递归扫描外部 Markdown 引用并原子归档至推导或指定的归档目录，
   以及生成只传路径（不内联正文）的新会话交接目标。

本包把这两类职责收敛进零运行时依赖的纯共享库（导出 `./core`、
`./node`、`./mcp`，不含 `bin` 或 CLI 入口），向 **DSH 插件**、
工作区 `mio/fbcc/` 提供的 **CLI (`fbcc`)** 以及 **stdio MCP Server (`fbcc mcp`)** 三个前端提供同一份实现，
避免各自复制解析逻辑或目录规则。

## 正文和记录阶段

用户可能已经明确要开工，也可能写了很长的提案仍在考虑。
FBCC 让 agent 一次提交当前已知的内容，只在工作意图改变时切换阶段。
正文的长度、排版和附件都不决定是否立项。

- `create` 接受 `slug`、可选 `title` 和完整 Markdown `body`。
  提供正文时直接写入 `README.md`，保留空字符串、首尾空白、换行和模板字面量。
  返回路径和阶段信息，不回显正文。
- `placeholder: false` 一次建立正式记录，`true` 建立草稿。
  省略时沿用 `placeholderByDefault`（通用默认关闭）。
  已有草稿确认开工时调用 `establish`。
  后续只编辑正文，立项、归档与恢复均保持原文。
- 每条记录的 `.fbcc.json` 由 FBCC 独立维护，只存 `version: 1`、
  显示标题 `title`（默认取 slug）和 `stage`（`draft` 或 `established`）。
  日期和 slug 来自目录名，归档位置来自路径。
  列表从元数据取标题和 `hasPlaceholder`，搜索还可匹配阶段和正文。
  元数据文件不列作附件或正文命中。
- `archive` 默认把正式记录放入年份目录，草稿放入 `deadbeef/`。
  仅在废弃和 `audit` 时检查误弃风险。
  非空正文与当前默认模板渲染结果不同、有附件或存在外部引用时，草稿受保护。
  模板变更或使用专用模板也可能触发保护。
  `establish: true` 正式留存，明确放弃才传 `forcePlaceholder: true`。
  两者互斥。`scratch/` 仍需单独授权清理。
- 标题和草稿阶段只取自元数据。读取记录时若元数据缺失、损坏、版本未知或为符号链接，返回 `invalid-input`。
  不从正文或其他文件推断，不自动补写。
  立项、归档和恢复在变更文件前校验元数据。

## 工作区目录 `.fbcc/`

FBCC 由多个宿主共用，配置因此放在自己的目录里，不借用某个宿主的目录。
`.fbcc/config.json` 存在即表示该工作区启用 FBCC，各宿主据此判断是否主动建档；内容可以是 `{}`，即全部采用默认值。

| 内容 | 默认位置 | 收进 `.fbcc/` |
| --- | --- | --- |
| 配置 | `.fbcc/config.json` | 同左 |
| 活跃记录 | `tasks/` | `.fbcc/tasks/` |
| 归档 | `archive/tasks/` | `.fbcc/archive/tasks/` |

- 记录和归档默认留在工作区顶层，便于人直接浏览和引用。
  不希望顶层多出目录时，用 `fbcc init --contained` 把两者都放进 `.fbcc/`。
  这个选择只是写入 `contextDir: ".fbcc/tasks"` 与 `archiveRootDir: ".fbcc/archive"`，不另设开关，
  因此也可以逐项填写其他相对路径。
- 归档路径通常是 `<archiveRootDir>/<contextDir>`。
  `contextDir` 位于 `.fbcc/` 内时去掉这层前缀，避免出现 `.fbcc/archive/.fbcc/tasks/`。
- `init` 可重复运行，只改动参数提到的字段。
  改动目录会让旧位置的记录从列表中消失，所以旧位置仍有记录时 `init` 报错，列出需要移动的目录，不代为移动，也不写入配置。
  现有配置无法解析或含非法字段时同样报错，不覆盖。
- `uninit` 移除 `.fbcc/config.json` 与空的 `.fbcc/`（忽略 `.DS_Store` 与空子目录）。
  配置文件缺失或损坏、删除会让现有记录与新归属位置（含被 `childRepos` 覆盖的上级工作区）不一致，
  或 `.fbcc/` 内仍留有其他文件或符号链接时拒绝执行。
- `init` 与 `uninit` 都是用户决定，只由 CLI 和界面提供，不进入面向模型的 `context_records`。

### 定位工作区

会话常从上级目录启动，却在处理某个子项目；也可能在子项目内启动，而记录统一放在上级。
因此由 FBCC 根据路径找到工作区并报告结果，不依赖模型记住规则。

- `context_records` 的所有动作都接受可选参数 `workspace`：所涉项目内的任意文件或目录，相对路径从会话目录算起。
  FBCC 沿路径向上查找含 `.fbcc/config.json` 的目录，并在遇到 `.git` 或 `.jj` 子仓边界后要求该上级显式设置
  `childRepos`（`true` 覆盖全部子仓，或相对路径数组覆盖指定子仓及其后代）才继续归属；
  未覆盖的上级 `.fbcc/` 会直接终止查找，不越级跳向更高层祖先。
  查找在 `$HOME` 之下封顶（当目标路径本身就是 `$HOME` 时仍检查自身）。
- 省略时从会话目录开始查找；未找到时使用会话目录本身，并把 `enabled` 设为 `false`（`inherited` 为 `false`）。
- 显式给出的路径不存在，或没有被 `.fbcc/` 管辖时报错，不退回会话目录，以免把记录写进错误的项目。
- 找到的 `.fbcc/` 里没有 `config.json` 时报错，并给出恢复命令；锁定根目录时同样检查。
  只有该文件记录了存放位置，按默认位置猜测会让已有记录看似消失，新记录也会写错地方。
  文件内容无效时出于同一理由报错。
- `context_records` 的每个结果都返回实际使用的 `workspace` 绝对路径，文本输出也单列一行。
  结果中的其他路径均相对于它。
  会话目录不是工作区根目录时，系统提示词与交接开场白中的 `{{dir}}` 改用记录目录的绝对路径，
  避免模型写到会话目录下；交接结果的 `contextDir` 仍保持工作区相对拼写。
- 查找只针对当次调用，服务端不保存「当前项目」。
  启动时锁定根目录（`fbcc mcp --cwd <dir>`）后只使用该目录，不查找，也不接受 `workspace`。
- `fbcc init` / `enableWorkspace`、`fbcc uninit` / `disableWorkspace` 与 `configureWorkspace`
  始终作用于本地目录（`cfg.rootDir`），因此可以在上级已启用 FBCC 时让子项目自成工作区，
  而继承目录无法静默修改或关闭上级工作区；在未启用的本地目录调用 `configureWorkspace` 会报 `not-found`。

### 一个服务，三个入口

CLI、MCP 与 DSH 插件行为一致，靠的是入口没有可以自行实现的部分，而不是靠逐个核对。
一次调用从查找工作区、读取设置、校验、征求写入许可到执行，全部由 `ContextContinuationService` 完成。
入口只做三件事：把自己的输入转成参数，提供会话目录与写入许可，展示结果。

- **判断标准**：某条规则变化时如果需要改动两个入口，它就属于共享包。
- **写入许可**：服务在即将写入时调用入口提供的 `authorizeWrite`，并告知动作与会写入的目录。
  许可针对的目录就是随后写入的目录，入口无需另行推算。预演不征求许可。
- **修改设置**：`fbcc init` / `uninit` 与 DSH 的设置界面都经过 `initWorkspaceContext` / `uninitWorkspaceContext`，
  旧位置仍有记录时同样拒绝换目录或移除配置。
- **结果格式**：`CONTEXT_RECORDS_RESULT_SCHEMAS` 由结果类型约束，新增字段而未描述时无法编译。
- **收回底层导出**：查找、设置合并、路径推算与配置读写不从 `./node` 导出，入口想重新拼装时无法编译。
  导出清单由测试固定，扩大时需要说明理由。

以下差异来自 DSH 本身，保留在插件中：

| 差异 | 原因 |
| --- | --- |
| 从会话或已登记工作区取得目录，排除子智能体与远程会话 | 只有 DSH 有会话与宿主的概念；MCP 与 CLI 使用进程目录 |
| 按沙箱模式决定是否请求审批 | DSH 自己管理沙箱；MCP 由宿主审批整个工具，CLI 由用户直接执行 |
| 注入系统提示词并随设置更新，工具说明因此较短 | MCP 只能靠启动说明与工具说明传达规则 |
| 记录页面不限条数，可以预览文件，且不能离开工作区（`confineToWorkspace`） | 页面操作不经过审批 |
| 工具卡片、本地化文案、HTTP 状态与失败结果的形状 | 由 DSH 的界面与工具协议规定 |

## 分层与导出契约

| 子路径 | 运行环境 | 职责与约束 |
| --- | --- | --- |
| `.` / `./core` | 任意 JS 运行时 | 严格零 Node、DOM 与 React 依赖（由 `tsconfig.core.json` 校验）。提供类型化 `TemplateConfig`（`builtin` / `disabled` / `custom`）、领域错误 `ContextContinuationError` / `ContextErrorCode` 与 `httpStatusForContextErrorCode`、目录校验、活跃记录阈值常量与判定（`DEFAULT_ACTIVE_WARNING_THRESHOLD` / `exceedsActiveThreshold`）、点名 `context_records`（`list` / `search`）的提示词展开、`.fbcc/` 布局常量与归档路径规则（`WORKSPACE_HOME_DIR` / `CONTAINED_LAYOUT` / `composeArchiveRef`）、两层 MCP 文案常量（`MCP_SERVER_INSTRUCTIONS` 与由 `SHARED_CONTINUATION_RULES` 组合的 `MCP_CONTEXT_RECORDS_DESCRIPTION`）、8 语默认开场白、Markdown 尾簇/全文链接提取（`extractContextTargets` 支持 `scope: 'trailing' | 'all'`）、`composeHandoffPayload`、`./core/lifecycle.ts` 纯规则，以及 `./core/search.ts` 零依赖查询解析、NFKC/大小写折叠、评分与预览窗裁剪。 |
| `./node` | Node.js `>=22.18.0` | 提供服务 `ContextContinuationService` / `createContextContinuationService`（`getPrompt` 含 `enabled` / 异步 `executeRecords` / `extractLinks` / `prepareHandoff` / `previewRecord` / `describeWorkspace` / `enableWorkspace` / `disableWorkspace` / `configureWorkspace`）、工作区启停 `initWorkspaceContext` / `uninitWorkspaceContext`、双模态渲染器 `formatContextResult`（在 `list`/`search`/`create`/`restore` 超阈值时前置 `activeWarning`）、精简版 `CONTEXT_RECORDS_TOOL_DESCRIPTION`（供已注入系统提示词的 DSH 复用）、共享入参 Schema 与解析器（`CONTEXT_RECORDS_PARAMETERS_SCHEMA` / `parseContextRecordsArgs`、`parseHandoffArgs`）、结果 Schema `CONTEXT_RECORDS_RESULT_SCHEMAS`，以及检查写入许可用的 `writeActionOf` / `isPathWithinRoots`。其余均为包内私有，见[一个服务，三个入口](#一个服务三个入口)。 |
| `./mcp` | Node.js `>=22.18.0` | 基于 `ContextContinuationService` 的零依赖异步 stdio JSON-RPC 2.0 MCP Server（同时兼容换行 JSON 与 `Content-Length` 帧，按 FIFO 串行回写响应），通过 `initialize.instructions` 返回启动规则 `MCP_SERVER_INSTRUCTIONS`，仅向模型暴露 1 个统一工具 `context_records`（`description` 使用自包含的 `MCP_CONTEXT_RECORDS_DESCRIPTION`；支持 `list` / `search` / `create` / `establish` / `archive` / `restore` / `audit`；不暴露 `contextDir`、`archiveRootDir` 与 `requireTemplate`；未锁根时接受 `workspace`，`lockRoot: true` 时隐藏并拒绝；`content[0].text` 输出精简 `formatContextResult` 摘要、`structuredContent` 返回统一信封）与 2 个 Prompts（支持 `promptTemplate` 与换行分隔 `paths`，未锁根时同样接受 `workspace`），不暴露 `resources/*`。 |

`fbcc` 命令行与 `fbcc mcp` 启动壳作为独立工具置于工作区 `mio/fbcc/`（经 `miobin` 全局分发），只通过本包的 `./core`、
`./node` 和 `./mcp` 公开模块接线。

### 核心不变量

- **任意 `contextDir` 通用性**：不硬编码 `tasks/` 或特定仓库顶层目录。
  归档根目录支持显式 `archiveRootDir`；缺省时，工作区内目录归档至 `<root>/archive/<contextRef>/`，
  外部绝对目录归档至 `<parent>/archive/<basename>/`（若直挂磁盘根目录则落入 `<contextDir>/_archive/`）。
  路径包含判定兼容 macOS `/var` ↔ `/private/var` 等符号链接前缀，同时保留用户书写拼写用于展示。
- **工作区级配置文件（`.fbcc/config.json`）与四层优先级**：`./core` 定义纯校验与归并函数（`DEFAULT_ARCHIVE_DIR`、
  `validateWorkspaceContextDir`、`isArchiveInsideContextDir`、`parseWorkspaceContextConfig`、
  `parseWorkspaceContextPatch`、`applyWorkspaceContextPatch`、`isEmptyWorkspaceContextConfig`），
  `./node` 在包内完成带 `mtime`/`size` 缓存的读取、原子写入与归并（清空全部覆盖时写入 `{}`，工作区保持启用）。
  允许覆盖的字段仅限 `childRepos`（`true` 或相对路径数组；`false`、空数组与 `null` 均归一化清除并按去重排序存盘）、
  工作区相对 `contextDir`、`archiveRootDir`（均拒绝绝对路径、
  盘符、UNC 与 `..`）、`placeholderByDefault`、`requireTemplate` 与 `opening`；
  全局 `ContextContinuationConfig` / `DEFAULT_CONFIG` 不再包含 `contextDir`，
  仅保留 `placeholderByDefault`、`prompt` 与 `opening`。
  活跃目录与归档目录禁止重叠（`composeArchiveRef` 得到的归档路径不得等于或落入 `<contextDir>`，
  `resolveContextPaths` 对工作区内路径及显式 `archiveRootDir` 同样校验双向不重叠）；
  自定义系统提示词 `prompt` 禁止出现在工作区文件中，以免仓库内容注入任意系统提示词。
  读取与写入使用同一套严格校验，JSON 语法错误、非法值、未知键与重叠路径都会报错，并指出文件与原因。
  所有 Node 前端（`ContextContinuationService`、`fbcc` CLI、
  stdio MCP 与 DSH 插件）统一按 **显式调用参数 / CLI 标志 > `<rootDir>/.fbcc/config.json` > 全局配置 > 内置默认** 解析。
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
  不进入面向模型的 `CONTEXT_RECORDS_PARAMETERS_SCHEMA`），
  且不在面向模型的 `context_records` 参数中暴露 `requireTemplate`、
  `contextDir` 或 `archiveRootDir`（路径与模板策略由 `<rootDir>/.fbcc/config.json`、
  服务/CLI 覆写或锁根参数决定；`workspace` 只选择工作区，owner 界面路由不接受它）。
  在 `surface: 'tool'`（或显式指定 `activeWarningThreshold > 0`）下，活跃记录数超过阈值（默认 `40`，
  `0` 关闭）时，`list`、`search`、非 `dryRun` 的 `create` 与 `restore` 会附加 `activeWarning` 字段，
  并由 `formatContextResult` 置于输出首行。
  - `list` 和 `search` 每次请求只枚举一次活跃根目录、归档根目录及各有效归档桶。
    先统计全部记录，再按范围和废稿可见性筛选候选。
  - `list` 按**最新优先**排列（`scope: 'all'` 时活跃记录在前、正式归档在后，组内均按目录名倒序），
    并在工具与 CLI 面启用滑动窗口（`limit` 默认 `20`，范围 `1..100`；`offset` 默认 `0`；
    先对目录候选切片再读取摘要，`surface: 'ui'` 与 `unbounded: true` / `--no-limit` 保持全量）。
    返回值携带 `total`、`offset`、`limit`（有界时）、`nextOffset`（尚有更早记录时）、`archiveDir`、`includeDeadbeef`、
    `counts`（`{ active, archivedFormal, archivedDeadbeef }`，仅做顶层目录枚举且年份桶始终校验 `YYYY` 前缀匹配）、
    记录 `state`（`active` / `archived`）、归档桶 `archiveBucket`（`formal` / `deadbeef`）、完整 `taskDir`、
    有界持久文件摘要（`files`，按广度优先 BFS 异步非阻塞枚举以保留浅层文档，排除 `scratch/`、点文件、符号链接、
    `SKIP_SCAN_DIRS`、`*.git` 裸仓与含 `.git`/`.jj` 的嵌套仓库，限定深度 ≤ 2、最多 32 个文件与 64 个子目录；
    被截断时补充精确 `omittedFiles`，被跳过的非空子目录记录在 `omittedDirs`（上限 16 项，
    超出时置 `omittedDirsTruncated: true`）；
    草稿检查在超过 5 项附件时置 `extraFilesTruncated: true`），并支持 `scope: 'active' | 'archived' | 'all'`
    （默认 `active`，缺省排除 `deadbeef/`）。
  - `search` 提供零依赖元数据 + 全文检索（默认 `scope: 'all'`，支持空格 AND 多词、双引号短语与 NFKC/大小写折叠），
    跳过符号链接、点路径、`scratch/`、嵌套 VCS 与构建/缓存目录以及二进制文件（单文件上限 256 KiB、每记录最多 64 个文件、
    深度 ≤ 2），按 **活跃优先 → 相关度降序 → 最新优先** 排序，复用相同滑动窗口（默认 `limit: 20`、`offset: 0`），
    每条记录最多返回 3 条 `file:line` 摘录（多文件命中时尽量兼顾伴生文件，单行预览上限 160 字符）。
    DSH 界面路由通过 `surface: 'ui'` 与 `allowWindow: false` 保持全量列表并拒绝 `limit`/`offset`/`search`。
面向模型的文本输出显式披露截断、窗口偏移与省略：`create` 不附加教学性 `nextStep` / `Next:` 提示，
`list` / `search` 在 `scope: 'active'` 时省略重复目录前缀、用 `[placeholder]` 标注草稿、
在 `README.md` 缺失时始终标注 `no README.md`、按真实总数输出 `+N more` 与 `omitted subdirs:`，
在有剩余记录或 `offset > 0` 时提示范围与下一个 `offset`，并在省略 `deadbeef/` 记录、
`list` 活跃为空但存在正式归档或 `search` 仅查活跃但存在未搜正式归档时给出计数说明；
`handoff` 未匹配到任何上下文链接时返回 `exitCode: 1` 与提示（MCP `continue-from-context` 同步报错）；
`archive` 与 `restore` 仅在检出旧路径外部引用时附加警告行。
`restore` 从 `<archiveBase>/<year>/`（优先）或 `deadbeef/` 将记录迁回活跃 `contextDir/`，
默认保留记录阶段，传 `establish: true` 可一步立项。
拦截符号链接、缺失 `README.md`、同名活跃目录与跨日期同 `slug` 活跃记录冲突，并异步扫描指向旧归档路径的外部引用。
`create` 在活跃 `contextDir` 下拦截跨日期同 `slug` 重复记录（已归档的同 `slug` 记录仍允许在新日期重建）。
所有路径均拒绝 `contextDir` 根目录本身、`..` 越界、相似前缀（如 `tasks-old/`、
`archive/tasks/`）、外部 URL、指向普通文件的尾斜杠路径以及逃出目录的符号链接。
`matchContextTargets` 直接处理已解码路径，避免 `%` 文件名（如 `100%-coverage.md`）被二次解码损坏。
- **备用模板**：仅在省略 `body` 时渲染 `<contextDir>/_template/README.md` 或显式 `templatePath`。
  显式模板和 `body` 互斥。只展开 `{{title}}`、`{{date}}`、`{{slug}}`、`{{name}}` 和 `{{dir}}`。
  缺省模板只写标题。显式指定或要求模板（`requireTemplate: true`）却找不到时返回错误。
- **提示词**：内置提示指导复用、一次建档、切换阶段与交接。
  仅在用户要求回查或缺少影响下一步的依据时，才查阅可用的会话历史，涉及归因时核对原始消息。
  参数细节留在工具定义，错误恢复说明随失败返回。
  `prompt` 和 `opening` 使用 `builtin`、`disabled`、`custom` 三态。
  自定义提示用 `{{lifecycle}}` 定位生命周期说明，默认草稿模式下非空自定义提示若省略该标记则自动追加。
- **MCP 启动规则**：宿主通常懒加载工具说明，启动时只向模型展示 `initialize.instructions`。
  因此这一句直接写明何时必须使用：工作区自身、已显式接入的上级或通过 `workspace` 指定的含 `.fbcc/` 子项目时，
  开工前先调用 `context_records` 复用或新建记录，随工作更新，没有未完事项时归档；其他工作区仅在用户要求时使用。
  触发条件不看 `tasks/`，因为许多仓库的同名目录与 FBCC 无关。
- **通用外部引用扫描与单一异步服务入口**：
  `service.executeRecords` 统一返回 `Promise`（MCP `handleMessage` 同步升级为异步，
  并在流队列中对异常做隔离恢复以防止单帧故障卡死后续请求），不再维护同步/异步双轨扫描代码。
  引用扫描使用异步 `node:fs/promises` 实现并响应 `AbortSignal`，共享单次批扫描（无占位目录时零扫描），
  按 16 文件批读取 `rootDir` 下的 `*.md` / `*.markdown` 并跳过符号链接、点目录、常见构建/缓存目录、
  嵌套 `.fbcc/` 工作区、未被 `childRepos` 覆盖的 `.git`/`.jj` 子仓库、
  逐级子树 `.gitignore`（在已覆盖的嵌套 `.git`/`.jj` 子仓库边界重置继承的 `anyDepth` 规则，避免跨仓误漏）、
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
2. **CLI `fbcc`**（位于工作区 `mio/fbcc/`，经 `miobin` 全局分发）：覆盖工作区初始化（`init`）、
   提示词输出、链接提取、交接文本生成、记录创建/晋升/列表/归档/审计与启动 MCP Server，
   支持 `--dir`、`--archive-dir`、`--require-template`、`--body`、`--stdin`、`--template`、
   `--force-placeholder`、`--json` 与 `--dry-run`；`fbcc agents` 负责通过各宿主 CLI 向 Antigravity、
   Codex 与 Claude Code 注册用户级纯 MCP（不写入独立 Skill 或插件包裹目录）。
3. **stdio MCP Server**：开箱接入支持 MCP 的客户端（Claude Code、Codex、Cursor、
   Antigravity 等），通过 1 个统一工具 `context_records` 管理记录生命周期，
   通过 Prompts 注入指令或返回仅含 `@path` / `@folder/` 引用的分支提示。

## 后续前端规划（暂未实现）

| 规划前端 | 定位 | 复用路径 | 为什么本轮只做规划 |
| --- | --- | --- | --- |
| 编辑器 / 终端斜杠命令包装（如 VS Code、Neovim、Claude Code `/handoff`） | 把当前选中回复或活跃任务一键复制/填入新会话草稿 | 调 `fbcc handoff --stdin --json` 或 MCP `prompts/get` | 依赖各宿主命令面板与剪贴板/窗口管理 API，维护面分散 |
| 轻量 Web / TUI 任务看板 | 浏览活跃记录、查看 `scratch/` 与外部引用、触发归档与交接 | 直接调用 `./node` | UI 体积大于核心本身，当前阶段 DSH 插件与 `fbcc list`/`audit` 已够用 |

## 与工作区 `tools/task-*.mts` 的退役对应关系

`fbcc create` 和 `fbcc establish` 接管 `task-new` 的建档与立项。
`fbcc archive` 和 `fbcc audit` 接管 `task-archive` 的分流与检查。
旧的 `task-deadbeef-heuristics` 已退役，废稿保护规则见[正文和记录阶段](#正文和记录阶段)。

## 验收标准

- `tsconfig.core.json` 严格通过，确保 `./core` 不引入 Node、DOM 或 React 符号。
- `npm run check` 覆盖 `core`、`node`、`mcp` 全部单测、类型检查及 `dist/` 新鲜度检查，覆盖完整正文、模板回退、
  长草稿误弃保护、元数据缺失时拒绝变更、嵌套/外部 `contextDir`、`establish`、`.fbcc/` 内的完整记录生命周期、
  `workspace` 的向上查找与拒绝条件、`init` 的新建、重复运行与拒绝条件，以及含 `%` 文件名场景（`fbcc` CLI 子进程测试位于工作区 `mio/fbcc/cli.test.mts`）。
- MCP 同时通过 `Content-Length` 帧与换行 JSON 帧往返校验，支持外部绝对 `contextDir`，
  不暴露 `resources/list` 与 `resources/read`，且 `continue-from-context` 仅返回纯路径提示文本。
- `plugins/dsh-file-based-context-continuation` 仅通过 `link:` 依赖消费 `./core` 与 `./node`，不重复维护链接解析、
  提示词模板或记录生命周期代码。
