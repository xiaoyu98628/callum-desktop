# Callum 服务程序资源

本目录保存客户端使用的 Go 可执行程序，按目标平台及架构组织。子进程、stdio 和业务适配见 [Go 服务接入](../../docs/backend-integration.md)；后端内部机制由独立的 `callum` 仓库维护。

## 程序来源与平台

程序按以下路径保存：

```text
resources/backend/
  darwin-arm64/callum
  darwin-x64/callum
  win32-x64/callum.exe
  win32-arm64/callum.exe
```

四平台程序均包含 MCP 接入、通用技能加载、附件工具及内置 Python/Node/Git 资源。本次仅更新 Windows x64 程序，从当前后端工作区原生构建，源码指纹 SHA-256 为 `ac7449d38a42c71f705b9c58e35bff30ec6c2325290a18952c4cc18567754c22`。另外三个平台保留此前程序，其源码指纹为 `f760c39222613dd0a20fc90346e58d191445649a8ae0479b5a857a58bec2cc9e`。计算方式：将 `go.mod`、`go.sum`、`cmd/` 与 `internal/` 下不以 `_test.go` 结尾的 Go 文件及内嵌的 `internal/mcp/oauth_callback.html` 按仓库相对路径排序，依次拼接 UTF-8 路径、NUL、文件字节、NUL 后计算 SHA-256；指纹用于核对构建使用的生产源码与依赖声明。

| 平台                | 构建参数（Go 1.27.3）                                                             | SHA-256                                                            |
| ------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| macOS Apple Silicon | `GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 -tags release -trimpath -buildvcs=false`  | `d065e5b9262753d3deea65f42e88945d366dfd20ffd2e0d20b95e0e57b336b80` |
| macOS Intel         | `GOOS=darwin GOARCH=amd64 CGO_ENABLED=0 -tags release -trimpath -buildvcs=false`  | `45c385a9e9451ecb81173121b7ca25e1fde397e5258cbb8e39962abe35b473d5` |
| Windows x64         | `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 -tags release -trimpath -buildvcs=false` | `6b301bccf3c4b13eb46b9c7a154930bddb03c4bbd347fa95d4d87dd974d12f97` |
| Windows ARM64       | `GOOS=windows GOARCH=arm64 CGO_ENABLED=0 -tags release -trimpath -buildvcs=false` | `62fcbf1a9d6dad8b62aeb3a75af8c9ae614400c1e590a36285a4c8843311a553` |

四套程序采用客户端匹配的原生架构。另三个平台保留此前在 macOS ARM64 宿主生成的 release 构建；macOS Intel 和 Windows ARM64 尚待实机验收。当前 Windows x64 后端工作区的完整非竞态 Go 回归通过：48 个含测试包通过，26 个包无测试。真实 Git 的版本、HTTPS 辅助程序、LFS、资源路径、嵌套仓库发现、只读边界、本地 clone 与 Python 子进程定向验证通过；DOCX、XLSX、PPTX 的附件解析、追问及清理使用真实运行时和模拟模型通过。图片身份检查、新目录补丁、Git 仓库发现边界及 Windows 测试适配已纳入本次程序，不变更协议或数据库结构。

