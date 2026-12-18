#Requires -Version 5.1
<#
.SYNOPSIS
  一条命令同时起无限画布和白名单代理。

.EXAMPLE
  .\start-canvas.ps1
  默认用画布自己的数据目录 %USERPROFILE%\.infinite-canvas\workspace，
  第一次也不用带参数。想换地方才带 -DataDir <路径>，之后会记住。

.EXAMPLE
  .\start-canvas.ps1
  以后直接这样跑，数据目录、token、Tailscale IP 都不用再管。

.EXAMPLE
  .\start-canvas.ps1 -Stop
  干净停掉画布和代理（也可以跑 .\stop-canvas.ps1，是一回事）。

.NOTES
  画布跑在前台，这个窗口就是它的控制台；代理在后台。
  按 Ctrl+C 或画布自己退出时，脚本会把这次起的代理一起收掉，不留孤儿进程。
  已经在跑的东西不会重复起，也不会被脚本顺手杀掉。
  本文件带 UTF-8 BOM 是故意的：Windows PowerShell 5.1 没 BOM 会按 ANSI 读，
  中文就全花了。改的时候别把 BOM 弄丢。
#>
[CmdletBinding()]
param(
    # 画布数据目录。不给就读配置，配置也没有就用画布默认的 %USERPROFILE%\.infinite-canvas\workspace。
    [string]$DataDir,

    # 画布代码目录（克隆下来的 basketikun/infinite-canvas 仓库）。
    # 没有默认值：第一次跑用 -CanvasDir <路径> 指一次，之后脚本会记住。
    [string]$CanvasDir,

    # 代理端口。0 表示用配置文件里的，配置文件也没有就 17372。
    [int]$ProxyPort = 0,

    # 配置文件位置。默认放在脚本旁边，里面有 token，别进任何仓库。
    # 默认值不能在这里写 $PSScriptRoot：PS 5.1 用 -File .\脚本 相对路径启动时
    # param 求值阶段它可能是空的。留空，脚本体里再解析（见下面 $ScriptDir）。
    [string]$ConfigPath,

    # 停掉画布和代理，而不是启动。
    [switch]$Stop,

    # -Stop 时用：端口上的 node 进程命令行对不上预期也照杀。默认对不上就跳过。
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

# 脚本所在目录：$PSScriptRoot 在 -File 相对路径启动时可能为空，所以逐级兜底，
# 最后转成绝对路径（Split-Path 拿到的可能是 '.'，不转的话 Push-Location 后就飘了）。
$ScriptDir = $PSScriptRoot
if (-not $ScriptDir -and $MyInvocation.MyCommand.Path) {
    $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
if (-not $ScriptDir) { $ScriptDir = (Get-Location).Path }
if (-not [System.IO.Path]::IsPathRooted($ScriptDir)) {
    $ScriptDir = Join-Path (Get-Location).Path $ScriptDir
}
$ScriptDir = [System.IO.Path]::GetFullPath($ScriptDir)
if (-not $ConfigPath) { $ConfigPath = Join-Path $ScriptDir 'canvas-bridge.json' }
elseif (-not [System.IO.Path]::IsPathRooted($ConfigPath)) {
    $ConfigPath = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $ConfigPath))
}
$CanvasPort = 17371
$DefaultProxyPort = 17372

function Write-Step([string]$Message) { Write-Host "[canvas] $Message" }
function Fail([string]$Message) { Write-Host "[canvas] $Message" -ForegroundColor Red; exit 1 }

# ---------- 端口与进程 ----------

function Get-ListenerPids([int]$Port) {
    $conns = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    if (-not $conns) { return @() }
    return @($conns | Select-Object -ExpandProperty OwningProcess -Unique)
}

function Get-ProcInfo([int]$ProcessId) {
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { return $null }
    $cmd = $null
    try {
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
        $cmd = $cim.CommandLine
    } catch { $cmd = $null }
    return [pscustomobject]@{ Id = $ProcessId; Name = $p.ProcessName; CommandLine = $cmd }
}

# 端口上是不是 node 在听。是就返回进程信息，空着返回 $null，
# 被别的程序占了直接报错退出——那不是咱们的东西，不能抢。
function Test-PortNode([int]$Port, [string]$Label) {
    $pids = @(Get-ListenerPids $Port)
    if ($pids.Count -eq 0) { return $null }
    $infos = @($pids | ForEach-Object { Get-ProcInfo $_ } | Where-Object { $_ })
    $others = @($infos | Where-Object { $_.Name -ne 'node' })
    if ($others.Count -gt 0) {
        $desc = ($others | ForEach-Object { "$($_.Name) (PID $($_.Id))" }) -join ', '
        Fail "端口 $Port（$Label）被 $desc 占着，不是 node。先把那个程序关了，或者换个端口，我不抢。"
    }
    return $infos[0]
}

function Stop-PortNode([int]$Port, [string]$Label, [string]$ExpectPattern) {
    $pids = @(Get-ListenerPids $Port)
    if ($pids.Count -eq 0) { Write-Step "$Label（端口 $Port）本来就没在跑。"; return }
    foreach ($processId in $pids) {
        $info = Get-ProcInfo $processId
        if (-not $info) { continue }
        if ($info.Name -ne 'node') {
            Write-Step "端口 $Port 上是 $($info.Name) (PID $processId)，不是 node，跳过不杀。"
            continue
        }
        if ($info.CommandLine -and ($info.CommandLine -notmatch $ExpectPattern) -and -not $Force) {
            Write-Step "端口 $Port 上的 node (PID $processId) 命令行不像$Label，跳过。确定要杀就加 -Force。"
            Write-Step "  命令行：$($info.CommandLine)"
            continue
        }
        # /T 连子进程一起收，pnpm 拉起来的那串才不会剩半截。
        & taskkill.exe /PID $processId /T /F 2>$null | Out-Null
        if (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
            Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
        }
        Write-Step "$Label 已停（PID $processId）。"
    }
}

# ---------- 配置 ----------

function Read-Config {
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
    try { return (Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json) }
    catch { Fail "配置文件读不了：$ConfigPath（$($_.Exception.Message)）。修好它，或者删掉让脚本重新生成（token 会换新，调用方那边要同步更新）。" }
}

