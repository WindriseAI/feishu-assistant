param(
    [string]$NodeExe = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $RepoRoot ".env"
$SrcDir = Join-Path $RepoRoot "src"
$EntryScript = Join-Path $SrcDir "index.mjs"
$LogsDir = Join-Path $RepoRoot "logs"
$DataDir = Join-Path $RepoRoot "data"
$LogFile = Join-Path $LogsDir "bot.log"
$LogBackupFile = Join-Path $LogsDir "bot.log.1"
$PidFile = Join-Path $DataDir "bot.pid"
$MaxLogBytes = 10485760

if (-not (Test-Path $LogsDir)) {
    New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null
}
if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}

function Write-DaemonLog {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Message
    )
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$timestamp] [daemon] $Message"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::AppendAllText($LogFile, "$line`r`n", $utf8NoBom)
}

function Resolve-NodeExecutable {
    param([string]$PreferredPath)
    if (-not [string]::IsNullOrWhiteSpace($PreferredPath) -and (Test-Path $PreferredPath)) {
        return (Resolve-Path $PreferredPath).Path
    }
    $cmd = Get-Command "node" -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source) -and (Test-Path $cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
    )
    if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles(x86)})) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")
    }
    foreach ($candidate in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path $candidate)) {
            return $candidate
        }
    }
    return ""
}

function Invoke-RotateLogIfNeeded {
    if (Test-Path $LogFile) {
        $info = Get-Item -Path $LogFile -ErrorAction SilentlyContinue
        if ($null -ne $info -and $info.Length -ge $MaxLogBytes) {
            Move-Item -Path $LogFile -Destination $LogBackupFile -Force
        }
    }
}

function Remove-MatchingQuote {
    param([string]$Value)
    $trimmed = $Value.Trim()
    if ($trimmed.Length -ge 2) {
        if ($trimmed.StartsWith('"') -and $trimmed.EndsWith('"')) {
            $inner = $trimmed.Substring(1, $trimmed.Length - 2)
            $inner = [regex]::Replace($inner, '\\([nrt"\\])', {
                param($m)
                switch ($m.Groups[1].Value) {
                    'n' { return "`n" }
                    'r' { return "`r" }
                    't' { return "`t" }
                    '"' { return '"' }
                    '\' { return '\' }
                    default { return $m.Value }
                }
            })
            return $inner
        }
        if ($trimmed.StartsWith("'") -and $trimmed.EndsWith("'")) {
            return $trimmed.Substring(1, $trimmed.Length - 2)
        }
    }
    return $trimmed
}

function Import-DotEnv {
    param([string]$Path)
    $loaded = @{}
    $lines = [System.IO.File]::ReadAllLines($Path, [System.Text.Encoding]::UTF8)
    foreach ($rawLine in $lines) {
        $line = $rawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith("#")) {
            continue
        }
        if ($line -match "^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$") {
            $key = $matches[1]
            $val = Remove-MatchingQuote -Value $matches[2]
            [System.Environment]::SetEnvironmentVariable($key, $val, "Process")
            $loaded[$key] = $val
        }
    }
    return $loaded
}

# 检查 PID 锁文件，防止重复启动双实例
if (Test-Path $PidFile) {
    $rawPid = ([System.IO.File]::ReadAllText($PidFile, [System.Text.Encoding]::UTF8)).Trim()
    $existingPid = 0
    if ([int]::TryParse($rawPid, [ref]$existingPid) -and $existingPid -ne $PID) {
        $existingProc = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
        if ($null -ne $existingProc -and $existingProc.ProcessName -match "^(powershell|pwsh)$") {
            $msg = "检测到已有机器人守护进程正在运行 (PID=$existingPid)，已跳过本次重复启动。"
            Write-DaemonLog $msg
            Write-Error $msg
            exit 1
        }
    }
    Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
}

if (-not (Test-Path $EnvFile)) {
    $msg = "未找到配置文件 $EnvFile，请先双击启动飞书助手完成配置。"
    Write-DaemonLog $msg
    Write-Error $msg
    exit 1
}

$envVars = Import-DotEnv -Path $EnvFile
$requiredKeys = @("FEISHU_APP_ID", "FEISHU_APP_SECRET")
$missingKeys = @()
foreach ($key in $requiredKeys) {
    $val = [System.Environment]::GetEnvironmentVariable($key, "Process")
    if ([string]::IsNullOrWhiteSpace($val)) {
        $missingKeys += $key
    }
}

