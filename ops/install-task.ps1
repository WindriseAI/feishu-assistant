param(
    [switch]$StartNow,
    [string]$NodeExe = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$TaskName = "FeishuAgyBot"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$VbsPath = Join-Path $PSScriptRoot "start-hidden.vbs"
$EnvFile = Join-Path $RepoRoot ".env"

if (-not (Test-Path $VbsPath)) {
    Write-Error "未找到启动脚本: $VbsPath"
    exit 1
}

if (-not (Test-Path $EnvFile)) {
    Write-Warning "尚未检测到配置文件，请先完成可视化配置后再启动机器人。"
}

$resolvedNodeExe = ""
if (-not [string]::IsNullOrWhiteSpace($NodeExe) -and (Test-Path $NodeExe)) {
    $resolvedNodeExe = (Resolve-Path $NodeExe).Path
} else {
    $nodeCmd = Get-Command "node" -ErrorAction SilentlyContinue
    if ($null -ne $nodeCmd -and -not [string]::IsNullOrWhiteSpace($nodeCmd.Source)) {
        $resolvedNodeExe = $nodeCmd.Source
    } elseif (Test-Path (Join-Path $env:ProgramFiles "nodejs\node.exe")) {
        $resolvedNodeExe = Join-Path $env:ProgramFiles "nodejs\node.exe"
    } elseif (Test-Path (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")) {
        $resolvedNodeExe = Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"
    }
}

$vbsArgs = "//B `"$VbsPath`""
if (-not [string]::IsNullOrWhiteSpace($resolvedNodeExe)) {
    $vbsArgs = "$vbsArgs --node-exe `"$resolvedNodeExe`""
}

$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction `
    -Execute "wscript.exe" `
    -Argument $vbsArgs `
    -WorkingDirectory $RepoRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable

$principal = New-ScheduledTaskPrincipal `
    -UserId $currentUser `
    -LogonType Interactive `
    -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description "feishu-assistant 登录后静默后台守护进程" `
    -Force | Out-Null

Write-Output "已成功注册当前用户级开机自启计划任务: $TaskName"
Write-Output "所属用户: $currentUser (无需管理员权限)"
Write-Output "触发方式: 用户登录 Windows 时自动静默运行 wscript.exe $vbsArgs"
Write-Output ""
if ($StartNow) {
    Start-ScheduledTask -TaskName $TaskName
    Write-Output "已立即在后台启动计划任务: $TaskName"
} else {
    Write-Output "如需立即在后台启动（不用等下次登录），可执行:"
    Write-Output "  wscript.exe $vbsArgs"
}