function Set-Prop($Obj, [string]$Name, $Value) {
    if ($Obj.PSObject.Properties[$Name]) { $Obj.$Name = $Value }
    else { $Obj | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Save-Config($Cfg) {
    $json = $Cfg | ConvertTo-Json -Depth 5
    # 必须无 BOM：proxy.mjs 那边 JSON.parse 读到 BOM 会直接报错。
    # PowerShell 5.1 的 Set-Content -Encoding UTF8 偏偏带 BOM，所以走 .NET。
    $parent = Split-Path -Parent $ConfigPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    [System.IO.File]::WriteAllText($ConfigPath, $json + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

function New-Token {
    # 密码学随机，不用 Get-Random（那玩意儿不是给凭据用的）。
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes)
}

function Get-TailscaleIPv4 {
    $exe = $null
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { $exe = $cmd.Source }
    elseif (Test-Path 'C:\Program Files\Tailscale\tailscale.exe') { $exe = 'C:\Program Files\Tailscale\tailscale.exe' }
    else { Fail '找不到 tailscale 命令。确认 Tailscale 装了，或者把它的目录加进 PATH。' }
    $out = @(& $exe ip -4 2>$null)
    # $out 为空时不能直接进管道：$null 也会跑一次 ForEach，$null.Trim() 在 EAP=Stop 下直接炸。
    $ip = @($out | Where-Object { $_ } | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' }) | Select-Object -First 1
    if (-not $ip) {
        Fail '取不到本机 Tailscale IPv4（tailscale ip -4 没输出）。Tailscale 多半没连上，先在托盘里把它连上再跑。'
    }
    return $ip
}

# ---------- 停 ----------

if ($Stop) {
    $cfg = Read-Config
    $port = $DefaultProxyPort
    if ($ProxyPort -gt 0) { $port = $ProxyPort }
    elseif ($cfg -and $cfg.port) { $port = [int]$cfg.port }
    Stop-PortNode $port '白名单代理' 'proxy\.mjs'
    Stop-PortNode $CanvasPort '画布服务' 'infinite-canvas|dev\.ts|vite|pnpm'
    exit 0
}

# ---------- 起 ----------

$cfg = Read-Config
$port = $DefaultProxyPort
if ($ProxyPort -gt 0) { $port = $ProxyPort }
elseif ($cfg -and $cfg.port) { $port = [int]$cfg.port }

$runningCanvas = Test-PortNode $CanvasPort '画布服务'
$runningProxy = Test-PortNode $port '白名单代理'
if ($runningCanvas -and $runningProxy) {
    Write-Step "画布（PID $($runningCanvas.Id)）和代理（PID $($runningProxy.Id)）都在跑，不重复起。页面开着就能用；要停就跑 .\stop-canvas.ps1。"
    exit 0
}
if ($runningCanvas) { Write-Step "画布已经在跑（PID $($runningCanvas.Id)），只补代理。" }
if ($runningProxy) { Write-Step "代理已经在跑（PID $($runningProxy.Id)），只起画布。那个代理不是这次起的，脚本结束时不会动它。" }

# 工具链
$node = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { Fail '找不到 node。确认 Node 装了并且在 PATH 里。' }
$nodeVersion = & $node.Source --version 2>$null
if ($nodeVersion -match '^v(\d+)\.') {
    if ([int]$Matches[1] -lt 22) { Fail "Node 是 $nodeVersion，画布和代理都要 22 或更高。nvm use 一个新的再跑。" }
}

# 数据目录：参数 > 上次保存的 > 画布默认目录。
# 默认值和源码 apps/cli/src/cli.ts 里 --data-dir 的 default 一致：
# homedir()\.infinite-canvas\workspace。脚本把展开后的路径记进配置，
# 并显式传 --data-dir，所以实际用的目录永远看得见、查得着。
if (-not $runningCanvas) {
    if (-not $DataDir -and $cfg -and $cfg.dataDir) { $DataDir = [string]$cfg.dataDir }
    if (-not $DataDir) {
        $profileDir = $env:USERPROFILE
        if (-not $profileDir) { $profileDir = [Environment]::GetFolderPath('UserProfile') }
        if (-not $profileDir) { Fail '取不到用户主目录（USERPROFILE 是空的）。带 -DataDir <路径> 跑一次。' }
        $DataDir = Join-Path $profileDir '.infinite-canvas\workspace'
        Write-Step "用画布默认数据目录：$DataDir（想换就带 -DataDir <路径> 跑一次）"
    }
    if ($cfg -and $cfg.canvasDir -and -not $PSBoundParameters.ContainsKey('CanvasDir')) { $CanvasDir = [string]$cfg.canvasDir }
    if (-not $CanvasDir) {
        Fail '还没指过画布代码目录。第一次跑带 -CanvasDir <画布仓库路径>（克隆下来的 basketikun/infinite-canvas），之后脚本会记住。'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $CanvasDir 'package.json'))) {
        Fail "画布代码目录不对：$CanvasDir 下面没有 package.json。用 -CanvasDir 指到克隆下来的仓库。"
    }
    if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
        Fail '找不到 pnpm。装一下（corepack enable，或者 npm i -g pnpm）再跑。'
    }
    if (-not (Test-Path -LiteralPath $DataDir)) {
        Write-Step "数据目录不存在，建一个：$DataDir"
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    }
}

# 配置：第一次自动生成 token 并填好 bind；以后每次刷新 bind（Tailscale IP 变了也不怕）。
if (-not $cfg) {
    $cfg = [pscustomobject]@{}
    Set-Prop $cfg 'token' (New-Token)
    Set-Prop $cfg 'upstream' "http://127.0.0.1:$CanvasPort"
    Set-Prop $cfg 'allowPluginTools' $false
    Set-Prop $cfg 'maxBodyMb' 12
    Set-Prop $cfg 'timeoutMs' 40000
    Write-Step "第一次跑：已生成随机 token 并写进 $ConfigPath（不在这里打印）。这个文件别进任何仓库；调用方需要 token 时，自己打开这个文件取，存到调用方的密钥存储或环境变量里，别贴进聊天、代码或仓库。"
}
if (-not $cfg.token -or ([string]$cfg.token).Length -lt 24) {
    Set-Prop $cfg 'token' (New-Token)
    Write-Step '配置里的 token 缺了或太短，已重新生成。调用方那边的 token 要同步换新。'
}
if (-not $runningProxy) { Set-Prop $cfg 'bind' (Get-TailscaleIPv4) }
Set-Prop $cfg 'port' $port
if ($DataDir) { Set-Prop $cfg 'dataDir' $DataDir }
if (-not $runningCanvas) { Set-Prop $cfg 'canvasDir' $CanvasDir }
Save-Config $cfg

# 先后台起代理，等它真听上端口再往下走。
$proxyProc = $null
if (-not $runningProxy) {
    $proxyScript = Join-Path $ScriptDir 'proxy.mjs'
    if (-not (Test-Path -LiteralPath $proxyScript)) { Fail "脚本旁边没有 proxy.mjs：$proxyScript。proxy.mjs 和 shared.mjs 要跟本脚本放一起。" }
    $outLog = Join-Path $ScriptDir 'proxy.out.log'
    $errLog = Join-Path $ScriptDir 'proxy.err.log'
    $env:CANVAS_BRIDGE_CONFIG = $ConfigPath
    $proxyProc = Start-Process -FilePath $node.Source -ArgumentList @("`"$proxyScript`"") `
        -WorkingDirectory $ScriptDir -NoNewWindow -PassThru `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    $listening = $false
    for ($i = 0; $i -lt 50; $i++) {
        if ($proxyProc.HasExited) { break }
        if (@(Get-ListenerPids $port).Count -gt 0) { $listening = $true; break }
        Start-Sleep -Milliseconds 200
    }
    if (-not $listening) {
        Write-Step '代理没起来，它自己的报错在下面（日志里没有 token）：'
        if (Test-Path $errLog) { Get-Content $errLog -Tail 10 -Encoding UTF8 | ForEach-Object { Write-Host "  $_" } }
        if (-not $proxyProc.HasExited) { Stop-Process -Id $proxyProc.Id -Force -ErrorAction SilentlyContinue }
        exit 1
    }
    Write-Step "代理在听 http://$($cfg.bind):$port（PID $($proxyProc.Id)，日志 proxy.out.log）。防火墙要是问，选只允许专用网络。"
}

try {
    if ($runningCanvas) {
        Write-Step '画布本来就在跑，这个窗口现在只守着代理。保持画布页面开着；按 Ctrl+C 会把代理一起收掉。'
        while ($proxyProc -and -not $proxyProc.HasExited) { Start-Sleep -Seconds 1 }
        if ($proxyProc) { Write-Step '代理退出了，看 proxy.err.log。' }
    } else {
        Write-Step "起画布：$CanvasDir，数据目录 $DataDir。页面弹出来后保持开着，关了远程调用就没人执行。"
        Write-Step '按 Ctrl+C 结束，代理会一起被收掉。'
        Push-Location -LiteralPath $CanvasDir
        try {
            & pnpm dev --data-dir $DataDir --open
        } finally {
            Pop-Location
        }
    }
} finally {
    if ($proxyProc -and -not $proxyProc.HasExited) {
        & taskkill.exe /PID $($proxyProc.Id) /T /F 2>$null | Out-Null
        if (Get-Process -Id $proxyProc.Id -ErrorAction SilentlyContinue) {
            Stop-Process -Id $proxyProc.Id -Force -ErrorAction SilentlyContinue
        }
        Write-Step '代理已收掉，没留孤儿进程。'
    }
}
