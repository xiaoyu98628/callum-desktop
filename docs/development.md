# 桌面端开发

本文包含环境、工程结构、开发检查、数据隔离和依赖审计记录。所有命令均从仓库根目录执行；界面行为见 [功能与交互](features.md)，进程架构见 [桌面端架构](architecture.md)，Go 接入见 [接入约定](backend-integration.md)。

## 环境与启动

- Node.js **26.13.x**，由 nvm 管理；`.nvmrc` 的环境基准为 **26.13.0**；npm **11.20.0**。
- 随附 Go 程序及 Python/Node/Git 归档覆盖 macOS Intel x64、Apple Silicon ARM64，以及 Windows x64、ARM64；服务与客户端使用相同架构。macOS ARM64 已有实际调用验证；Windows x64 已完成命令、Python、XLSX 附件及针对性页面验证。Node 子进程管道、Git 辅助程序和完整回归仍有缺口，macOS Intel 与 Windows ARM64 尚待实机验收；详见 [联调与验证边界](backend-integration.md#联调与验证边界)。
- 安装依赖需要访问 npm 注册表；首次启动或主动安装 Electron 二进制时需要访问其下载服务。

首次克隆后需要取得维护者提供的依赖包，校验并解压到 `resources/runtimes/`；仓库仅保留其中的 `unpacked/README.md` 以维持目录结构，其余运行时资源不入 Git。恢复后，`npm run dev`、`npm run build` 和 `npm test` 的前置步骤使用本地归档离线准备当前平台运行时。依赖包已发布于 GitHub Releases，开发命令不自动下载。资源布局和恢复步骤见 [内置 Python/Node/Git 资源](#内置-pythonnodegit-资源)。

```bash
nvm use
npm ci
npm run dev
```

`npm run dev` 同时构建主进程和 preload，启动 Vue 开发服务器及 Electron 窗口。主进程和 preload 开启文件监听，界面使用热更新。开发服务器固定监听 `127.0.0.1:5173`，端口占用时明确失败，避免误连其他服务。

Electron 二进制默认在首次启动时下载。若 GitHub 下载失败，可按 [Electron 官方安装说明](https://www.electronjs.org/docs/latest/tutorial/installation) 单次使用镜像重试，不需要修改全局 npm 设置：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npx install-electron --no
```

该写法适用于 macOS/Linux，并保留 Electron 包内的校验和验证。Windows PowerShell 可在 `npm ci` 成功后，仅为本次锁定版本的安装使用镜像，并恢复原环境变量：

```powershell
$callumPreviousElectronMirror = $env:ELECTRON_MIRROR
try {
  $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
  node .\node_modules\electron\install.js
} finally {
  $env:ELECTRON_MIRROR = $callumPreviousElectronMirror
}
```

本次 Windows x64 验证中，GitHub 下载未收到数据，使用该镜像后完成锁定的 Electron 45.2.2 下载及包内 SHA-256 校验；未改变全局 npm 或代理配置。

`.nvmrc` 固定可复现的 Node.js 环境基准，`package.json` 和锁文件允许同一 `26.13` 系列的补丁版本；保留 `engine-strict=true`，其他次版本或主版本仍会被拒绝。已使用 `26.13.1` 的环境可直接执行 `npm ci`，无需切换系统 Node.js。Electron 内置的 Node.js 随 Electron 管理，与本机开发环境分别管理；随附工具运行时中的 Node.js 仍固定为资源清单声明的版本。

Windows PowerShell 使用 nvm-windows 时，应显式传入版本，例如 `nvm use 26.13.0`。安装依赖后再执行 `npm run dev`；若提示找不到 `electron-vite`，先确认 `npm ci` 成功完成，并且安装包含开发依赖（`npm ci --include=dev`）。不要通过全局安装 `electron-vite` 替代项目锁定的开发工具。

## 工程结构

```text
resources/
  backend/
    darwin-arm64/callum          macOS Apple Silicon 服务
    darwin-x64/callum            macOS Intel 服务
    win32-x64/callum.exe         Windows x64 服务
    win32-arm64/callum.exe       Windows ARM64 服务
  runtimes/                     独立依赖包恢复目录（仅跟踪 unpacked/README.md）
    sources.json                固定版本、来源和归档校验值
    archives/                   四平台完整上游归档
    licenses/                   公共许可证及第三方声明
    unpacked/                   离线生成的完整运行时及清单
    callum-runtimes-2026.11.30.zip 本地依赖包产物
scripts/
  prepare-runtimes.ts            调用随附服务离线准备资源
src/
  main/
    index.ts                    应用入口和启动失败处理
    application.ts              装配应用级资源与窗口生命周期
    backend/                    Go 进程、stdio 请求与业务数据适配
    windows/                    窗口创建和导航限制
    ipc/                        IPC 接入、来源验证与结果构造
    security/                   本地协议、资源路径和 CSP
  preload/
    index.ts                    通过 contextBridge 暴露 DesktopApi
  renderer/
    main.ts                     Vue 入口
    app/                        根组件和页面装配
    components/layout/          应用外壳、工作内容侧栏与统一设置入口
    components/ui/              按需引入的 shadcn-vue 组件源码
    features/                   按功能组织的页面和状态
      conversation/             对话界面、草稿、模型选择和 Markdown 排版
      settings/                 设置页面与分类装配
      models/                   供应商、模型列表和配置表单
      appearance/               外观设置内容及全局主题生命周期
    lib/                        桌面桥接入口等界面基础能力
    styles/                     Tailwind 和主题变量
  shared/                       不依赖运行环境的契约与校验
tests/
  unit/                         来源策略、资源边界与通信数据测试
  e2e/                          真实 Electron 应用验证
docs/
  architecture.md               桌面进程、界面状态与资源所有权
  backend-integration.md        Go 子进程、stdio 与业务接入约定
  development.md                环境、工程结构、开发检查与数据隔离
  features.md                   导航、项目、对话与模型设置交互
```

界面调用链是 **Vue → DesktopApi → preload → IPC handler → Go 服务适配层 → stdio JSON-RPC**。共享模块不反向依赖任何进程，界面不直接访问 Node.js 或 Electron。

完整说明见 [架构文档](architecture.md)。

## 开发与检查命令

| 命令                       | 用途                                     |
| -------------------------- | ---------------------------------------- |
| `npm run prepare:runtimes` | 从已恢复的本地归档离线准备当前平台运行时 |
| `npm run dev`              | 开发模式，启动 Electron 和热更新         |
| `npm run typecheck`        | 分别检查主进程、测试和 Vue 界面          |
| `npm run lint`             | 代码规范及跨进程导入边界检查             |
| `npm test`                 | 使用 Node.js 内置测试运行器执行单元测试  |
| `npm run format:check`     | 检查格式，不修改文件                     |
| `npm run format`           | 格式化文件，会修改源码和文档             |
| `npm run check`            | 类型、规范、单元测试和格式检查           |
| `npm run build`            | 类型检查并构建三个进程的产物             |
| `npm start`                | 用 Electron 打开已有构建产物             |
| `npm run test:e2e`         | 构建并在真实 Electron 中验证桌面行为     |

生产构建输出到 `out/main`、`out/preload`、`out/renderer`。`npm run build` 不生成安装包；安装格式、签名和分发方式在发布需求确定后配置。

Windows 开发环境使用 Node.js 26.13.x x64，在 PowerShell 中执行本页的 `npm ci`、`npm run dev`，或执行 `npm run build` 后运行 `npm start`。Go 程序的平台选择与路径见 [Go 服务接入](backend-integration.md#程序与数据路径)，程序来源、哈希及安装资源映射见 [服务程序资源](../resources/backend/README.md)。四个平台的服务已从当前后端工作区统一构建并同步到资源目录。Windows x64 既有命令与附件主链路及针对性页面验证通过；本次 ACL 回收优化尚待 Windows 原生回归与耗时测量，macOS Intel 和 Windows ARM64 尚待实机验收，兼容性和完整回归缺口不能由构建结果代替。

本次 Go 程序同步后的 macOS ARM64 检查已通过，包含使用新服务的完整测试；具体数量、跳过项和未执行的目标平台验证见 [联调与验证边界](backend-integration.md#联调与验证边界)。此次只更新 Go 服务程序，运行依赖归档与来源清单保持原内容，不重新生成依赖包。

Electron 测试直接使用项目中的 Electron，不需要另外下载 Playwright 浏览器。测试会创建独立临时用户目录，并在退出后清理；截图和失败产物保存在忽略的 `.artifacts/` 下。

`npm test` 按测试文件依次执行。多个集成测试会启动真实 Go 服务并完整校验随附依赖，避免并发启动争抢磁盘与 CPU 而触发生产启动时限；每个文件内部的并发、隔离与生命周期断言继续执行。

Electron 端到端测试默认设置 `CALLUM_TEST_BACKGROUND=1`，在隔离数据目录中保持窗口隐藏，不主动聚焦；macOS 同时隐藏测试应用的 Dock 图标。该开关只在非打包应用且显式提供 `CALLUM_USER_DATA_DIR` 时生效。后台测试禁用渲染进程后台节流以验证流式更新，不更改正常启动行为。

## 内置 Python/Node/Git 资源

四个平台 `darwin-arm64`、`darwin-x64`、`win32-x64`、`win32-arm64` 均固定 Python 3.12.14、Node 26.13.0 与 Git 2.56.1（Windows 为 2.56.1.windows.1）。macOS ARM64 Python 来自用户指定技能运行时，含已验证的第三方依赖；其他三个平台使用 Astral `python-build-standalone` 的 `20260929 install_only_stripped`，配套固定 cp312 wheel。Node 和 Git 的完整发行内容保留。裸命令与技能查询共用同一套解释器，不再维护独立 Office Python。

`resources/runtimes/archives/` 持有十二份基础完整归档、固定 wheel 和技能依赖分片。`sources.json` 记录版本、架构、来源、归档文件名、SHA-256 和入口。仓库仅跟踪 `resources/runtimes/unpacked/README.md`，使新克隆保留运行时目录结构；其余运行时资源由 Git 忽略，不使用 Git LFS；归档、清单和许可证由同一个依赖包恢复。格式检查与 ESLint 忽略归档、解压内容和保留来源风格的技能资源。

### 依赖包恢复

当前依赖包为 `callum-runtimes-2026.11.30.zip`，已发布于 [GitHub Releases](https://github.com/xiaoyu98628/callum-desktop/releases/tag/runtimes-2026.11.30)。取得依赖包后，以本文记录的 SHA-256 校验文件；不要使用未固定版本的 `latest` 地址替代资源版本。ZIP 根目录直接包含以下内容，没有额外的 `runtimes/` 层级：

```text
archives/              全部 69 个原始归档
licenses/              公共许可证及第三方声明
sources.json           固定来源及逐项 SHA-256
unpacked/README.md     离线生成结果说明
```

依赖包不包含可重新生成的平台解压目录、旧备份、准备锁文件及 ZIP 自身。归档保留原始字节；外层 ZIP 采用存储模式，避免重复压缩已有的压缩文件。当前依赖包共 77 个文件，大小为 **1,686,113,549 字节**（约 1.570 GiB），SHA-256 为：

```text
6a5c03b139972a8ced3982122dd82136c13b961f2a9ce83eba57441be0e83d4e
```

在 macOS 上，将 ZIP 保存到 `resources/runtimes/`，从客户端仓库根目录执行：

```sh
shasum -a 256 resources/runtimes/callum-runtimes-2026.11.30.zip
unzip -n resources/runtimes/callum-runtimes-2026.11.30.zip -d resources/runtimes
npm run prepare:runtimes
```

Windows PowerShell 的对应命令为：

```powershell
Get-FileHash -Algorithm SHA256 .\resources\runtimes\callum-runtimes-2026.11.30.zip
Expand-Archive -LiteralPath .\resources\runtimes\callum-runtimes-2026.11.30.zip -DestinationPath .\resources\runtimes
npm run prepare:runtimes
```

先核对哈希再解压。已有文件时不要强制覆盖或合并不同版本；应在独立目录校验新资源，关闭相关服务后备份并替换。恢复结果必须直接是 `resources/runtimes/archives/`、`resources/runtimes/sources.json` 等路径。仅有源码不能离线生成缺失的归档。

该目录保留 `unpacked/README.md` 的 Git 跟踪，其余原有 76 个文件停止跟踪，全部本地文件和目录保留。取消跟踪不会清除已有提交中的归档；Git 历史瘦身及远端更新需要单独处理，当前没有改写历史或推送。

### 离线准备与维护

正常开发无需 Go 源码或本机 Go。以下命令通过当前平台随附 `callum prepare-runtimes` 校验本地归档并解压：

```sh
npm run prepare:runtimes
npm run prepare:runtimes -- --all
```

第一条只准备当前平台，第二条准备全部四个平台。`npm run dev`、`npm run build`、`npm test` 均自动执行当前平台准备。归档缺失或校验失败直接报错，不访问 GitHub 或 Node 下载地址。随附服务的准备子命令只允许离线操作，不打开数据库或启动 stdio 服务。该离线约定针对内置运行时；`npm ci` 和首次获取 Electron 仍需各自的下载服务。

来源与生成清单格式为 `3`，该编号只用于格式校验，不加入目录。资源固定放在 `unpacked/<平台>/`。已有旧格式缓存时准备命令会拒绝覆盖，应先在新输出目录校验资源，再关闭服务、备份并替换原缓存。

准备结果位于 `resources/runtimes/unpacked/<平台>/`，包含 Python、Node、Git 及完整性清单 `manifest.json`。解压在隔离暂存目录进行，拒绝越界路径、硬链接和特殊文件，校验全部成功后才激活平台目录。每次准备都会验证归档及已有解压内容；重复执行不替换有效目录，损坏或版本不符拒绝覆盖。更新资源时应在新输出目录完成核验，并在服务关闭后替换生成目录，不能修改共享运行时安装第三方依赖。

Git 包保留 HTTPS、模板、Git LFS、Git Credential Manager、Windows 的 DLL/shell/ssh 及许可证。Dugite 面向脚本调用，未提供 Perl/Tcl GUI 和 SVN 功能；不承诺完整 Git 安装器的所有可选工具。四份 Git 归档共约 212 MiB，各自小于 100 MiB。

v9 命令指引及执行前校验要求单个命令直接传参数数组，多个独立操作分别调用工具，目录查看优先用 `list_directory`；确需管道、重定向等 Shell 语法时使用非登录 Shell 与内置程序的绝对路径。模型默认直接调用 `git`，Go 固定内置入口与配套资源环境，不依赖用户安装 Git。非交互认证不可用时明确失败，不弹登录窗口；不修改用户全局配置。`status` 禁用可选索引刷新，`.git` 写入和网络访问继续按后端审批与沙箱处理。设置中不提供 Git 版本切换。简单 sh/bash 包装在执行前以字段错误拒绝；坏参数 JSON 的整批调用不执行，由 Go 保留审计并请求模型纠正，重复同一错误无进展时终止。该恢复不重放已完成操作，也不替代审批。

维护者需要升级归档时，从 Go 服务源码仓库运行：

```sh
go run -mod=readonly ./cmd/prepare-runtimes \
  --sources /absolute/path/callum-desktop/resources/runtimes/sources.json \
  --output /absolute/path/new-runtime-output \
  --cache /absolute/path/callum-desktop/resources/runtimes/archives \
  --download
```

只有此独立维护命令显式传入 `--download` 才允许获取缺失归档；正常开发命令和应用启动不使用该选项。新归档及来源清单应一同核验，重新生成固定版本依赖包，并同步本文及快速启动中的包名与校验值；发布新的资源版本，不覆盖已被使用的版本。已有归档校验失败不会被自动覆盖。

主进程先启动 `callum resource-lock --data-dir <数据根目录>` 取得与正式服务相同的实例锁；此模式提供就绪、关闭和只读完整性校验，不打开业务数据库。客户端在资源锁内通过 `runtime.validate` 验证复用目录或待激活的暂存目录，校验与正式服务一致。切换前原子写入安装记录并保留旧目录，激活完成才回收备份。截断的旧安装记录保存在数据目录便于核对。释放锁后，再以 `<数据根目录>/runtimes/` 作为 `--runtime-dir` 启动正式服务。安装目录仅包含 `git/`、`python/`、`node/`、`native/` 和 `manifest.json`；版本及平台信息留在清单内。服务运行期不下载、解压或升级资源，设置不提供多版本切换。

`npm run build` 不生成安装包。后续打包必须将目标 `backend/<平台>/` 与已经解压的 `runtimes/unpacked/<平台>/` 完整放入 ASAR 外同名目录；同时将 `resources/runtimes/licenses/` 复制到资源目录 `runtimes/licenses/`，保留公共许可证及第三方声明。依赖包恢复不等于已验证安装包复制。

macOS ARM64 的真实解释器及完整客户端调用链已有验证。Windows x64 本次已原生验证 Python、Node 主进程及继承标准流的子进程、Git 版本查询和 XLSX 附件主链路；Node 默认捕获输出的管道与 Git HTTPS 辅助程序仍有兼容问题，不能宣称完整 Git 功能已验收。macOS Intel 和 Windows ARM64 的资源校验与交叉构建不能替代实机验收；Windows 原生转换工具的验证边界仍按下文单独记录。

运行时安装使用私有暂存目录和安装恢复记录 `.runtimes-install.json`。Electron 检查复制路径、文件大小、类型、链接和权限，将随附清单的 SHA-256 传给 Go。资源锁校验自己实际读取的清单及目录内的全部文件，允许一次读回完成内容校验。旧目录在激活前保留。中断恢复使用安装记录中的清单摘要，仅处理已登记的自有目录。取消等待复制工作者与清理完成后才释放实例锁。正式服务启动时仍独立校验全部实际内容。

本次仅更新 Windows x64 随附 Go 程序，其他平台程序及 Python/Node/Git 运行时资源包保留原内容。当前后端工作区的完整非竞态 Go 回归通过：48 个含测试包通过，26 个包无测试；真实 Git 的 HTTPS/LFS、仓库发现、只读边界、本地 clone 与 Python 子进程，以及 DOCX/XLSX/PPTX 附件解析、追问和清理的定向原生验证通过，模型端点为本机模拟服务。程序来源、源码指纹和哈希见 [服务程序资源](../resources/backend/README.md)。Windows 竞态检查因缺少可用 C 编译器未完成，部分符号链接测试因创建权限不足跳过。

此前 Windows x64 的桌面类型检查、lint、构建和基础 Electron 页面接入通过。项目写入审批的原有 10 秒轮询断言超时，当时工具仍在执行；临时使用 90 秒断言等待配置后通过，测试主体用时 17.1 秒，受控测试文件未修改。完整运行时 ACL 处理仍有明显开销，不能承诺十秒内完成；本次桌面验证结果见 [联调与验证边界](backend-integration.md#联调与验证边界)。

### Windows x64 Node 的 AppContainer 补丁

本地构建说明位于 `scripts/patches/node-appcontainer.json`，固定 Node 26.13.0 源码、原 Windows x64 发行包、libuv 补丁与修改前后的源文件 SHA-256。补丁仅回移 [libuv 官方 AppContainer 管道修复](https://github.com/libuv/libuv/pull/5181) 的 `src/win/pipe.c` 变更，保留上游 Node 版本号；定制归档以 `callum-node-v26.13.0-appcontainer.1-win-x64.zip` 区分，不冒充官方原包。

当前交付保留 AppContainer 和官方 Node，不构建补丁版 Node，不安装相关编译工具，不迁移 MXC，也不更新现有 `sources.json` 或运行时资源包。同步捕获、异步双流与 fork IPC 的挂起问题继续保留，不能把 Go 后端更新描述为 Node 管道修复。下述已有构建、验证和打包脚本保留供后续选择，没有新增或触发 GitHub Actions，也没有生成补丁版 Node。Git 仓库发现和辅助程序问题由本次后端修复及定向验证处理。

Windows 构建需要 x64 的 64 位 PowerShell、Visual Studio 2022/2026 C++ 工具与 Windows 11 SDK、NASM 和系统 `tar.exe`，要求以 [Node 26.13.0 构建说明](https://github.com/nodejs/node/blob/v26.13.0/BUILDING.md#windows) 为准。Python、Git、Callum 服务及完整运行时默认使用已准备的 `resources/` 内容；脚本不自动安装工具，不修改全局 Node/nvm 或原运行时。工作与输出目录必须尚不存在，并位于同一卷：

```powershell
powershell.exe -NoProfile -File .\scripts\build-node-appcontainer.ps1 `
  -WorkDirectory C:\Temp\callum-node-build-2026.12.03 `
  -OutputDirectory C:\Temp\callum-node-verified-2026.12.03
```

脚本下载并核对固定源码与原发行包，应用补丁后检查源文件摘要，编译 release x64 Node，再通过真实 Callum 工具链运行同步输出捕获、异步 stdout/stderr 和 fork IPC。模型端点为本机受控 HTTP 服务，数据、工作区和运行时副本位于独立临时目录，不配置 API Key。验证使用系统沙箱，不自动放宽审批；进程结束和临时资源清理全部成功后才写通过报告。原缓存只读属性仅在自有临时副本上调整。已提交执行的验证若失败，会保留本次临时数据和恢复记录；按报错目录使用同一 Callum 服务启动恢复并正常关闭后，再处理该测试目录，不直接删除待核实的清理记录。成功输出目录包含：

```text
callum-node-v26.13.0-appcontainer.1-win-x64.zip
native-validation.json
build.json
```

候选归档保留官方 Windows Node 发行包中的 npm、许可证及目录结构，仅替换已验证的 `node.exe`。构建记录绑定源码、补丁、候选归档与原生报告的 SHA-256。Windows 构建脚本和原生运行结果需要在对应系统实际执行；macOS 可用同一验证脚本检查调用链，但生成的 `darwin` 报告不能用于 Windows 修复包。

取得上述原生验证产物后，可在当前 Mac ARM64 上组装完整依赖包，以下路径均为示例绝对路径：

```sh
/absolute/path/callum-desktop/resources/runtimes/unpacked/darwin-arm64/python/bin/python3 \
  /absolute/path/callum-desktop/scripts/package-runtimes.py \
  --resources /absolute/path/callum-desktop/resources/runtimes \
  --build /absolute/path/callum-node-verified-2026.12.03/build.json \
  --backend /absolute/path/callum-desktop/resources/backend/darwin-arm64/callum \
  --output /absolute/path/callum-runtimes-2026.12.03.zip
```

打包前校验 Windows x64 原生报告的三项通过记录与实际 Node 摘要，并拒绝把原始 Node、Mac 报告或过期的不匹配报告用于新包。所有平台在空目录中执行 Go 的离线准备与清单校验，通过后才发布 ZIP 和相邻的 `.zip.sha256` 校验文件，不覆盖同名文件。外层包只包含来源清单、引用归档、许可证、补丁构建记录及恢复说明，不含可重新生成的解压目录、工作目录或 ZIP 自身。Windows x64 Node 在新包的来源清单中改为已核验的本地归档，其他平台和组件保留原内容；输入资源目录始终不被修改。

新包生成后，使用实际输出的大小与摘要更新发布记录并发布新资源版本，保留原有 Releases。`npm test` 已包含打包边界测试；本地验证脚本的 macOS 通过结果不代表 Windows 原生验收或完整回归通过。

## 技能资源与安装

默认技能位于客户端 `resources/skills/.system/{documents,spreadsheets,presentations,pdf}`。技能脚本、参考资料和质量流程保留，副本中的 `callum.md` 说明本地宿主约定；用户指定的原始技能目录不修改。Go 只保留通用发现、读取与调用。

客户端在资源锁覆盖下把自带技能安装到 `<数据根目录>/skills/.system/`；用户技能平铺在 `skills/<技能名>/`，不覆盖或合并用户文件。系统技能更新前将旧目录移到 `skills/.system-backups/`；旧平铺技能只有完整匹配 `legacy-manifest.json` 的文件集合及哈希时才备份迁移到 `skills/.legacy-backups/`，有用户修改的目录原位保留。Go 特别扫描根目录的 `.system`，其余隐藏目录不扫描；用户技能按 YAML `name` 覆盖同名系统技能，删除覆盖后下一轮恢复系统技能。

四个平台的 `native/` 都提供 LibreOffice、Poppler、HEIF 和 JPEG XR 转换工具。macOS Intel 与两个 Windows 平台的依赖版本为 `26.1111.10934-native`，在原有解释器中增加 `pdf2image`、`pypdf`、`reportlab`、`charset-normalizer` 和 `numpy`。macOS ARM64 的 `26.1111.10934-flat` 还包括 Artifact Tool 2.8.148 和 `pdfplumber`。另外三个平台的 Excel、PowerPoint 可使用已有的 `openpyxl`、`python-pptx` 和随附 LibreOffice，依赖 Artifact Tool 的原有脚本仅在提供该库的运行时可用。上游归档及许可证见 [第三方声明](../THIRD_PARTY_NOTICES.md#随附原生技能工具)。

`load_workspace_dependencies` 返回与 `python3` 相同的解释器及实际 `bin_directory`。macOS 从 `native/` 下的入口执行。Windows 从 `native/native-executables.json` 查找 `.exe` 或 `.com` 的相对路径，并将 LibreOffice 用户配置显式放在本轮私有目录。Windows LibreOffice 随附 26.8.3 的程序、运行时库及配套资源，省去安装器的帮助、扩展和可选界面翻译。四个平台的离线资源均已校验，macOS Intel、Windows x64 和 ARM64 的原生转换及沙箱行为仍需在对应环境验收。

真实格式、原技能脚本、图片输入及交付副本检查：

```sh
node --test tests/unit/office-runtime.test.ts tests/unit/skill-assets.test.ts
```

这些测试使用临时数据和受控模型端点，不等于真实厂商模型自主选用技能的验收。普通文件卡片、编辑重发、历史重载、交付另存和跨轮读取由 Electron E2E 覆盖。安装包复制仍未配置；客户端资源是安装来源，实际命令从数据目录运行。

## 数据目录与通信边界

Go 服务在开发、本地构建预览和发布运行时默认使用家目录下的 **`~/.callum`**，主进程根据系统家目录计算绝对路径并通过 `--data-dir` 传入，不依赖 Shell 展开 `~`。对话、模型配置及相关业务数据保存在此处；可执行程序仍位于客户端资源／安装目录。

Electron 的缓存与外观偏好独立保存：开发及本地构建预览使用系统应用数据位置下的 `Callum Development` 目录，发布安装后的应用使用 Electron 对应的用户数据目录。

随附 Go 程序的数据库版本、保留数据升级及旧程序兼容限制见 [随附程序兼容说明](../resources/backend/README.md#随附程序兼容说明)。

开发或自动化验证需要隔离数据时，可以设置 **绝对路径** 的 `CALLUM_USER_DATA_DIR`。设置后，Electron 使用该目录，Go 服务使用其下的 `backend` 子目录，**不访问默认的 `~/.callum`**。应用按需要创建目录，不会自动删除；自动化测试负责创建及清理自己的目录。该隔离优先级在开发和发布运行时一致，新建服务数据目录权限为 `0700`，不改变已有目录权限。

```bash
CALLUM_USER_DATA_DIR=/absolute/path/to/isolated-profile npm run dev
```

上面的环境变量写法适用于 macOS/Linux；Windows PowerShell 使用 `$env:CALLUM_USER_DATA_DIR = 'C:\absolute\path\to\profile'` 后运行命令。

发布页面通过 `callum://app/` 加载，只服务构建后的界面资源。窗口启用沙箱与上下文隔离；IPC 校验所属窗口、主框架、页面来源和参数。新窗口、外部导航及页面权限默认拒绝。发布 CSP 不允许界面发起网络连接；对话通过主进程的专用适配层访问本地 Go 服务，模型网络请求由 Go 持有。消息解析 Worker 只允许加载同源构建资源，不放宽页面网络或脚本执行策略。

## 已知依赖审计项

2026-11-04 检查：`npm audit --omit=dev` 无报告项。完整审计仍报告开发工具链中的 [minimatch 中危公告](https://github.com/advisories/GHSA-g3hv-75wg-m249)，关联 14 个开发依赖包。组件生成 CLI 已从常驻依赖中移除；未使用强制修复或跨主版本覆盖来改变检查工具的依赖契约，后续应随兼容的上游修复评估更新。

## 系统凭据验证

非空 API Key 需要当前用户可用的系统凭据库；保存和迁移失败会显示错误，不回退明文。后端的加密及平台要求见 [Go 服务接入](backend-integration.md#模型配置适配)。macOS 原生钥匙串读写已用随机专用条目验证；Windows 和 Linux 的原生凭据读写仍需对应环境验证，交叉编译不代表原生验收。

Node / Electron 集成测试使用隔离临时目录。需要保存非空测试 API Key 的场景会创建该目录专属的系统主密钥，关闭服务后只删除该精确条目，不枚举、清理真实用户凭据。普通后端 Go 测试注入凭据替身。历史回归覆盖超过 200 轮的原执行读取、无消息压缩页、页边界和推理缓存容量；Electron 测试继续验证真实随附服务和桌面桥接。

## 准备锁与整改回归

随附服务离线准备资源时使用 `unpacked/.prepare-<target>.lock` 普通文件锁，固定文件保留，退出后由系统解锁。准备进程被强制终止后可重试，不应删除仍被持有的锁文件。旧版同名目录明确失败并原位保留，先确认没有旧准备进程再人工处理；未知遗留暂存目录不会自动删除。测试在临时资源目录验证强制退出和重试，不操作日常数据。

会话状态拆分为 `conversation-drafts`、`conversation-follow-ups`、`conversation-lists`；新增测试入口加入 `tsconfig.test.json` 的显式清单，保留严格与 composite 检查。完整回归使用 `npm run typecheck`、`npm run lint`、`npm test`、`npm run format:check` 和 `npm run test:e2e`。Electron 用随附服务验证 501 个模型的目录与概览分页，并覆盖草稿、管理、重载、取消、审批、提问及压缩恢复。主进程的故障订阅隔离另外通过受控异常及真实 Go 会话验证；不以交叉构建代替其他平台原生验收。

完整资源的隔离安装使用独立测试夹具预算，业务断言在实际启动结束后执行；启动失败用例保留失败状态并验证原因。Windows 的约 1.24 GB、14,072 个运行时文件已复现首次复制后的 30 秒校验超时，因此 Go 完整校验预算在 Windows 调整为 120 秒，其他平台保持 30 秒；数据库初始化仍独立等待 10 秒。资源校验 RPC 在 Windows 等待 125 秒，正式服务握手等待 135 秒，其他平台分别保持 35 秒和 45 秒，普通连接仍为 15 秒。Windows 桌面启动测试为安装和两段完整校验预留 300 秒夹具预算，规范化应用目录以去掉末尾反斜杠。三组隔离目录并发启动作为真实随附服务回归，不跳过完整性检查或用占位解释器替代。
