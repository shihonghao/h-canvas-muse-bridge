#Requires -Version 5.1
<#
.SYNOPSIS
  干净停掉无限画布和白名单代理。就是 start-canvas.ps1 -Stop 的壳。

.EXAMPLE
  .\stop-canvas.ps1

.NOTES
  按端口找进程，但核对过进程名是 node、命令行也像咱们的东西才杀；
  对不上就跳过并说明，确定要杀加 -Force。
  本文件带 UTF-8 BOM 是故意的，PowerShell 5.1 没 BOM 会把中文读花。
#>
[CmdletBinding()]
param(
    [int]$ProxyPort = 0,
    # 同 start-canvas.ps1：param 里不能碰 $PSScriptRoot，-File 相对路径时它可能是空的。
    [string]$ConfigPath,
    [switch]$Force
)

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

& (Join-Path $ScriptDir 'start-canvas.ps1') -Stop -ProxyPort $ProxyPort -ConfigPath $ConfigPath -Force:$Force
if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }
