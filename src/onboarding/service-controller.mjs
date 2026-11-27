import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.mjs';
import { createNoopLogger, redactSensitive } from '../logger.mjs';

export const WINDOWS_SCHEDULED_TASKS = Object.freeze([
  'FeishuAgyBot',
  'FeishuAgyBotRun',
  'FeishuAgySetupWeb',
]);
export const MACOS_LAUNCH_AGENT_LABEL = 'com.feishu-harness-bot';
export const LINUX_SYSTEMD_UNIT_NAME = 'feishu-harness-bot.service';

const SETUP_TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function atomicWriteTextFile(filePath, text, mode = 0o600) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode });
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 计算目录脱敏哈希（与 src/doubao-mcp.mjs 的 /healthz 保持一致），用于防止不同目录实例串台。
 */
export function computeInstanceRootHash(projectRoot = PROJECT_ROOT) {
  const resolved = path.resolve(String(projectRoot || PROJECT_ROOT));
  return crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12);
}

/**
 * 获取或创建持久化本机配置中心口令（存在 data/onboarding-token.secret，权限 0600）。
 * 同一台电脑重启配置中心后仍复用该口令，避免浏览器书签和 Cookie 失效撞 401。
 */
export function getOrCreatePersistentSetupToken(dataDir = path.join(PROJECT_ROOT, 'data')) {
  const resolvedDataDir = path.resolve(String(dataDir || path.join(PROJECT_ROOT, 'data')));
  const tokenFile = path.join(resolvedDataDir, 'onboarding-token.secret');
  if (fs.existsSync(tokenFile)) {
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (SETUP_TOKEN_RE.test(existing)) {
        return {
          token: existing,
          tokenFile,
          created: false,
        };
      }
    } catch {
      // fall through to regenerate token
    }
  }

  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteTextFile(tokenFile, `${token}\n`, 0o600);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tokenFile, 0o600);
    } catch {
      // ignore chmod errors
    }
  }
  return {
    token,
    tokenFile,
    created: true,
  };
}

/**
 * 在 Windows 下可靠解析 node.exe 绝对路径，消除后台任务对系统全局 PATH 中裸 node 命令的隐式依赖。
 */
export function resolveWindowsNodeExecutable({
  execPath = process.execPath,
  env = process.env,
  existsSyncImpl = fs.existsSync,
} = {}) {
  const candidates = [];
  if (execPath && /node(?:\.exe)?$/i.test(String(execPath))) {
    candidates.push(String(execPath));
  }
  if (env?.ProgramFiles) {
    candidates.push(path.win32.join(env.ProgramFiles, 'nodejs', 'node.exe'));
  }
  if (env?.LOCALAPPDATA) {
    candidates.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
  }
  if (env?.['ProgramFiles(x86)']) {
    candidates.push(path.win32.join(env['ProgramFiles(x86)'], 'nodejs', 'node.exe'));
  }

  for (const candidate of candidates) {
    if (candidate && existsSyncImpl(candidate)) {
      return candidate;
    }
  }
  return execPath && /node(?:\.exe)?$/i.test(String(execPath)) ? String(execPath) : 'node.exe';
}

/**
 * 生成 macOS LaunchAgent plist 文本，供 ~/Library/LaunchAgents/com.feishu-harness-bot.plist 使用。
 */
export function buildMacOsLaunchAgentPlist({
  label = MACOS_LAUNCH_AGENT_LABEL,
  nodeExe = process.execPath,
  entryScript,
  projectRoot = PROJECT_ROOT,
  logFile,
  pathEnv = process.env.PATH || '',
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const resolvedEntry = path.resolve(entryScript || path.join(resolvedRoot, 'src', 'index.mjs'));
  const resolvedLog = path.resolve(logFile || path.join(resolvedRoot, 'logs', 'bot.log'));
  const extraDirs = [
    path.dirname(nodeExe),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean);
  const mergedPath = [...new Set([...extraDirs, ...String(pathEnv || '').split(':').filter(Boolean)])].join(':');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodeExe)}</string>`,
    `    <string>${escapeXml(resolvedEntry)}</string>`,
    '    <string>--daemon</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(resolvedRoot)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(resolvedLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(resolvedLog)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${escapeXml(mergedPath)}</string>`,
    '    <key>LOG_TO_CONSOLE</key>',
    '    <string>false</string>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * 生成 Linux systemd 用户态服务单元文本。
 */
