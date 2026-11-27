param(
    [switch]$IncludeSetupWeb,
    [int]$ExcludePid = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $RepoRoot "data"
$PidFile = Join-Path $DataDir "bot.pid"
$WebStateFile = Join-Path $DataDir "onboarding-web.json"

function Get-DescendantPids {
    param(
        [Parameter(Mandatory = $true)]
        [int]$RootPid
    )
    $allProcs = Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue
    if ($null -eq $allProcs) {
        return @()
    }

    $childrenByParent = @{}
    foreach ($p in $allProcs) {
        $ppid = [int]$p.ParentProcessId
        if (-not $childrenByParent.ContainsKey($ppid)) {
            $childrenByParent[$ppid] = New-Object System.Collections.ArrayList
        }
        [void]$childrenByParent[$ppid].Add([int]$p.ProcessId)
    }

    $result = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    $visited = New-Object System.Collections.Generic.HashSet[int]
    $queue.Enqueue($RootPid)
    [void]$visited.Add($RootPid)

    while ($queue.Count -gt 0) {
        $curr = $queue.Dequeue()
        if ($childrenByParent.ContainsKey($curr)) {
            foreach ($childPid in $childrenByParent[$curr]) {
                if ($visited.Add($childPid)) {
                    [void]$result.Add($childPid)
                    $queue.Enqueue($childPid)
                }
            }
        }
    }

    return ,$result.ToArray()
}

$targetDaemonPids = New-Object System.Collections.Generic.HashSet[int]

if (Test-Path $PidFile) {
    $rawPid = ([System.IO.File]::ReadAllText($PidFile, [System.Text.Encoding]::UTF8)).Trim()
    $parsedPid = 0
    if ([int]::TryParse($rawPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
        [void]$targetDaemonPids.Add($parsedPid)
    }
}

# 兜底查找可能遗漏的本仓库 run-bot.ps1 守护进程
$psProcs = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue
if ($null -ne $psProcs) {
    $runBotScript = Join-Path $PSScriptRoot "run-bot.ps1"
    foreach ($p in $psProcs) {
        if ($null -ne $p.CommandLine -and $p.CommandLine.IndexOf($runBotScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            [void]$targetDaemonPids.Add([int]$p.ProcessId)
        }
    }
}

# 可选同时停止 setup-web 配置中心与本目录其他关联 node 进程（便于用户移动或删除文件夹）
if ($IncludeSetupWeb) {
    if (Test-Path $WebStateFile) {
        try {
            $webState = Get-Content -Path $WebStateFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $webState -and $null -ne $webState.pid) {
                $webPid = 0
                if ([int]::TryParse([string]$webState.pid, [ref]$webPid) -and $webPid -gt 0) {
                    [void]$targetDaemonPids.Add($webPid)
                }
            }
        } catch {
            # ignore malformed state file
        }
    }

    $nodeProcs = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe' OR Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue
    if ($null -ne $nodeProcs) {
        foreach ($p in $nodeProcs) {
            if ($ExcludePid -gt 0 -and [int]$p.ProcessId -eq $ExcludePid) {
                continue
            }
            if ($null -ne $p.CommandLine -and $p.CommandLine.IndexOf($RepoRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                [void]$targetDaemonPids.Add([int]$p.ProcessId)
            }
        }
    }
}

if ($targetDaemonPids.Count -eq 0) {
    if (Test-Path $PidFile) {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
    }
    if ($IncludeSetupWeb -and (Test-Path $WebStateFile)) {
        Remove-Item -Path $WebStateFile -Force -ErrorAction SilentlyContinue
    }
    Write-Output "未检测到正在运行的 feishu-assistant 后台进程。"
    exit 0
}

$stoppedCount = 0
foreach ($daemonPid in $targetDaemonPids) {
    if ($daemonPid -eq $PID -or ($ExcludePid -gt 0 -and $daemonPid -eq $ExcludePid)) {
        continue
    }
    $descendants = Get-DescendantPids -RootPid $daemonPid

    # 先停止守护进程本身，避免在清理子进程期间被重新拉起
    $daemonProc = Get-Process -Id $daemonPid -ErrorAction SilentlyContinue
    if ($null -ne $daemonProc) {
        Stop-Process -Id $daemonPid -Force -ErrorAction SilentlyContinue
        $stoppedCount++
        Write-Output "已停止后台进程 (PID=$daemonPid)"
    }

    foreach ($childPid in $descendants) {
        if ($childPid -eq $PID -or ($ExcludePid -gt 0 -and $childPid -eq $ExcludePid)) {
            continue
        }
        $childProc = Get-Process -Id $childPid -ErrorAction SilentlyContinue
        if ($null -ne $childProc) {
            Stop-Process -Id $childPid -Force -ErrorAction SilentlyContinue
            $stoppedCount++
            Write-Output "已停止关联子进程 $($childProc.ProcessName) (PID=$childPid)"
        }
    }
}

if (Test-Path $PidFile) {
    Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
}
if ($IncludeSetupWeb -and (Test-Path $WebStateFile)) {
    Remove-Item -Path $WebStateFile -Force -ErrorAction SilentlyContinue
}

if ($stoppedCount -eq 0) {
    Write-Output "已清理残留状态文件，未发现存活进程。"
} else {
    Write-Output "feishu-assistant 已全部停止并释放目录占用。"
}
