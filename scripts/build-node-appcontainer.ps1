#requires -Version 5.1
<#
在 Windows x64 本机构建固定 Node/libuv 补丁，并通过 Callum 原生沙箱后输出候选归档。
不安装工具链，不改全局环境，不覆盖现有运行时；工作目录和输出目录必须是新目录。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$WorkDirectory,
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$RuntimeDirectory,
    [string]$BackendPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess) {
    throw '此脚本需要 Windows x64 的 64 位 PowerShell。'
}
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw '此构建仅针对 Windows x64。' }
$repository = Split-Path -Parent $PSScriptRoot
$recipePath = Join-Path $PSScriptRoot 'patches/node-appcontainer.json'
$recipe = Get-Content -LiteralPath $recipePath -Raw | ConvertFrom-Json
$patch = Join-Path (Split-Path -Parent $recipePath) $recipe.patch.file
if (-not $RuntimeDirectory) { $RuntimeDirectory = Join-Path $repository 'resources/runtimes/unpacked/win32-x64' }
if (-not $BackendPath) { $BackendPath = Join-Path $repository 'resources/backend/win32-x64/callum.exe' }
foreach ($path in @($WorkDirectory, $OutputDirectory, $RuntimeDirectory, $BackendPath)) {
    if (-not [IO.Path]::IsPathRooted($path)) { throw '所有输入和输出路径必须使用绝对路径。' }
}
$WorkDirectory = [IO.Path]::GetFullPath($WorkDirectory)
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if ((Test-Path -LiteralPath $WorkDirectory) -or (Test-Path -LiteralPath $OutputDirectory)) {
    throw '工作目录或输出目录已存在，请选择新目录，不要覆盖已有构建。'
}
if ([IO.Path]::GetPathRoot($WorkDirectory) -ne [IO.Path]::GetPathRoot($OutputDirectory)) {
    throw '工作目录与输出目录需要位于同一卷，以原子发布完整候选产物。'
}
$manifestPath = Join-Path $RuntimeDirectory 'manifest.json'
if (-not (Test-Path -LiteralPath $BackendPath -PathType Leaf) -or -not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw '请先恢复并离线准备 Windows x64 资源，以及相应的 Callum 服务。'
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.platform -ne 'windows' -or $manifest.arch -ne 'amd64') { throw '运行时平台不是 Windows x64。' }
$python = Join-Path $RuntimeDirectory $manifest.python.path
$git = Join-Path $RuntimeDirectory $manifest.git.path
$tar = (Get-Command tar.exe -ErrorAction Stop).Source
$null = Get-Command nasm.exe -ErrorAction Stop
foreach ($path in @($python, $git)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw '缺少已准备的 Python 或 Git。' }
}
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
    throw '需要 Visual Studio 2022/2026 C++ 构建工具和 Windows 11 SDK，脚本不会自动安装。'
}
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or -not $visualStudio) { throw '没有找到 Visual Studio C++ x64 工具链。' }

function Assert-Hash([string]$Path, [string]$Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Expected) {
        throw "固定文件的 SHA-256 不匹配：$([IO.Path]::GetFileName($Path))"
    }
}
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "原生命令失败：$([IO.Path]::GetFileName($Program))，退出码 $LASTEXITCODE" }
}
function Write-JSON([string]$Path, $Value) {
    $text = ($Value | ConvertTo-Json -Depth 12) + "`n"
    [IO.File]::WriteAllText($Path, $text, (New-Object Text.UTF8Encoding($false)))
}

Assert-Hash $patch $recipe.patch.sha256
$null = New-Item -ItemType Directory -Path $WorkDirectory
$sourceArchive = Join-Path $WorkDirectory 'node-source.tar.gz'
$baselineArchive = Join-Path $WorkDirectory $recipe.baseline_archive.archive
Invoke-WebRequest -UseBasicParsing -Uri $recipe.source.url -OutFile $sourceArchive
Assert-Hash $sourceArchive $recipe.source.sha256
Invoke-WebRequest -UseBasicParsing -Uri $recipe.baseline_archive.url -OutFile $baselineArchive
Assert-Hash $baselineArchive $recipe.baseline_archive.sha256
Invoke-Checked $tar @('-xf', $sourceArchive, '-C', $WorkDirectory)
$source = Join-Path $WorkDirectory ("node-v" + $recipe.node_version)
$pipeSource = Join-Path $source 'deps/uv/src/win/pipe.c'
Assert-Hash $pipeSource $recipe.patch.source_file_sha256
Push-Location $source
try {
    Invoke-Checked $git @('apply', '--check', $patch)
    Invoke-Checked $git @('apply', $patch)
    Assert-Hash $pipeSource $recipe.patch.result_file_sha256
    # Python 和 PATH 仅影响本次构建进程，退出时恢复调用方环境。
    $oldPython = $env:PYTHON
    $oldPath = $env:PATH
    try {
        $env:PYTHON = $python
        $env:PATH = (Split-Path -Parent $python) + ';' + (Split-Path -Parent $git) + ';' + $oldPath
        Invoke-Checked (Join-Path $source 'vcbuild.bat') @('release', 'x64', 'nosign', 'full-icu')
    } finally {
        $env:PYTHON = $oldPython
        $env:PATH = $oldPath
    }
} finally { Pop-Location }
$candidate = Join-Path $source 'Release/node.exe'
if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw '构建没有产出 node.exe。' }
$identity = & $candidate -p "[process.platform,process.arch,process.version].join('|')"
if ($LASTEXITCODE -ne 0 -or $identity -ne ('win32|x64|v' + $recipe.node_version)) {
    throw '候选 Node 的平台、架构或上游版本不匹配。'
}
Invoke-Checked $candidate @('-e', "if(Intl.DateTimeFormat.supportedLocalesOf(['zh-CN','en-US']).length!==2)process.exit(1)")
$stagedOutput = Join-Path $WorkDirectory 'verified-output'
$null = New-Item -ItemType Directory -Path $stagedOutput
$report = Join-Path $stagedOutput 'native-validation.json'
Invoke-Checked $candidate @((Join-Path $PSScriptRoot 'verify-node-appcontainer.ts'), '--backend', $BackendPath, '--runtime-dir', $RuntimeDirectory, '--node', $candidate, '--report', $report)

# 使用官方发行包的 npm、许可证和目录结构，仅替换经过验证的 node.exe。
$distribution = Join-Path $WorkDirectory 'distribution'
Expand-Archive -LiteralPath $baselineArchive -DestinationPath $distribution
$distributionRoot = Join-Path $distribution $recipe.baseline_archive.prefix
Copy-Item -LiteralPath $candidate -Destination (Join-Path $distributionRoot 'node.exe')
$archive = Join-Path $stagedOutput $recipe.output_archive
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($distribution, $archive, [IO.Compression.CompressionLevel]::Optimal, $false)
$proof = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
Assert-Hash $candidate $proof.node_sha256
Write-JSON (Join-Path $stagedOutput 'build.json') ([ordered]@{
    format_version = 1
    build_id = $recipe.build_id
    target = $recipe.target
    node_version = $recipe.node_version
    source_sha256 = $recipe.source.sha256
    baseline_archive_sha256 = $recipe.baseline_archive.sha256
    patch_sha256 = $recipe.patch.sha256
    upstream_commit = $recipe.patch.upstream_commit
    node_sha256 = $proof.node_sha256
    archive_file = $recipe.output_archive
    archive_sha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    validation_file = 'native-validation.json'
    validation_sha256 = (Get-FileHash -LiteralPath $report -Algorithm SHA256).Hash.ToLowerInvariant()
    built_at = [DateTime]::UtcNow.ToString('o')
})
$null = New-Item -ItemType Directory -Path (Split-Path -Parent $OutputDirectory) -Force
[IO.Directory]::Move($stagedOutput, $OutputDirectory)
Write-Output "已生成原生验证通过的候选归档：$OutputDirectory"