export function buildLinuxSystemdUnit({
  nodeExe = process.execPath,
  entryScript,
  projectRoot = PROJECT_ROOT,
  pathEnv = process.env.PATH || '',
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const resolvedEntry = path.resolve(entryScript || path.join(resolvedRoot, 'src', 'index.mjs'));
  const mergedPath = [...new Set([path.dirname(nodeExe), ...String(pathEnv || '').split(':').filter(Boolean)])].join(':');

  return [
    '[Unit]',
    'Description=Feishu AI Harness Bot Daemon',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${resolvedRoot}`,
    `ExecStart="${nodeExe}" "${resolvedEntry}" --daemon`,
    'Restart=on-failure',
    'RestartSec=5',
    `Environment="PATH=${mergedPath}"`,
    'Environment="LOG_TO_CONSOLE=false"',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function spawnBackgroundHidden(spawnImpl, command, args, cwd, platform = process.platform, extraEnv = null) {
  return new Promise((resolve, reject) => {
    try {
      const spawnOptions = {
        cwd,
        windowsHide: true,
        stdio: 'ignore',
      };
      if (platform !== 'win32') {
        spawnOptions.detached = true;
      }
      if (extraEnv && typeof extraEnv === 'object') {
        spawnOptions.env = { ...process.env, ...extraEnv };
      }
      const child = spawnImpl(command, args, spawnOptions);
      child.once('error', reject);
      if (typeof child.unref === 'function') {
        child.unref();
      }
      resolve({ pid: child.pid ?? null });
    } catch (err) {
      reject(err);
    }
  });
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function runHiddenAndWait(spawnImpl, command, args, cwd, timeoutMs = 15_000, extraEnv = null) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    try {
      const spawnOptions = {
        cwd,
        windowsHide: true,
        stdio: 'ignore',
      };
      if (extraEnv && typeof extraEnv === 'object') {
        spawnOptions.env = { ...process.env, ...extraEnv };
      }
      child = spawnImpl(command, args, spawnOptions);
    } catch (err) {
      finish({ ok: false, code: -1, error: err?.message || String(err) });
      return;
    }

    child.once('error', (err) => {
      finish({ ok: false, code: -1, error: err?.message || String(err) });
    });

    child.once('exit', (code, signal) => {
      finish({ ok: code === 0, code: code ?? null, signal: signal ?? null });
    });

    timer = setTimeout(() => {
      try {
        child.kill?.('SIGTERM');
      } catch {
        // ignore timeout cleanup errors
      }
      finish({ ok: false, code: null, error: 'timeout' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}

function readTailConnectionState(logFilePath) {
  if (!fs.existsSync(logFilePath)) return '';
  try {
    const stat = fs.statSync(logFilePath);
    const readSize = Math.min(stat.size, 4096);
    if (readSize <= 0) return '';
    const fd = fs.openSync(logFilePath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const tail = buf.toString('utf8');
      if (tail.includes('feishu-assistant 启动完成')) {
        return '已上线';
      }
      if (tail.includes('收到 SIGINT') || tail.includes('收到 SIGTERM') || tail.includes('守护进程退出')) {
        return '已停止';
      }
      if (tail.includes('配置不完整') || tail.includes('缺少必要配置项')) {
        return '配置未完成';
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  return '';
}

async function probeMcpHealth(fetchImpl, mcpHost, mcpPort, timeoutMs = 1200) {
  if (typeof fetchImpl !== 'function') return { healthy: false, data: null };
  const host = mcpHost && mcpHost !== '0.0.0.0' ? mcpHost : '127.0.0.1';
  const port = Number.isInteger(Number(mcpPort)) && Number(mcpPort) > 0 ? Number(mcpPort) : 18920;
  try {
    const resp = await fetchImpl(`http://${host}:${port}/healthz`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return { healthy: false, data: null };
    const data = await resp.json().catch(() => null);
    return { healthy: Boolean(data?.ok ?? true), data };
  } catch {
    return { healthy: false, data: null };
  }
}

const WINDOWS_RUN_TASK_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  '$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
  '$actionParams = @{ Execute = $env:FEISHU_TASK_EXEC; WorkingDirectory = $env:FEISHU_TASK_CWD }',
  'if (-not [string]::IsNullOrWhiteSpace($env:FEISHU_TASK_ARGS)) { $actionParams.Argument = $env:FEISHU_TASK_ARGS }',
  '$action = New-ScheduledTaskAction @actionParams',
  '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable',
  '$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited',
  'Register-ScheduledTask -TaskName $env:FEISHU_TASK_NAME -Action $action -Settings $settings -Principal $principal -Description $env:FEISHU_TASK_DESC -Force | Out-Null',
  'Start-ScheduledTask -TaskName $env:FEISHU_TASK_NAME',
].join('; ');

/**
 * 计划任务名字全机只有一套。只删指向本文件夹的、或原文件夹已经不在了的；指向另一份仍然存在的飞书助手文件夹的原样保留。
 * 文件夹和任务名都走环境变量传入，避免路径里的引号、空格和中文出问题。
 */
export const WINDOWS_REMOVE_OWNED_TASKS_COMMAND = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$root = [System.IO.Path]::GetFullPath($env:FEISHU_REPO_ROOT).TrimEnd('\\')",
  "foreach ($name in ($env:FEISHU_TASK_NAMES -split ',')) {",
  '  if ([string]::IsNullOrWhiteSpace($name)) { continue }',
  '  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
  '  if ($null -eq $task) { continue }',
  '  $own = $false',
  '  foreach ($a in @($task.Actions)) {',
  '    $wd = [string]$a.WorkingDirectory',
  '    $argText = [string]$a.Arguments',
  "    if (-not [string]::IsNullOrWhiteSpace($wd)) {",
  "      $full = [System.IO.Path]::GetFullPath($wd).TrimEnd('\\')",
  "      if ($full -ieq $root) { $own = $true }",
  "      elseif (-not (Test-Path -LiteralPath (Join-Path $full 'src\\index.mjs'))) { $own = $true }",
  '    }',
  "    if ($argText.IndexOf($root + '\\', [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $own = $true }",
  '  }',
  '  if ($own) {',
  '    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
  '    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue',
  '  }',
  '}',
].join('\n');

