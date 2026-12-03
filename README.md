# Callum Desktop

Callum 的 Electron 桌面客户端，使用 TypeScript、Vue 3 和 shadcn-vue。
客户端由主进程管理 Go 服务，通过 stdio JSON-RPC 使用对话、模型及工具能力。设置中可管理本地 stdio 和远程 Streamable HTTP MCP 服务。

## 功能概览

- 项目与独立对话管理，支持置顶、归档恢复、重命名及删除。
- 项目源目录增删和主要目录切换，供应商与模型配置，API Key 加密存储。
- 历史消息、流式回答、Markdown、独立推理展示、编辑重发和停止生成。
- 工具过程、审批、补充输入、上下文用量及手动压缩。
- 固定版本 Python 3.12.14、Node 26.13.0、Git 2.56.1 资源，由 Go 服务在既有权限与沙箱下执行。
- 外观设置、键盘操作及受限桌面通信。

对话支持图片及普通文件附件、历史展示、编辑重发和交付文件另存。图片按模型所选输入类型启用；普通文件由 Agent 通过技能与命令按需读取。客户端携带 `resources/skills/.system/`，把自带技能安装到 `~/.callum/skills/.system/`，用户技能平铺在 `~/.callum/skills/<技能名>/`，同名用户技能优先。运行时安装到 `~/.callum/runtimes/{git,python,node,native}`，无版本或平台层级；指定数据根目录时同步改变。Go 不内嵌技能或 Office 解析实现。四个平台随附原生文档工具，技能依赖和原生验收状态见 [桌面端开发](docs/development.md#技能资源与安装)。侧栏支持在「最近」和项目之间双向拖动已有对话。

- 运行中支持后续消息排队、引导和单条切换快捷键，默认方式在常规设置中保存。

## 快速启动

开发环境支持 **Node.js 26.13.x**、npm **11.20.0**，Node.js 由 nvm 管理；`.nvmrc` 保留 **26.13.0** 作为环境基准，同一 `26.13` 系列的补丁版本可直接安装依赖。
从仓库根目录执行：

```bash
nvm use
npm ci
```

首次克隆后，需要取得维护者提供的 `callum-runtimes-2026.11.30.zip`，校验并直接解压到 `resources/runtimes/`。仓库仅跟踪其中的 `unpacked/README.md` 以保留目录结构，其余运行时资源由 Git 忽略，依赖包的校验值、恢复命令及维护方式见 [运行时资源准备](docs/development.md#内置-pythonnodegit-资源)。依赖包已发布于 [GitHub Releases](https://github.com/xiaoyu98628/callum-desktop/releases/tag/runtimes-2026.11.30)，开发命令不会自动下载依赖包。

当前保留 AppContainer 和官方 Node，本次后端同步不构建补丁版 Node，也不更换运行时资源包。Node 子进程管道仍有兼容限制；已有[补丁构建与打包流程](docs/development.md#windows-x64-node-的-appcontainer-补丁)保留供后续选择，不代表补丁产物已经生成或接入。

恢复后，`dev`、`build`、`test` 前自动使用随附 Go 程序离线解压当前平台资源，不需要访问上游下载地址或安装 Go。终端用户使用随附的 Python、Node 和 Git，无需另外安装 Python/Node/Git。

```bash
npm run dev
```

开发服务器监听 `127.0.0.1:5173`。安装和首次获取 Electron 需要网络访问。
随附服务及运行时覆盖 macOS Intel x64、Apple Silicon ARM64，以及 Windows x64、ARM64，均使用匹配的原生架构。
macOS ARM64 桌面已有验证；本次 Windows x64 随附后端包含图片身份检查、新目录补丁和 Git 仓库发现边界修复。后端工作区完整非竞态 Go 回归、真实 Git 与 DOCX/XLSX/PPTX 附件主链路的定向原生验证通过，保留 AppContainer 和审批。Windows 桌面类型检查、lint、构建和基础 Electron 页面验证通过，客户端完整测试仍有 6 项失败。Node 子进程管道仍有兼容缺口，完整运行时 ACL 处理有明显开销，竞态检查尚未完成。macOS Intel 与 Windows ARM64 尚待实机验收。通过项和限制见 [联调与验证边界](docs/backend-integration.md#联调与验证边界)。
Windows 开发、下载重试及隔离启动方式见 [桌面端开发](docs/development.md)。

## 文档导航

| 文档                                        | 内容                                             |
| ------------------------------------------- | ------------------------------------------------ |
| [桌面端开发](docs/development.md)           | 环境安装、工程结构、开发命令、数据目录与依赖审计 |
| [功能与交互](docs/features.md)              | 导航、项目、对话、模型设置、权限及过程展示       |
| [桌面端架构](docs/architecture.md)          | Electron 进程、IPC、Vue 状态、组件及资源所有权   |
| [Go 服务接入](docs/backend-integration.md)  | 子进程、stdio、数据路径、业务适配及联调边界      |
| [服务程序资源](resources/backend/README.md) | 程序来源、平台、哈希、兼容基线及资源映射         |
| [第三方说明](THIRD_PARTY_NOTICES.md)        | 组件源码与依赖许可说明                           |

Go 后端的实现和协议由独立的 `callum` 仓库维护，文档对应关系见 [Go 服务接入](docs/backend-integration.md#文档归属与核对依据)。

## 协作

开发前阅读 [AGENTS.md](AGENTS.md)。技术栈、业务范围和发布行为分别确认；完成状态以实际代码及验证结果为准。
