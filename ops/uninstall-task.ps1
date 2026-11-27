param(
    [switch]$StopBot,
    [int]$ExcludePid = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$TaskNames = @("FeishuAgyBot", "FeishuAgyBotRun", "FeishuAgySetupWeb")
$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $RepoRoot "data"
$PidFile = Join-Path $DataDir "bot.pid"
$WebStateFile = Join-Path $DataDir "onboarding-web.json"
$PortsStateFile = Join-Path $DataDir "runtime-ports.json"
$StopScript = Join-Path $PSScriptRoot "stop-bot.ps1"
$script:SkillRemovalIncomplete = $false

# 计划任务名字全机只有一套：只删指向本文件夹的、或原文件夹已经不在了的；指向另一份仍然存在的飞书助手文件夹的原样保留。
function Test-TaskBelongsHere {
    param($Task)
    $root = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
    foreach ($a in @($Task.Actions)) {
        $wd = [string]$a.WorkingDirectory
        $argText = [string]$a.Arguments
        if (-not [string]::IsNullOrWhiteSpace($wd)) {
            $full = [System.IO.Path]::GetFullPath($wd).TrimEnd('\')
            if ($full -ieq $root) { return $true }
            if (-not (Test-Path -LiteralPath (Join-Path $full "src\index.mjs"))) { return $true }
        }
        if ($argText.IndexOf($root + '\', [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
    return $false
}

foreach ($taskName in $TaskNames) {
    $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -eq $existingTask) {
        Write-Output "未检测到计划任务 $taskName，跳过。"
    } elseif (-not (Test-TaskBelongsHere $existingTask)) {
        Write-Output "计划任务 $taskName 属于另一份飞书助手文件夹，保留不动。"
    } else {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Output "已卸载当前用户的计划任务: $taskName"
    }
}

if ($StopBot -and (Test-Path $StopScript)) {
    & $StopScript -IncludeSetupWeb -ExcludePid $ExcludePid
    if (Test-Path $PortsStateFile) {
        Remove-Item -Path $PortsStateFile -Force -ErrorAction SilentlyContinue
    }
} elseif ((Test-Path $PidFile) -or (Test-Path $WebStateFile)) {
    Write-Output "提示: 检测到机器人或配置中心可能仍在后台运行。如需立即停止并释放目录句柄，请执行:"
    Write-Output "  powershell -ExecutionPolicy Bypass -File `"$StopScript`" -IncludeSetupWeb"
}

# 没有 Node（比如用户先卸了 Node）时的兜底：按同样的规则移除本文件夹装的豆包本机技能。
# 只删飞书助手自己写的 4 个文件和自己新建的空目录；技能是另一份仍然存在的飞书助手文件夹装的就不动。
function Remove-OwnDoubaoSkillWithoutNode {
    # 和 Node 版（os.homedir()）取同一个用户目录
    $homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
    $skillDir = Join-Path $homeDir "Doubao\skills\feishu-local-ai"
    $markerPath = Join-Path $skillDir ".feishu-local-ai-install.json"
    if (-not (Test-Path -LiteralPath $markerPath)) {
        Write-Output "豆包本机技能：没有飞书助手装的，跳过。"
        return
    }
    $marker = $null
    try { $marker = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
    if ($null -eq $marker -or $marker.product -ne 'feishu-harness-bot' -or $marker.skill -ne 'feishu-local-ai') {
        Write-Output "豆包本机技能：安装标记不是飞书助手的，保留不动。"
        return
    }
    $installedFor = ""
    try { $installedFor = [string](Get-Content -LiteralPath (Join-Path $skillDir "local-config.json") -Raw -Encoding UTF8 | ConvertFrom-Json).configFilePath } catch { }
    if (-not [string]::IsNullOrWhiteSpace($installedFor)) {
        $root = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
        $otherRoot = Split-Path -Parent ([System.IO.Path]::GetFullPath($installedFor))
        if (($otherRoot.TrimEnd('\') -ine $root) -and (Test-Path -LiteralPath (Join-Path $otherRoot "src\index.mjs"))) {
            Write-Output "豆包本机技能：是另一份飞书助手文件夹装的，保留不动。"
            return
        }
    }
    $ownFiles = @("SKILL.md", "local-config.json", "scripts\run-local-ai.mjs", ".feishu-local-ai-install.json")
    foreach ($rel in $ownFiles) {
        Remove-Item -LiteralPath (Join-Path $skillDir $rel) -Force -ErrorAction SilentlyContinue
    }
    foreach ($dir in @((Join-Path $skillDir "scripts"), $skillDir)) {
        if ((Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force)) { Remove-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue }
    }
    # 只收回我们新建、且在用户目录里面的空目录（标记被改过也不会删到用户目录外面）
    $homeFull = [System.IO.Path]::GetFullPath($homeDir).TrimEnd('\') + '\'
    foreach ($rel in @($marker.createdDirs) | Where-Object { $_ } | Sort-Object { $_.Length } -Descending) {
        $full = [System.IO.Path]::GetFullPath((Join-Path $homeDir ($rel -replace '/', '\')))
        if (-not $full.StartsWith($homeFull, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
        if ((Test-Path -LiteralPath $full) -and -not (Get-ChildItem -LiteralPath $full -Force)) { Remove-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue }
    }
    $left = @($ownFiles | Where-Object { Test-Path -LiteralPath (Join-Path $skillDir $_) })
    if ($left.Count -gt 0) {
        $script:SkillRemovalIncomplete = $true
        Write-Output "豆包本机技能：有 $($left.Count) 个文件没删掉（可能正被占用），请关掉豆包后再卸载一次。"
    } elseif (Test-Path -LiteralPath $skillDir) {
        Write-Output "豆包本机技能：已移除飞书助手装的文件；目录里还有你自己放的文件，原样保留。"
    } else {
        Write-Output "豆包本机技能：已移除（没找到 Node.js，用备用方式清理）。"
    }
    Remove-LegacySharedCopyWithoutNode $homeDir
}

# 第一版曾把技能装在 ~/.agents/skills/feishu-local-ai。和 Node 版同一套指纹规则：
# 目录里只有那 3 个文件、内容是飞书助手写的，才移进回收站；有任何别的文件或内容对不上就不动。
function Remove-LegacySharedCopyWithoutNode([string]$homeDir) {
    $legacyDir = Join-Path $homeDir ".agents\skills\feishu-local-ai"
    if (-not (Test-Path -LiteralPath $legacyDir -PathType Container)) { return }
    $ours = $false
    try {
        $files = @(Get-ChildItem -LiteralPath $legacyDir -Recurse -File -Force | ForEach-Object { $_.FullName.Substring($legacyDir.Length + 1) -replace '\\', '/' })
        $allowed = @('SKILL.md', 'scripts/run-local-ai.mjs', 'local-config.json')
        $onlyOurs = ($files.Count -gt 0) -and -not ($files | Where-Object { $allowed -notcontains $_ })
        if ($onlyOurs -and ($files -contains 'SKILL.md') -and ($files -contains 'scripts/run-local-ai.mjs')) {
            $md = Get-Content -LiteralPath (Join-Path $legacyDir 'SKILL.md') -Raw -Encoding UTF8
            $runner = Get-Content -LiteralPath (Join-Path $legacyDir 'scripts\run-local-ai.mjs') -Raw -Encoding UTF8
            $mdOk = ($md -match '(?m)^name:\s*feishu-local-ai\s*$') -and $md.Contains('本机 AI 助手（feishu-local-ai）')
            $runnerOk = $runner.Contains('TOOL_ALIASES') -and $runner.Contains('chat_with_harness') -and $runner.Contains('本机飞书助手')
            $cfgOk = $true
            if ($files -contains 'local-config.json') {
                $cfgOk = ((Get-Content -LiteralPath (Join-Path $legacyDir 'local-config.json') -Raw -Encoding UTF8 | ConvertFrom-Json).mode -eq 'local-native')
            }
            $ours = $mdOk -and $runnerOk -and $cfgOk
        }
    } catch { $ours = $false }
    if (-not $ours) {
        Write-Output "另有一份旧的 feishu-local-ai 在 .agents\skills 里，内容对不上飞书助手第一版，保留不动。"
        return
    }
    try {
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
        Write-Output "第一版留下的旧技能副本已移进回收站。"
    } catch {
        $script:SkillRemovalIncomplete = $true
        Write-Output "第一版留下的旧技能副本没能移走：$($_.Exception.Message)"
    }
}

# 全部卸载时顺带移除豆包本机技能（只删飞书助手自己装的文件）。放在停服务之后，且任何失败都不影响卸载结果。
$SkillUninstallScript = Join-Path $PSScriptRoot "uninstall-doubao-skill.mjs"
if ($StopBot -and (Test-Path $SkillUninstallScript)) {
    try {
        $nodeExe = ""
        $nodeCmd = Get-Command "node" -ErrorAction SilentlyContinue
        if ($null -ne $nodeCmd) { $nodeExe = [string]$nodeCmd.Source }
        if ([string]::IsNullOrWhiteSpace($nodeExe)) {
            foreach ($candidate in @((Join-Path $env:ProgramFiles "nodejs\node.exe"), (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"))) {
                if (Test-Path $candidate) { $nodeExe = $candidate; break }
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($nodeExe)) {
            & $nodeExe $SkillUninstallScript
            if ($LASTEXITCODE -ne 0) { $script:SkillRemovalIncomplete = $true }
        } else {
            Remove-OwnDoubaoSkillWithoutNode
        }
    } catch {
        $script:SkillRemovalIncomplete = $true
        Write-Output "豆包本机技能移除失败: $($_.Exception.Message)"
    }
    $global:LASTEXITCODE = 0
}

# 技能没清干净时返回非 0：双击卸载的完成框会改成「未完全成功，请重试」，不让用户误以为全清掉了。
if ($script:SkillRemovalIncomplete) { exit 2 }