function removeOwnedWindowsTasks(spawnImpl, taskNames, projectRoot, timeoutMs = 15_000) {
  return runHiddenAndWait(
    spawnImpl,
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', WINDOWS_REMOVE_OWNED_TASKS_COMMAND],
    projectRoot,
    timeoutMs,
    { FEISHU_REPO_ROOT: path.resolve(projectRoot), FEISHU_TASK_NAMES: taskNames.join(',') },
  );
}

export function formatWindowsTaskArgs(args = []) {
  return args
    .map((raw) => {
      const val = String(raw ?? '');
      if (!val) return '""';
      if (/[\s"&|<>^()]/.test(val)) {
        return `"${val.replace(/"/g, '\\"')}"`;
      }
      return val;
    })
    .join(' ');
}

export async function runWindowsScheduledTaskAction({
  taskName,
  execute,
  args = [],
  workingDirectory = PROJECT_ROOT,
  description = 'feishu-assistant 用户态后台任务',
  spawnImpl = spawn,
  timeoutMs = 15_000,
} = {}) {
  if (!taskName || !execute) {
    return { ok: false, code: -1, error: 'missing taskName or execute' };
  }
  const extraEnv = {
    FEISHU_TASK_NAME: String(taskName),
    FEISHU_TASK_EXEC: String(execute),
    FEISHU_TASK_ARGS: formatWindowsTaskArgs(args),
    FEISHU_TASK_CWD: String(workingDirectory),
    FEISHU_TASK_DESC: String(description),
  };
  return await runHiddenAndWait(
    spawnImpl,
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-Command',
      WINDOWS_RUN_TASK_COMMAND,
    ],
    workingDirectory,
    timeoutMs,
    extraEnv,
  );
}