# 与 Node 的 os.homedir() 保持一致：优先用 USERPROFILE。
$UserHome = $env:USERPROFILE
if ([string]::IsNullOrWhiteSpace($UserHome)) { $UserHome = [System.Environment]::GetFolderPath("UserProfile") }
$DoubaoSkillMarker = Join-Path $UserHome "Doubao\skills\feishu-local-ai\.feishu-local-ai-install.json"
if ($missingKeys.Count -gt 0 -and (Test-Path $DoubaoSkillMarker)) {
    # 没建飞书机器人、但装了豆包本机技能：放行，src/index.mjs 会自动只开豆包工作通道。
    Write-DaemonLog "未配置飞书机器人，已装豆包本机技能：只开豆包工作通道。"
    $missingKeys = @()
}

if ($missingKeys.Count -gt 0) {
    $msg = "配置文件缺少必要配置项: $($missingKeys -join ', ')。请先通过可视化配置页补全。"
    Write-DaemonLog $msg
    Write-Error $msg
    exit 1
}

if ([string]::IsNullOrWhiteSpace([System.Environment]::GetEnvironmentVariable("TARGET_REPO", "Process"))) {
    Write-DaemonLog "提示: 未预设 TARGET_REPO，机器人将以直接对话为主运行；如需自动改代码，可在飞书里发送 /repo 指定目录。"
}

# 避免 Logger 写文件与 stdout 重定向重复落盘，仅保留未捕获异常输出到 bot.log
[System.Environment]::SetEnvironmentVariable("LOG_TO_CONSOLE", "false", "Process")

if (-not (Test-Path $EntryScript)) {
    $msg = "未找到入口脚本 $EntryScript，请确认 src/index.mjs 已就绪。"
    Write-DaemonLog $msg
    Write-Error $msg
    exit 1
}

$resolvedNodeExe = Resolve-NodeExecutable -PreferredPath $NodeExe
if ([string]::IsNullOrWhiteSpace($resolvedNodeExe)) {
    $msg = "未找到 Node.js 可执行文件，请确认已安装 Node.js (>= 22)。"
    Write-DaemonLog $msg
    Write-Error $msg
    exit 1
}

$nodeDir = Split-Path -Parent $resolvedNodeExe
$npmBin = Join-Path $env:APPDATA "npm"
$currentPath = [System.Environment]::GetEnvironmentVariable("PATH", "Process")
[System.Environment]::SetEnvironmentVariable("PATH", "$nodeDir;$npmBin;$currentPath", "Process")

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($PidFile, "$PID", $utf8NoBom)

$backoffSeconds = @(5, 15, 30, 60)
$attempt = 0

try {
    Invoke-RotateLogIfNeeded
    Write-DaemonLog "守护进程已启动 (PID=$PID，Node=$resolvedNodeExe)"

    while ($true) {
        Invoke-RotateLogIfNeeded
        Write-DaemonLog "正在启动 src/index.mjs --daemon ..."

        $comSpec = $env:ComSpec
        if ([string]::IsNullOrWhiteSpace($comSpec)) {
            $comSpec = "cmd.exe"
        }

        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $comSpec
        $psi.Arguments = "/d /c `"`"$resolvedNodeExe`" `"$EntryScript`" --daemon >> `"$LogFile`" 2>&1`""
        $psi.WorkingDirectory = $RepoRoot
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi

        $startTime = Get-Date
        [void]$proc.Start()

        while (-not $proc.WaitForExit(1000)) {
            # 等待子进程退出，同时保持脚本可响应中断
        }

        $exitCode = $proc.ExitCode
        $uptimeSeconds = [int]((Get-Date) - $startTime).TotalSeconds
        $proc.Dispose()

        if ($exitCode -eq 0) {
            Write-DaemonLog "node 进程正常退出 (ExitCode=0)，守护进程退出。"
            break
        }

        if ($uptimeSeconds -ge 60) {
            $attempt = 0
        }

        $idx = [Math]::Min($attempt, $backoffSeconds.Count - 1)
        $delay = $backoffSeconds[$idx]
        Write-DaemonLog "node 进程异常退出 (ExitCode=$exitCode，运行时长=${uptimeSeconds}s)，将在 ${delay}s 后自动重启..."
        Start-Sleep -Seconds $delay
        $attempt = [Math]::Min($attempt + 1, $backoffSeconds.Count - 1)
    }
}
finally {
    if (Test-Path $PidFile) {
        $currentLock = ([System.IO.File]::ReadAllText($PidFile, [System.Text.Encoding]::UTF8)).Trim()
        if ($currentLock -eq "$PID") {
            Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
        }
    }
}
