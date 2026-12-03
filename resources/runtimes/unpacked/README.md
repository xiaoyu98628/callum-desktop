# Python/Node/Git 与技能依赖解压目录

仓库保留本说明的 Git 跟踪，使新克隆仍包含 `resources/runtimes/unpacked/` 目录；其余运行时资源由 Git 忽略。本说明也与 `archives/`、`licenses/` 和 `sources.json` 一起保存在独立依赖包中；平台解压结果、旧备份、准备锁文件及 ZIP 自身不打入依赖包。

首次克隆后，取得维护者提供的 `callum-runtimes-2026.11.30.zip`，按 [运行时资源准备](../../../docs/development.md#内置-pythonnodegit-资源) 中的 SHA-256 校验后，直接解压到 `resources/runtimes/`，不增加额外的目录层级。依赖包已发布于 [GitHub Releases](https://github.com/xiaoyu98628/callum-desktop/releases/tag/runtimes-2026.11.30)，开发命令不自动下载。

在客户端仓库执行 `npm run prepare:runtimes`，从 `resources/runtimes/archives/` 离线准备当前平台；添加 `-- --all` 准备全部平台。开发、构建、测试会自动执行准备步骤。

每个平台目录包含 `python/`、`node/`、`git/`、`native/` 和 `manifest.json`。`native/` 提供 LibreOffice、Poppler、HEIF 和 JPEG XR 转换工具。Windows 的 `native-executables.json` 指向同一目录内的真实可执行文件。Python 库与通用解释器合并。技能正文、脚本和参考资料由 `resources/skills/.system/` 持有，客户端初始化时复制到实际数据目录的 `skills/.system/`，运行时安装到同级 `runtimes/` 后才执行；Go 服务不内嵌技能包。

清单 `format_version: 3` 只用于格式校验。已有缓存不一致时拒绝覆盖；应在独立目录核验，并在服务关闭后备份和替换生成资源。详情见 [运行时资源准备](../../../docs/development.md#内置-pythonnodegit-资源)。

Windows x64 Node 的 AppContainer 管道补丁按[本地构建与打包流程](../../../docs/development.md#windows-x64-node-的-appcontainer-补丁)处理。当前仅提供构建、原生验证与打包脚本，现有来源清单和已发布包尚未替换 Node；只有与候选二进制匹配的 Windows x64 通过报告才能生成新的修复包。