export function createServiceController(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const spawnImpl = options.spawnImpl || spawn;
  const fetchImpl = options.fetchImpl !== undefined ? options.fetchImpl : globalThis.fetch;
  const isPidAliveFn = typeof options.isPidAliveImpl === 'function' ? options.isPidAliveImpl : isPidAlive;
  const killPidFn =
    typeof options.killPidImpl === 'function'
      ? options.killPidImpl
      : (pid, signal) => process.kill(pid, signal);
  const stopPollIntervalMs = Math.max(10, Number(options.stopPollIntervalMs) || 100);
  const stopPollTimeoutMs = Math.max(100, Number(options.stopPollTimeoutMs) || 5_000);
  const portReleaseTimeoutMs = Math.max(50, Number(options.portReleaseTimeoutMs) || 2_000);
  const mcpHost = String(options.mcpHost || '127.0.0.1').trim() || '127.0.0.1';
  const mcpPort = Number.isInteger(Number(options.mcpPort)) && Number(options.mcpPort) > 0 ? Number(options.mcpPort) : 18920;
  const execPath = options.execPath || process.execPath;
  const logger = options.logger || createNoopLogger();
  const expectedRootHash = computeInstanceRootHash(projectRoot);

  const dataDir = path.join(projectRoot, 'data');
  const pidFile = path.join(dataDir, 'bot.pid');
  const prefsFile = path.join(dataDir, 'onboarding-prefs.json');
  const webStateFile = path.join(dataDir, 'onboarding-web.json');
  const portsStateFile = path.join(dataDir, 'runtime-ports.json');
  const logFile = path.join(projectRoot, 'logs', 'bot.log');
  const startVbs = path.join(projectRoot, 'ops', 'start-hidden.vbs');
  const installTaskPs1 = path.join(projectRoot, 'ops', 'install-task.ps1');
  const uninstallTaskPs1 = path.join(projectRoot, 'ops', 'uninstall-task.ps1');
  const stopPs1 = path.join(projectRoot, 'ops', 'stop-bot.ps1');
  const entryScript = path.join(projectRoot, 'src', 'index.mjs');

  const launchAgentPath =
    options.launchAgentPath ||
    path.join(homeDir, 'Library', 'LaunchAgents', `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
  /**
   * 开机自启的名字全机只有一个。若它属于另一份仍然存在的飞书助手文件夹，这份文件夹停止或卸载时不能碰它；
   * 指向本文件夹、或原文件夹已经不在了（被移走或删掉留下的残项），才算本文件夹的。
   */
  function launchAgentBelongsToOtherCopy() {
    let text = '';
    try {
      text = fs.readFileSync(launchAgentPath, 'utf8');
    } catch {
      return false;
    }
    const match = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
    if (!match) return false;
    const dir = match[1]
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    if (!dir || path.resolve(dir) === projectRoot) return false;
    return fs.existsSync(path.join(dir, 'src', 'index.mjs'));
  }
  const systemdUnitPath =
    options.systemdUnitPath ||
    path.join(homeDir, '.config', 'systemd', 'user', LINUX_SYSTEMD_UNIT_NAME);
  const uidResolver =
    typeof options.getUidImpl === 'function'
      ? options.getUidImpl
      : () => (typeof process.getuid === 'function' ? process.getuid() : 501);
  const systemdAvailableImpl =
    typeof options.systemdAvailableImpl === 'function' ? options.systemdAvailableImpl : null;

  let lastStartedAt = null;

  function normalizeStartedAt(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return new Date(value).toISOString();
    }
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) {
        return new Date(parsed).toISOString();
      }
    }
    return null;
  }

  function readPidFileStartedAt() {
    if (!fs.existsSync(pidFile)) return null;
    try {
      const stat = fs.statSync(pidFile);
      const ms = Number(stat.mtimeMs || stat.birthtimeMs || 0);
      return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
    } catch {
      return null;
    }
  }

  function readOnboardingPrefs() {
    if (!fs.existsSync(prefsFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeOnboardingPrefs(patch = {}) {
    const existing = readOnboardingPrefs() || {};
    const next = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    try {
      atomicWriteTextFile(prefsFile, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    } catch {
      // ignore pref write failures on read-only paths
    }
    return next;
  }

  function writePidFile(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      atomicWriteTextFile(pidFile, `${pid}\n`, 0o600);
    } catch {
      // ignore write errors
    }
  }

  const activityFile = path.join(dataDir, 'runtime-activity.json');

  function readRuntimeActivityFile() {
    if (!fs.existsSync(activityFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(activityFile, 'utf8'));
      const updatedMs = Date.parse(String(parsed?.updatedAt || ''));
      if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > 30 * 60 * 1000) {
        return null;
      }
      return {
        busy: Boolean(parsed?.busy) || Number(parsed?.activeTaskCount || 0) > 0,
        activeTask: typeof parsed?.activeTask === 'string' ? parsed.activeTask : '',
        activeTaskCount: Number.isFinite(Number(parsed?.activeTaskCount)) ? Number(parsed.activeTaskCount) : 0,
      };
    } catch {
      return null;
    }
  }

  function readRunningPid() {
    if (!fs.existsSync(pidFile)) return 0;
    try {
      const raw = fs.readFileSync(pidFile, 'utf8').trim();
      const firstLine = raw.split(/\r?\n/)[0]?.trim() || '';
      const pid = Number(firstLine);
      return Number.isInteger(pid) && pid > 0 && isPidAliveFn(pid) ? pid : 0;
    } catch {
      return 0;
    }
  }

  function readAutostartStatus() {
    const prefs = readOnboardingPrefs();
    if (platform === 'darwin') {
      const plistExists = fs.existsSync(launchAgentPath);
      return {
        autostartSupported: true,
        autostartEnabled: plistExists,
      };
    }
    if (platform === 'linux') {
      const unitExists = fs.existsSync(systemdUnitPath);
      const supported =
        prefs?.autostartSupported !== undefined ? Boolean(prefs.autostartSupported) : true;
      return {
        autostartSupported: supported,
        autostartEnabled: unitExists,
      };
    }
    return {
      autostartSupported: true,
      autostartEnabled: Boolean(prefs?.autostartEnabled),
    };
  }

  async function waitForProcessExit(targetPid) {
    const deadline = Date.now() + stopPollTimeoutMs;
    while (Date.now() < deadline) {
      const targetAlive = targetPid > 0 && isPidAliveFn(targetPid);
      const currentPid = readRunningPid();
      if (!targetAlive && currentPid === 0) {
        return true;
      }
      await sleepMs(stopPollIntervalMs);
    }
    return !(targetPid > 0 && isPidAliveFn(targetPid)) && readRunningPid() === 0;
  }

  async function waitForMcpPortRelease() {
    if (typeof fetchImpl !== 'function') return true;
    const deadline = Date.now() + portReleaseTimeoutMs;
    while (Date.now() < deadline) {
      const probe = await probeMcpHealth(fetchImpl, mcpHost, mcpPort, 300);
      if (!probe.healthy) return true;
      await sleepMs(stopPollIntervalMs);
    }
    const lastProbe = await probeMcpHealth(fetchImpl, mcpHost, mcpPort, 300);
    return !lastProbe.healthy;
  }

  async function checkLinuxSystemdAvailable() {
    if (systemdAvailableImpl) {
      return Boolean(await systemdAvailableImpl());
    }
    const res = await runHiddenAndWait(spawnImpl, 'systemctl', ['--user', '--version'], projectRoot, 4_000);
    return Boolean(res.ok);
  }

  async function syncMacOsAutostart(enableBoot) {
    const uid = uidResolver();
    const domainTarget = `gui/${uid}`;
    if (enableBoot) {
      const plist = buildMacOsLaunchAgentPlist({
        label: MACOS_LAUNCH_AGENT_LABEL,
        nodeExe: execPath,
        entryScript,
        projectRoot,
        logFile,
      });
      atomicWriteTextFile(launchAgentPath, plist, 0o644);
      // 先尝试卸载旧定义再加载新配置，确保换目录后 plist 生效
      await runHiddenAndWait(
        spawnImpl,
        'launchctl',
        ['bootout', `${domainTarget}/${MACOS_LAUNCH_AGENT_LABEL}`],
        projectRoot,
        6_000,
      );
      const bootRes = await runHiddenAndWait(
        spawnImpl,
        'launchctl',
        ['bootstrap', domainTarget, launchAgentPath],
        projectRoot,
        8_000,
      );
      writeOnboardingPrefs({ autostartEnabled: bootRes.ok, autostartSupported: true });
      return {
        ok: bootRes.ok,
        autostartSupported: true,
        autostartEnabled: bootRes.ok,
        autoStartOnBoot: bootRes.ok,
        launchAgentPath,
      };
    }

    if (launchAgentBelongsToOtherCopy()) {
      writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
      return {
        ok: true,
        autostartSupported: true,
        autostartEnabled: false,
        autoStartOnBoot: false,
        launchAgentPath,
        keptForOtherCopy: true,
      };
    }
    await runHiddenAndWait(
      spawnImpl,
      'launchctl',
      ['bootout', `${domainTarget}/${MACOS_LAUNCH_AGENT_LABEL}`],
      projectRoot,
      6_000,
    );
    if (fs.existsSync(launchAgentPath)) {
      try {
        fs.unlinkSync(launchAgentPath);
      } catch {
        // ignore remove error
      }
    }
    writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
    return {
      ok: true,
      autostartSupported: true,
      autostartEnabled: false,
      autoStartOnBoot: false,
      launchAgentPath,
    };
  }

  async function syncLinuxAutostart(enableBoot) {
    const supported = await checkLinuxSystemdAvailable();
    if (!supported) {
      writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: false });
      return {
        ok: false,
        autostartSupported: false,
        autostartEnabled: false,
        autoStartOnBoot: false,
        message: '当前 Linux 环境未启用用户态 systemd，暂不支持自动配置开机自启',
      };
    }

    if (enableBoot) {
      const unitText = buildLinuxSystemdUnit({
        nodeExe: execPath,
        entryScript,
        projectRoot,
      });
      atomicWriteTextFile(systemdUnitPath, unitText, 0o644);
      await runHiddenAndWait(spawnImpl, 'systemctl', ['--user', 'daemon-reload'], projectRoot, 6_000);
      const enableRes = await runHiddenAndWait(
        spawnImpl,
        'systemctl',
        ['--user', 'enable', '--now', LINUX_SYSTEMD_UNIT_NAME],
        projectRoot,
        8_000,
      );
      writeOnboardingPrefs({ autostartEnabled: enableRes.ok, autostartSupported: true });
      return {
        ok: enableRes.ok,
        autostartSupported: true,
        autostartEnabled: enableRes.ok,
        autoStartOnBoot: enableRes.ok,
        systemdUnitPath,
      };
    }

    await runHiddenAndWait(
      spawnImpl,
      'systemctl',
      ['--user', 'disable', '--now', LINUX_SYSTEMD_UNIT_NAME],
      projectRoot,
      8_000,
    );
    if (fs.existsSync(systemdUnitPath)) {
      try {
        fs.unlinkSync(systemdUnitPath);
      } catch {
        // ignore remove error
      }
    }
    await runHiddenAndWait(spawnImpl, 'systemctl', ['--user', 'daemon-reload'], projectRoot, 6_000);
    writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
    return {
      ok: true,
      autostartSupported: true,
      autostartEnabled: false,
      autoStartOnBoot: false,
      systemdUnitPath,
    };
  }

  function safeKillPid(pid, signal = 'SIGTERM') {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      killPidFn(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  return {
    instanceRootHash: expectedRootHash,

    async getStatus() {
      const pid = readRunningPid();
      const mcp = await probeMcpHealth(fetchImpl, mcpHost, mcpPort);
      const remoteHash =
        typeof mcp.data?.instanceRootHash === 'string' ? mcp.data.instanceRootHash.trim() : '';
      const foreignInstance = Boolean(mcp.healthy && remoteHash && remoteHash !== expectedRootHash);
      const ownMcpHealthy = Boolean(mcp.healthy && !foreignInstance);
      const foreignPid = foreignInstance && Number.isInteger(Number(mcp.data?.pid)) ? Number(mcp.data.pid) : null;

      const logState = readTailConnectionState(logFile);
      const running = pid > 0 || ownMcpHealthy;
      const startedAt = running
        ? normalizeStartedAt(ownMcpHealthy ? mcp.data?.startedAt : null) ||
          (pid > 0 ? readPidFileStartedAt() : null) ||
          lastStartedAt ||
          readPidFileStartedAt()
        : null;
      if (running && startedAt) {
        lastStartedAt = startedAt;
      } else if (!running) {
        lastStartedAt = null;
      }

      let connectionState = running ? '运行中' : '未运行';
      if (foreignInstance && !running) {
        connectionState = '检测到其他目录旧实例占用端口';
      } else if (running && ownMcpHealthy) {
        connectionState = logState === '已上线' ? '长连接与豆包服务均在线' : '服务在线';
      } else if (running && logState) {
        connectionState = logState;
      }

      const fileActivity = !ownMcpHealthy && pid > 0 ? readRuntimeActivityFile() : null;
      const busy = ownMcpHealthy ? Boolean(mcp.data?.busy) : Boolean(fileActivity?.busy);
      const activeTask = ownMcpHealthy
        ? typeof mcp.data?.activeTask === 'string'
          ? mcp.data.activeTask
          : ''
        : fileActivity?.activeTask || '';
      const activeTaskCount = ownMcpHealthy
        ? Number.isFinite(Number(mcp.data?.activeTaskCount))
          ? Number(mcp.data.activeTaskCount)
          : 0
        : fileActivity?.activeTaskCount || 0;

      const autostartState = readAutostartStatus();

      return {
        running,
        pid: pid || null,
        startedAt,
        mcpHealthy: ownMcpHealthy,
        instanceRootHash: expectedRootHash,
        foreignInstance,
        foreignInstanceHash: foreignInstance ? remoteHash : null,
        foreignPid,
        autostartEnabled: autostartState.autostartEnabled,
        autoStartOnBoot: autostartState.autostartEnabled,
        autostartSupported: autostartState.autostartSupported,
        busy,
        activeTask,
        activeTaskCount,
        connectionState,
        message: foreignInstance && !running
          ? '检测到另一个文件夹里的旧版飞书助手正在占用端口，启动时可平滑接管'
          : running
            ? `飞书助手正在后台运行（${connectionState}）`
            : '飞书助手当前未运行',
      };
    },

    async takeoverForeignInstance() {
      const mcp = await probeMcpHealth(fetchImpl, mcpHost, mcpPort);
      const remoteHash =
        typeof mcp.data?.instanceRootHash === 'string' ? mcp.data.instanceRootHash.trim() : '';
      if (!mcp.healthy || !remoteHash || remoteHash === expectedRootHash) {
        return { tookOver: false, released: true, foreignPid: null };
      }
      const foreignPid = Number(mcp.data?.pid) || 0;
      if (foreignPid > 0) {
        safeKillPid(foreignPid, 'SIGTERM');
      }
      let released = await waitForMcpPortRelease();
      if (!released && foreignPid > 0) {
        safeKillPid(foreignPid, 'SIGKILL');
        released = await waitForMcpPortRelease();
      }
      logger.info('已尝试平滑接管其他目录的旧实例', {
        foreignHash: remoteHash,
        foreignPid: foreignPid || null,
        released,
      });
      return {
        tookOver: Boolean(foreignPid > 0),
        released,
        foreignPid: foreignPid || null,
        foreignInstanceHash: remoteHash,
      };
    },

    async syncAutostart({ autostart = false, autoStartOnBoot } = {}) {
      const enableBoot = Boolean(autoStartOnBoot ?? autostart);
      if (platform === 'darwin') {
        return await syncMacOsAutostart(enableBoot);
      }
      if (platform === 'linux') {
        return await syncLinuxAutostart(enableBoot);
      }

      const resolvedNodeExe = resolveWindowsNodeExecutable({ execPath });
      if (enableBoot && fs.existsSync(installTaskPs1)) {
        const res = await runHiddenAndWait(
          spawnImpl,
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-WindowStyle',
            'Hidden',
            '-File',
            installTaskPs1,
            '-NodeExe',
            resolvedNodeExe,
          ],
          projectRoot,
          15_000,
        );
        writeOnboardingPrefs({ autostartEnabled: res.ok, autostartSupported: true });
        return { ok: res.ok, autostartSupported: true, autostartEnabled: res.ok, autoStartOnBoot: res.ok };
      }

      const removeRes = await removeOwnedWindowsTasks(spawnImpl, ['FeishuAgyBot'], projectRoot);
      writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
      return { ok: removeRes.ok, autostartSupported: true, autostartEnabled: false, autoStartOnBoot: false };
    },

    async startBackground({ autostart, autoStartOnBoot, takeoverForeign = false } = {}) {
      const priorAutostartEnabled = Boolean(readAutostartStatus().autostartEnabled);
      const autostartExplicit = autoStartOnBoot !== undefined || autostart !== undefined;
      const enableBoot = autostartExplicit
        ? Boolean(autoStartOnBoot ?? autostart)
        : priorAutostartEnabled;
      let taskInstalled = false;
      let startedViaTask = false;
      let spawnedPid = null;

      if (takeoverForeign) {
        await this.takeoverForeignInstance();
      }

      if (platform === 'win32') {
        const resolvedNodeExe = resolveWindowsNodeExecutable({ execPath });
        if (enableBoot && fs.existsSync(installTaskPs1)) {
          const installRes = await runHiddenAndWait(
            spawnImpl,
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-WindowStyle',
              'Hidden',
              '-File',
              installTaskPs1,
              '-StartNow',
              '-NodeExe',
              resolvedNodeExe,
            ],
            projectRoot,
            15_000,
          );
          taskInstalled = installRes.ok;
          startedViaTask = installRes.ok;
          if (!installRes.ok) {
            logger.warn('注册或启动开机自启计划任务未完全成功，将尝试按需计划任务或直接启动', {
              code: installRes.code,
              error: redactSensitive(installRes.error || ''),
            });
          }
        }

        if (!startedViaTask) {
          const useVbs = fs.existsSync(startVbs);
          const taskRes = await runWindowsScheduledTaskAction({
            taskName: 'FeishuAgyBotRun',
            execute: useVbs ? 'wscript.exe' : resolvedNodeExe,
            args: useVbs ? ['//B', startVbs, '--node-exe', resolvedNodeExe] : [entryScript, '--daemon'],
            workingDirectory: projectRoot,
            description: 'feishu-assistant 用户态静默后台服务',
            spawnImpl,
            timeoutMs: 15_000,
          });
          startedViaTask = taskRes.ok;
          if (!taskRes.ok) {
            logger.warn('用户态计划任务拉起后台服务失败，将回退到直接隐藏启动', {
              code: taskRes.code,
              error: redactSensitive(taskRes.error || ''),
            });
          }
        }

        if (!startedViaTask) {
          if (fs.existsSync(startVbs)) {
            await spawnBackgroundHidden(
              spawnImpl,
              'wscript.exe',
              ['//B', startVbs, '--node-exe', resolvedNodeExe],
              projectRoot,
              platform,
            );
          } else {
            await spawnBackgroundHidden(spawnImpl, resolvedNodeExe, [entryScript, '--daemon'], projectRoot, platform);
          }
        }
        if (enableBoot) {
          if (fs.existsSync(installTaskPs1) || autostartExplicit) {
            writeOnboardingPrefs({ autostartEnabled: Boolean(taskInstalled), autostartSupported: true });
          }
        } else if (autostartExplicit || !priorAutostartEnabled) {
          writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
        }
      } else {
        if (enableBoot) {
          const bootSync = await this.syncAutostart({ autoStartOnBoot: true });
          taskInstalled = Boolean(bootSync.ok && bootSync.autostartEnabled);
          startedViaTask = taskInstalled;
        } else if (autostartExplicit && priorAutostartEnabled) {
          await this.syncAutostart({ autoStartOnBoot: false });
        }
        if (startedViaTask) {
          // macOS launchctl bootstrap (RunAtLoad=true) 或 Linux systemctl enable --now 已由系统守护拉起，禁止重复直启导致 18920 端口碰撞
          const managedPid = readRunningPid();
          if (managedPid > 0) {
            spawnedPid = managedPid;
          } else {
            const mcp = await probeMcpHealth(fetchImpl, mcpHost, mcpPort, 300);
            const remoteHash =
              typeof mcp.data?.instanceRootHash === 'string' ? mcp.data.instanceRootHash.trim() : '';
            const remotePid =
              mcp.healthy && (!remoteHash || remoteHash === expectedRootHash) ? Number(mcp.data?.pid) || 0 : 0;
            if (remotePid > 0) {
              spawnedPid = remotePid;
            }
          }
        } else {
          const spawned = await spawnBackgroundHidden(
            spawnImpl,
            execPath,
            [entryScript, '--daemon'],
            projectRoot,
            platform,
          );
          spawnedPid = Number.isInteger(spawned?.pid) && spawned.pid > 0 ? spawned.pid : null;
          if (spawnedPid) {
            writePidFile(spawnedPid);
          }
        }
      }

      lastStartedAt = new Date().toISOString();
      const autostartState = readAutostartStatus();
      return {
        running: true,
        pid: spawnedPid,
        startedAt: lastStartedAt,
        autostartEnabled: platform === 'win32' ? enableBoot : autostartState.autostartEnabled,
        autoStartOnBoot: platform === 'win32' ? enableBoot : autostartState.autostartEnabled,
        autostartSupported: autostartState.autostartSupported,
        taskInstalled,
        startedViaTask,
        connectionState: '启动中',
        message: enableBoot
          ? '已开启开机静默自启，并在后台启动飞书助手'
          : '飞书助手已在后台启动',
      };
    },

    async stop() {
      let targetPid = readRunningPid();
      if (platform === 'win32' && fs.existsSync(stopPs1)) {
        await runHiddenAndWait(
          spawnImpl,
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-WindowStyle',
            'Hidden',
            '-File',
            stopPs1,
          ],
          projectRoot,
          12_000,
        );
      } else {
        // 先卸载/停止系统守护托管，避免 KeepAlive / Restart=on-failure 在 SIGTERM 后瞬间复活进程；保留 plist / unit 文件以维持用户开机自启偏好
        if (platform === 'darwin' && !launchAgentBelongsToOtherCopy()) {
          const uid = uidResolver();
          await runHiddenAndWait(
            spawnImpl,
            'launchctl',
            ['bootout', `gui/${uid}/${MACOS_LAUNCH_AGENT_LABEL}`],
            projectRoot,
            6_000,
          );
        } else if (platform === 'linux') {
          await runHiddenAndWait(
            spawnImpl,
            'systemctl',
            ['--user', 'stop', LINUX_SYSTEMD_UNIT_NAME],
            projectRoot,
            6_000,
          );
        }

        if (targetPid > 0) {
          safeKillPid(targetPid, 'SIGTERM');
        } else {
          // 兜底：若 PID 文件缺失，通过本目录 /healthz 拿到的同目录 PID 精准停止
          const mcp = await probeMcpHealth(fetchImpl, mcpHost, mcpPort, 500);
          const remoteHash =
            typeof mcp.data?.instanceRootHash === 'string' ? mcp.data.instanceRootHash.trim() : '';
          const ownRemotePid =
            mcp.healthy && (!remoteHash || remoteHash === expectedRootHash) ? Number(mcp.data?.pid) || 0 : 0;
          if (ownRemotePid > 0) {
            targetPid = ownRemotePid;
            safeKillPid(targetPid, 'SIGTERM');
          }
        }
      }

      if (targetPid > 0) {
        const exited = await waitForProcessExit(targetPid);
        if (!exited && platform !== 'win32') {
          safeKillPid(targetPid, 'SIGKILL');
          await waitForProcessExit(targetPid);
        }
      } else if (platform === 'win32') {
        await waitForProcessExit(0);
      }

      if (platform !== 'win32') {
        await waitForMcpPortRelease();
      }

      if (readRunningPid() === 0 && fs.existsSync(pidFile)) {
        try {
          fs.unlinkSync(pidFile);
        } catch {
          // ignore cleanup errors
        }
      }

      lastStartedAt = null;
      return {
        running: false,
        pid: null,
        startedAt: null,
        mcpHealthy: false,
        connectionState: '已停止',
        message: '已停止飞书助手后台服务',
      };
    },

    async restart(restartOptions = {}) {
      const opts = restartOptions && typeof restartOptions === 'object' ? { ...restartOptions } : {};
      if (opts.autoStartOnBoot === undefined && opts.autostart === undefined) {
        const inheritedAutostart = Boolean(readAutostartStatus().autostartEnabled);
        opts.autostart = inheritedAutostart;
        opts.autoStartOnBoot = inheritedAutostart;
      }
      await this.stop();
      return await this.startBackground(opts);
    },

    /**
     * 一键彻底停止并清理所有后台服务、隧道与开机自启计划任务，释放文件夹句柄便于移动或删除目录。
     */
    /**
     * 只停后台机器人服务并清掉它自己的开机自启 / 计划任务，不动正在使用的配置页（FeishuAgySetupWeb）。
     * 用于「移除本机技能」时清理只为豆包开的后台服务。
     */
    async uninstallBotService() {
      const removedTasks = [];
      await this.stop();
      if (platform === 'win32') {
        const botTasks = WINDOWS_SCHEDULED_TASKS.filter((name) => name !== 'FeishuAgySetupWeb');
        await removeOwnedWindowsTasks(spawnImpl, botTasks, projectRoot);
        removedTasks.push(...botTasks);
        writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
      } else if (platform === 'darwin') {
        await syncMacOsAutostart(false);
        removedTasks.push(MACOS_LAUNCH_AGENT_LABEL);
      } else if (platform === 'linux') {
        await syncLinuxAutostart(false);
        removedTasks.push(LINUX_SYSTEMD_UNIT_NAME);
      }
      if (fs.existsSync(pidFile)) {
        try {
          fs.unlinkSync(pidFile);
        } catch {
          // ignore cleanup errors
        }
      }
      return { ok: true, running: false, autostartEnabled: false, removedTasks };
    },

    async uninstallAll({ tunnelManager = null, onCloseSetupWeb = null, excludePid = 0, killSetupWeb = true } = {}) {
      const removedTasks = [];
      let tunnelStopped = false;
      let setupWebStopped = false;

      if (tunnelManager && typeof tunnelManager.stop === 'function') {
        try {
          await tunnelManager.stop();
          tunnelStopped = true;
        } catch {
          // best-effort tunnel stop
        }
      }

      await this.stop();

      // 停止独立的 setup-web 后台进程
      if (fs.existsSync(webStateFile)) {
        try {
          const webState = JSON.parse(fs.readFileSync(webStateFile, 'utf8'));
          const webPid = Number(webState?.pid) || 0;
          const protectedPid = Number(excludePid) || process.pid;
          if (killSetupWeb && webPid > 0 && webPid !== protectedPid && isPidAliveFn(webPid)) {
            safeKillPid(webPid, 'SIGTERM');
            setupWebStopped = true;
          }
        } catch {
          // ignore malformed web state
        }
        try {
          fs.unlinkSync(webStateFile);
        } catch {
          // ignore remove error
        }
      }

      if (typeof onCloseSetupWeb === 'function') {
        try {
          await onCloseSetupWeb();
          setupWebStopped = true;
        } catch {
          // best-effort close
        }
      }

      if (platform === 'win32') {
        if (fs.existsSync(uninstallTaskPs1)) {
          await runHiddenAndWait(
            spawnImpl,
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-WindowStyle',
              'Hidden',
              '-File',
              uninstallTaskPs1,
              '-StopBot',
              '-ExcludePid',
              String(Number(excludePid) || process.pid),
            ],
            projectRoot,
            15_000,
          );
          removedTasks.push(...WINDOWS_SCHEDULED_TASKS);
        } else {
          await removeOwnedWindowsTasks(spawnImpl, [...WINDOWS_SCHEDULED_TASKS], projectRoot);
          removedTasks.push(...WINDOWS_SCHEDULED_TASKS);
        }
        writeOnboardingPrefs({ autostartEnabled: false, autostartSupported: true });
      } else if (platform === 'darwin') {
        await syncMacOsAutostart(false);
        removedTasks.push(MACOS_LAUNCH_AGENT_LABEL);
      } else if (platform === 'linux') {
        await syncLinuxAutostart(false);
        removedTasks.push(LINUX_SYSTEMD_UNIT_NAME);
      }

      for (const staleFile of [pidFile, webStateFile, portsStateFile]) {
        if (fs.existsSync(staleFile)) {
          try {
            fs.unlinkSync(staleFile);
          } catch {
            // ignore cleanup errors
          }
        }
      }

      return {
        ok: true,
        running: false,
        autostartEnabled: false,
        tunnelStopped,
        setupWebStopped,
        removedTasks,
        message: '已停止全部后台服务并清理开机自启，现在可以安全移动或删除文件夹',
      };
    },
  };
}