此前 macOS ARM64 的类型检查、lint、完整测试、构建及格式／差异检查结果保留；本次 Windows 桌面端使用资源目录中的新程序验证，具体结果见 [联调与验证边界](../../docs/backend-integration.md#联调与验证边界)。

平台通过项、用例等待条件和未完成检查统一见 [联调与验证边界](../../docs/backend-integration.md#联调与验证边界)；后端 `docs/code-zh/` 的对应源码及测试中文对照随本次修复同步，不把构建或版本输出视为完整功能验收。

此前 Windows x64 的桌面类型检查、lint、构建和基础页面接入通过。项目写入审批的原始 Electron 用例在 10 秒轮询断言下超时，当时工具仍在执行；临时配置将断言等待延长为 90 秒后通过，测试主体用时 17.1 秒，未修改受控测试文件。完整运行时 ACL 处理有明显开销，不能承诺十秒内完成。Windows 客户端全量测试未通过；原生整组复跑出现并发启动及对话集成失败后结束，未完成全套验收。

随附程序保留 Windows ACL 回收优化：先遍历当前目录树，再补查原恢复路径，按卷、文件标识及创建时间复用已完成的处理，继续覆盖新建、改名和被替换的对象。清理预算同时约束锁等待与扫描，失败保留恢复记录；未扩大沙箱权限，也未改变协议或数据库结构。完整运行时 ACL 处理仍有明显开销。本次保留现有官方 Node 和 AppContainer，不构建补丁版 Node，不迁移 MXC，不修改运行时资源包。

Windows 命令保留独立 AppContainer、禁用额外特权和 Job，不叠加不兼容的 `WRITE_RESTRICTED`，不修改系统 NUL 设备 ACL。补齐启动环境、令牌默认对象 DACL 和私有桌面，修复附件目录句柄与 ACL 更新冲突；根目录计划以 16 KiB 编码预算替代固定四目录限制。权限恢复仅移除本次 SID，保留原有继承规则及其他执行权限。准备失败和资源超限提供脱敏阶段与预算说明，审批、设置、数据库及协议结构不变。真实 Node 主进程和 `stdio: 'inherit'` 子进程已验证；同步捕获、异步双流及 fork IPC 仍会挂起并由外层超时回收，不自动关闭沙箱重试。Windows 竞态检查因缺少 C 编译器未完成，部分符号链接测试因缺少创建权限跳过；真实供应商、任意外部工具及 ARM64 不在本次原生通过结论内。

## 随附程序兼容说明

本次四平台程序已同步主对话表达与 Markdown 约定：按任务复杂度决定篇幅，将相关结论、影响和必要证据放在一起，按需使用标题、列表及表格；行内代码用于字面标识符，长命令独立成块。过程说明与最终回答减少重复，同时保留重要风险、验证限制和未完成事项。这些输出规则参考 [OpenAI Codex 公开模型指引](https://github.com/openai/codex/blob/afe555b9d3e95b4f58b247212565070f1555bc5d/codex-rs/models-manager/models.json)，并适配 Callum 的通用任务与客户端展示范围。

随附服务还包括配置目录分页、离线准备锁恢复和 Unix 进程组公共收尾。`provider.list`、`model.list` 改为 `{items,has_more,next_after_id}`，默认 100 项、最多 200 项并按源数据及编码字节限制分页；桌面设置和概览读取完整目录，配套累计预算为 16 MiB，拒绝旧数组协议。准备程序使用固定普通锁文件，强制退出由系统释放锁；旧同名目录保留且明确失败。SQLite 实例锁共用同一锁原语。命令与 MCP 共用 macOS 已退出组的 EPERM 消失确认，Windows Job 行为不变。MCP 路径未复现同一偶发问题，此次统一不等于 MCP 根因已证实。数据库结构仍为版本 `8`，没有新增数据迁移。完整资源的校验使用独立预算：Windows 为 120 秒，其他平台为 30 秒，资源锁和正式服务共用该规则；随后数据库等初始化保留独立 10 秒。正式服务握手在 Windows 为 135 秒，其他平台为 45 秒；资源校验 RPC 分别为 125 秒、35 秒。校验超时提供脱敏的明确提示，取消和完整性校验继续生效。

当前随附程序已同步后端架构审查修复：自动审核使用已生效用户引导并排除恢复摘要来源；MCP 配置使用独立快照；附件操作按执行隔离，附件输入错误返回 `1013 / attachment_unavailable`；持久化标识统一校验标准 UUIDv7。数据库结构版本仍为 `8`。会话通知职责与沙箱公共规则调整保持现有请求和通知格式。恢复运行内压缩检查点时，摘要保留在上下文前缀，真实用户引导独立恢复；后续压缩保持工具调用与结果配对，不重放已完成操作。macOS 主进程退出后的进程组终止若返回 EPERM，仅用信号 0 有界确认组已消失，仍存在或无法确认时保留失败；真实清理失败提供脱敏的阶段与系统错误码。

主对话、技能目录和补充提问选用 [OpenAI 上游模型指引](https://github.com/openai/codex/blob/59ac39addbbcd3499319c805a916846ca8ac5fef/codex-rs/models-manager/models.json#L76) 的对应段落。主对话使用 Callum 身份，操作前说明在助理正文中发送，审批由服务端校验。技能经 `read_file` 读取 `SKILL.md`，补充提问沿用单问题与字符串选项。主对话模型请求携带该次执行的审批与沙箱设置快照和工作区路径信息，Token 预览使用同一套组装逻辑。手动压缩、自动压缩和运行内检查点要求模型输出简体中文的 UTF-8 纯文本交接摘要。摘要提示主体取自 [OpenAI 上游交接提示](https://github.com/openai/codex/blob/59ac39addbbcd3499319c805a916846ca8ac5fef/codex-rs/prompts/templates/compact/prompt.md)，Copyright 2025 OpenAI，采用 Apache-2.0 许可。

技能资源位于客户端 `resources/skills/.system/`，安装到 `DataDir/skills/.system/`。用户技能平铺且优先；旧随附内容完整匹配才备份迁移，用户改动保留。文档、表格、演示文稿及 PDF 指引通过 `publish_artifact` 交付本地会话附件。需要云端导入时交付可供用户导入的本地文件。运行时从实际数据目录的 `runtimes/{python,node,git,native}` 执行，版本及平台仅在清单中。`resource-lock` 与服务共用实例锁，不打开业务数据库，并提供只读的 `runtime.validate` 完整校验。附件另存按消息版本读取不超过 1 MiB 的分片，每片返回原件 SHA-256。

这组随附服务提供 `skills.list`，供客户端 `/` 菜单使用与 Agent 相同的技能目录。发送和重发支持独立的 `skill` 内容块，校验当前已安装的名称和入口；正文独立保存，模型上下文通过 `$技能名` 及定位元数据恢复引用。

四个平台均随附 LibreOffice、Poppler 和图像转换工具，位于 `native/`。macOS ARM64 的 `26.1111.10934-flat` 还提供 Artifact Tool 2.8.148。Intel Mac 和两个 Windows 平台的 `26.1111.10934-native` 提供 Word、PDF 脚本所需的 Python 库，原生转换仍需目标环境验收。详见 [技能资源与安装](../../docs/development.md#技能资源与安装)。

本次随附服务接受 `--runtime-dir`。客户端在资源锁内安装后传入实际 `DataDir/runtimes/`，固定 Python 3.12.14、Node 26.13.0 与 Git 2.56.1（Windows 为 2.56.1.windows.1）；资源清单及全部内容由 Go 校验，命令执行继续使用既有审批和沙箱。内置运行时的 `run_command` 定义版本为 `9`：模型每轮收到直接调用 `python3`/`node`/`git` 的示例及实际内置入口，不必由用户重复提醒。多个独立操作分别调用工具，目录查看优先使用 `list_directory`；不为打印分隔标题或串联独立命令构造 Shell 脚本。确需管道、重定向或条件控制时使用非登录 Shell，并引用 Python、Node、Git 的内置绝对路径。对仅包装普通程序或串联独立调用的 sh/bash -c 增加执行前拒绝，并返回字段级错误。完整模型响应中的坏参数 JSON 会使本轮整批工具不执行，再带服务端反馈重新生成；原响应与 usage 保留，相同坏参数无进展时明确结束。取消和其他错误不走此纠正路径。此功能不变更数据库结构，也不提供运行期下载或版本切换。完整上游归档由独立依赖包恢复到 `resources/runtimes/archives/`，仓库保留 `resources/runtimes/unpacked/README.md` 以维持目录结构，其余运行时资源不入 Git；依赖包已发布于 [GitHub Releases](https://github.com/xiaoyu98628/callum-desktop/releases/tag/runtimes-2026.11.30)，开发命令不自动下载；本次 Go 服务同步不修改运行依赖包。开发、构建和测试前由随附程序的 `prepare-runtimes` 子命令严格离线解压，不依赖 Go 源码或本机 Go；该子命令不打开业务数据库。来源、依赖包校验值及恢复步骤见 [运行时资源准备](../../docs/development.md#内置-pythonnodegit-资源)。

单项工具参数超过 16 KiB 时保留明确的工具名和已接收字节数，流式读取及时关闭；确认整批尚未执行且没有取消、传输或保存错误后，反馈模型拆分小补丁或使用脚本生成大文件。相同超限参数无进展时结束，不执行部分批次。`apply_patch` 定义版本为 `2`，同步提示单次参数容量；不提高资源边界、不重放已完成操作。

当前随附程序使用数据库结构版本 `8`，新库按纯文本摘要约束初始化。仍要求 JSON 摘要的旧库在启动时会被拒绝，原库数据保留。桌面联调使用 `CALLUM_USER_DATA_DIR` 指向新的独立数据目录。符合当前摘要约束的版本 `1` 至 `4` 和版本 `6` 会在启动实例锁保护下事务升级，保留原有项目、目录、会话、消息、步骤、审批、索引和触发器；结构升级失败回滚；旧 API Key 在系统凭据库可用后按事务加密，失败阻止启动并保留重试状态。外键设置在返回前恢复，其他不兼容结构明确拒绝打开。版本 `5` 的旧队列表会被拒绝，原数据库文件保留。版本 `7` 校验后只更新版本标记，保留已有表、设置、范围和凭据。旧随附程序不支持打开已升级的数据库，避免旧程序重写 MCP 配置时丢失权限范围。升级实现与失败处理由后端维护。

随附服务为后续消息提供持久队列、附件保管和当前执行引导。支持 `conversation.continue` 显式继续最新停止或中断的任务，恢复原需求和已经保存的工具结果。继续原执行时，待核实的同一内置命令须重新确认，原执行的拒绝决定继续生效。审批仍绑定本次实际命令快照。版本 `6` 的 `conversation_followups` 增加取出编辑的草稿状态。常规偏好保存到 `app_settings` 的 `general` 组。

随附服务提供本地 stdio 和远程 Streamable HTTP MCP。MCP 设置位于 `app_settings` 的 `mcp` 组，访问令牌及加密环境变量保存在 `mcp_credentials` 表。本机 Go 服务接收 OAuth 授权回调、换取并刷新令牌，桌面端打开系统浏览器并展示授权状态。远程 OAuth 可通过 JSON 的 `scope` 字段限制授权和刷新使用的权限。同一连接身份的旧客户端更新省略该字段时，服务保留原范围。新版客户端可明确恢复自动发现。浏览器回调页在凭据保存后显示授权结果，加载时清理地址栏中的回调参数。工具选择和逐次审批沿用服务端权限校验。

| 接入能力     | 随附程序基线与客户端约束                                                                                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 项目目录     | `workspace.update` 接受完整目录列表和原目录快照，支持无目录项目、目录增删及主要目录切换；冲突、活动执行或原快照变化时拒绝保存，磁盘文件不移动或删除                                            |
| 执行权限     | 支持用户审核、AI 审核和显式完全访问；macOS 使用 Seatbelt，Windows 使用 AppContainer。Windows x64 本次更新及定向原生通过项见上文；其他三平台保留此前程序，任意外部工具及 ARM64 实机行为仍需验收 |
| 历史与凭据   | `conversation.history` 同页返回完整执行及消息，包含独立手动压缩；API Key 使用 AES-GCM，系统凭据库持有主密钥，无明文回退                                                                        |
| 独立推理     | `reasoning.delta` 与统一 `output.reasoning` 和回答正文分开。桌面端通过 `step.data` 的 `reasoning` 字段分段读取思考正文，无须读取整个供应商响应。                                               |
| 长任务与恢复 | 支持完整工具批次自动压缩、摘要来源及检查点恢复。保留原始轨迹，恢复不重放工具操作。摘要与正文按各自模型请求期限等待响应，摘要超时提示保留历史。                                                 |
| 上下文统计   | 支持 `conversation.context_usage` 只读查询与 `conversation.context_usage.updated` 通知；草稿仅参与估算，不调用模型或持久化，实际输入与估算分别提供                                             |
| 协议接口     | 消息历史统一使用 `conversation.history`；`conversation.messages` 已移除并返回 `-32601`，现有事件字段及步骤的 `context_message`、`reasoning`、`operation` 保持原有格式                          |

四平台程序支持托管图片、保留原图重发、按消息索引预览和草稿图片用量估算。会话图片保存在数据目录的 `attachments/` 下。

图片输入由用户选择的 `models.model_type` 包含 `image` 启用，`models.capabilities.image_input` 只记录模型拥有的能力；未选中图片类型时不启用图片发送，普通文件选择和发送仍可用。客户端“输入类型”多选组固定保留文本，图片可选，保存时保留能力对象和未展示的其他类型。启动时保留既有模型选择。

Go 的模块拆分、GORM 查询、压缩算法、审批判定及 ACL 回收细节由后端仓库 `docs/architecture.md`、`docs/storage.md`、`docs/context-compaction.md`、`docs/tools-and-approvals.md` 和 `docs/design/conversations.md` 维护；请求及通知以其 `docs/jsonrpc.md` 为准。客户端接入与平台验收边界见 [Go 服务接入](../../docs/backend-integration.md#联调与验证边界)。

## 打包资源约定

当前仓库只有 electron-vite 的源码构建流程，尚未配置安装包打包工具。放入本目录不等于已经纳入安装包；`npm run build` 不会自动复制此程序。

后续配置打包时，需要明确执行以下资源映射：

- 目标目录为 `darwin-arm64`、`darwin-x64`、`win32-x64` 或 `win32-arm64`，只选择与客户端匹配的原生架构。
- 把 `resources/backend/<平台>/` 复制到应用资源目录 `backend/<平台>/`，macOS 保留可执行权限。
- 服务程序位于 ASAR 外；macOS 例子为 `Callum.app/Contents/Resources/backend/darwin-x64/callum`。
- 将已经离线准备的 `resources/runtimes/unpacked/<平台>/` 完整复制到 ASAR 外的同名 `runtimes/unpacked/<平台>/`，保留标准库、配套资源、许可证和 `manifest.json`，内容须与清单一致。
- 把 `resources/skills/` 复制到应用资源目录 `skills/`，保留技能正文、脚本和必要参考资料；初始化时由客户端安装到服务实际数据目录，不能用资源升级覆盖用户技能。
- 同时完整复制 `resources/runtimes/licenses/` 到资源目录 `runtimes/licenses/`，保留公共许可证正文和第三方声明。
- 发布主进程通过 `process.resourcesPath` 定位资源，不依赖源码目录或当前工作目录。终端用户无需访问归档来源，也不在启动时解压。

以上是后续打包配置必须落实的约定，目前尚未配置或验证安装包资源复制。主进程已接入此目录中程序的启动和 stdio 通信：开发及本地构建预览基于应用构建位置解析仓库资源，发布程序基于 `process.resourcesPath` 定位。启动时显式传入家目录下 `~/.callum` 的绝对路径作为服务数据目录；设置 `CALLUM_USER_DATA_DIR` 隔离配置时改用 `<隔离目录>/backend`，不访问默认目录。旧的 `userData/backend` 不自动迁移或删除。运行客户端不依赖 Go 源码仓库或本机 Go 环境。

本目录是主进程需要的独立程序资源，不是渲染界面的 `public` 目录。当前渲染界面根目录为 `src/renderer`，其默认公共目录为 `src/renderer/public`。

关于可执行程序在 ASAR 外分发的原因，参见 [electron-vite 分发说明](https://electron-vite.org/guide/distribution)。
