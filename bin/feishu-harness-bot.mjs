#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const MIN_NODE_MAJOR = 22;
export const NODE_DOWNLOAD_URL = 'https://nodejs.org/zh-cn/download';
export const MIRROR_NPM_REGISTRY = 'https://registry.npmmirror.com';

const INSTALL_LOCK_STALE_MS = 10 * 60 * 1000;
const INSTALL_WAIT_TIMEOUT_MS = 120 * 1000;
const INSTALL_POLL_INTERVAL_MS = 300;
const OFFICIAL_INSTALL_TIMEOUT_MS = 20_000;

export function checkNodeVersion(versionString = process.versions.node, minMajor = MIN_NODE_MAJOR) {
  const raw = String(versionString || '').replace(/^v/i, '').trim();
  const major = Number.parseInt(raw.split('.')[0] || '0', 10);
  const ok = Number.isInteger(major) && major >= minMajor;
  return {
    ok,
    current: raw || 'unknown',
    major: Number.isInteger(major) ? major : 0,
    minMajor,
    message: ok
      ? ''
      : `当前 Node.js 版本为 ${raw || '未知'}，需要 Node.js ${minMajor}.0.0 及以上版本。请前往 ${NODE_DOWNLOAD_URL} 下载安装后重试。`,
  };
}

export function parseBootstrapArgs(argv = process.argv.slice(2)) {
  const result = {
    command: 'setup',
    help: false,
    version: false,
    openBrowser: true,
    background: true,
    skipInstall: false,
    port: null,
    appId: '',
    urlFile: '',
    passthroughArgs: [],
  };

  const tokens = Array.isArray(argv) ? argv.map((item) => String(item ?? '')) : [];
  let idx = 0;

  if (tokens.length > 0 && !tokens[0].startsWith('-')) {
    const first = tokens[0].toLowerCase();
    if (first === 'setup' || first === 'web' || first === 'ui') {
      result.command = 'setup';
      idx = 1;
    } else if (first === 'start' || first === 'run') {
      result.command = 'start';
      idx = 1;
    } else if (first === 'mcp') {
      result.command = 'mcp';
      idx = 1;
    } else if (first === 'probe') {
      result.command = 'probe';
      idx = 1;
    } else if (first === 'pack-release' || first === 'pack') {
      result.command = 'pack-release';
      idx = 1;
    }
  }

  for (; idx < tokens.length; idx += 1) {
    const arg = tokens[idx];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    } else if (arg === '--no-browser') {
      result.openBrowser = false;
    } else if (arg === '--open-browser') {
      result.openBrowser = true;
    } else if (arg === '--foreground' || arg === '--no-background') {
      result.background = false;
    } else if (arg === '--background') {
      result.background = true;
    } else if (arg === '--skip-install') {
      result.skipInstall = true;
    } else if (arg === '--port' && tokens[idx + 1] !== undefined) {
      const parsed = Number(tokens[idx + 1]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        result.port = parsed;
      }
      idx += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        result.port = parsed;
      }
    } else if (arg === '--app-id' && tokens[idx + 1] !== undefined) {
      result.appId = tokens[idx + 1].trim();
      idx += 1;
    } else if (arg.startsWith('--app-id=')) {
      result.appId = arg.slice('--app-id='.length).trim();
    } else if (arg === '--url-file' && tokens[idx + 1] !== undefined) {
      result.urlFile = tokens[idx + 1].trim();
      idx += 1;
    } else if (arg.startsWith('--url-file=')) {
      result.urlFile = arg.slice('--url-file='.length).trim();
    } else {
      result.passthroughArgs.push(arg);
    }
  }

  return result;
}

export function formatHelpText() {
  return [
    'feishu-harness-bot 一键启动入口（零命令行可视化配置）',
    '',
    '用法：',
    '  npx feishu-harness-bot                  # 默认：补齐依赖、后台拉起配置中心并打开系统默认浏览器',
    '  node bin/feishu-harness-bot.mjs [命令] [选项]',
    '',
    '命令：',
    '  setup (默认)    后台拉起可视化配置中心并自动打开系统默认浏览器',
    '  probe           只读扫描本机已登录的国内外 AI 编程引擎（支持 --json）',
    '  start           直接启动飞书助手主服务（未配置时自动转到可视化配置页）',
    '  mcp             仅启动飞书豆包工作伙伴 MCP 服务',
    '  pack-release    打包面向普通用户的干净发布压缩包（dist/feishu-assistant-release.zip）',
    '',
    '常用选项：',
    '  --port <端口>       指定配置中心监听端口（默认 18921）',
    '  --app-id <编号>     预填公开的飞书应用编号（cli_xxxxxxxxxxxxxxxx）',
    '  --url-file <路径>   将带本机口令的配置页地址写入指定文件',
    '  --no-browser        拉起后台配置中心但不自动打开浏览器',
    '  --foreground        前台运行配置中心（不转后台守护）',
    '  --skip-install      跳过自动检测并安装运行依赖',
    '  -v, --version       查看当前版本号',
    '  -h, --help          查看本帮助信息',
  ].join('\n');
}

export function readPackageVersion(projectRoot = PROJECT_ROOT) {
  try {
    const pkgPath = path.join(path.resolve(projectRoot), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg?.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

export function hasRuntimeDependencies(projectRoot = PROJECT_ROOT) {
  const resolvedRoot = path.resolve(projectRoot);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  let depNames = [];
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.dependencies && typeof pkg.dependencies === 'object') {
        depNames = Object.keys(pkg.dependencies).filter(Boolean);
      }
    } catch {
      depNames = [];
    }
  }
  if (depNames.length === 0) {
    depNames = ['@larksuiteoapi/node-sdk'];
  }
  return depNames.every((depName) => {
    const depPkgPath = path.join(resolvedRoot, 'node_modules', ...depName.split('/'), 'package.json');
    return fs.existsSync(depPkgPath);
  });
}

export function resolveNpmCommand({
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
  existsSyncImpl = fs.existsSync,
} = {}) {
  const installArgs = ['install', '--no-audit', '--no-fund'];
  const npmExecPath = String(env?.npm_execpath || '').trim();
  if (npmExecPath && npmExecPath.endsWith('.js') && existsSyncImpl(npmExecPath)) {
    return {
      command: execPath,
      args: [npmExecPath, ...installArgs],
    };
  }

  const nodeDir = path.dirname(execPath);
  const bundledNpmCandidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of bundledNpmCandidates) {
    if (existsSyncImpl(candidate)) {
      return {
        command: execPath,
        args: [candidate, ...installArgs],
      };
    }
  }

  if (platform === 'win32') {
    return {
      command: env?.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `npm.cmd ${installArgs.join(' ')}`],
    };
  }

  return {
    command: 'npm',
    args: installArgs,
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPathEnhancedEnv({ execPath = process.execPath, platform = process.platform, env = process.env } = {}) {
  const nextEnv = { ...(env || {}) };
  const nodeDir = execPath ? path.dirname(execPath) : '';
  const sep = platform === 'win32' ? ';' : ':';
  const extras = [];
  if (nodeDir) extras.push(nodeDir);
  if (platform === 'win32' && nextEnv.APPDATA) {
    extras.push(path.join(nextEnv.APPDATA, 'npm'));
  }
  const currentPath = nextEnv.PATH || nextEnv.Path || '';
  const merged = [...extras, currentPath].filter(Boolean).join(sep);
  nextEnv.PATH = merged;
  if (platform === 'win32') {
    nextEnv.Path = merged;
  }
  return nextEnv;
}

function runCommandAsync(command, args, { cwd, env, spawnImpl = spawn, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    let stderr = '';
    let stdout = '';
    let settled = false;
    let timedOut = false;
    const child = spawnImpl(command, args, {
      cwd,
      ...(env ? { env } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore kill error
            }
            finish({ ok: false, code: -1, timedOut: true, stdout, stderr: stderr || 'timeout' });
          }, timeoutMs)
        : null;
    timer?.unref?.();
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
    }
    child.on('error', (err) => {
      finish({ ok: false, code: -1, timedOut, stdout, stderr: err?.message || String(err) });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0 && !timedOut, code: code ?? -1, timedOut, stdout, stderr });
    });
  });
}

function tryAcquireInstallLock(lockFilePath) {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  try {
    const fd = fs.openSync(lockFilePath, 'wx');
    fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      return false;
    }
    try {
      const stat = fs.statSync(lockFilePath);
      if (Date.now() - stat.mtimeMs > INSTALL_LOCK_STALE_MS) {
        fs.rmSync(lockFilePath, { force: true });
        const fd = fs.openSync(lockFilePath, 'wx');
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
        fs.closeSync(fd);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }
}

function releaseInstallLock(lockFilePath) {
  try {
    fs.rmSync(lockFilePath, { force: true });
  } catch {
    // ignore cleanup failure
  }
}

export async function ensureDependencies({
  projectRoot = PROJECT_ROOT,
  skipInstall = false,
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  spawnImpl = spawn,
  runInstallImpl,
  stdout = process.stdout,
  waitTimeoutMs = INSTALL_WAIT_TIMEOUT_MS,
  pollIntervalMs = INSTALL_POLL_INTERVAL_MS,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  if (skipInstall || hasRuntimeDependencies(resolvedRoot)) {
    return { installed: false, skipped: true };
  }

  const lockFilePath = path.join(resolvedRoot, 'data', 'bootstrap-install.lock');
  const acquired = tryAcquireInstallLock(lockFilePath);

  if (!acquired) {
    const deadline = Date.now() + waitTimeoutMs;
    while (Date.now() <= deadline) {
      if (hasRuntimeDependencies(resolvedRoot)) {
        return { installed: false, waited: true };
      }
      if (!fs.existsSync(lockFilePath)) {
        break;
      }
      await sleepMs(pollIntervalMs);
    }
    if (hasRuntimeDependencies(resolvedRoot)) {
      return { installed: false, waited: true };
    }
    if (!tryAcquireInstallLock(lockFilePath)) {
      throw new Error('已有另一个启动窗口正在安装运行依赖，请稍候片刻后重试。');
    }
  }

  try {
    if (hasRuntimeDependencies(resolvedRoot)) {
      return { installed: false, skipped: true };
    }

    stdout?.write?.('首次启动正在后台补齐运行依赖，请稍候…\n');
    let usedMirror = false;
    let result;
    if (runInstallImpl) {
      result = await runInstallImpl({ projectRoot: resolvedRoot });
    } else {
      const childEnv = buildPathEnhancedEnv({ execPath, platform, env });
      const npmCmd = resolveNpmCommand({ execPath, platform, env: childEnv });
      result = await runCommandAsync(npmCmd.command, npmCmd.args, {
        cwd: resolvedRoot,
        env: childEnv,
        spawnImpl,
        timeoutMs: OFFICIAL_INSTALL_TIMEOUT_MS,
      });

      if (!result || !result.ok) {
        usedMirror = true;
        stdout?.write?.(`官方源安装受阻，正在切换国内镜像 (${MIRROR_NPM_REGISTRY}) 重试…\n`);
        const mirrorArgs =
          platform === 'win32' && !npmCmd.args[0]?.endsWith('.js')
            ? ['/d', '/s', '/c', `npm.cmd install --no-audit --no-fund --registry=${MIRROR_NPM_REGISTRY}`]
            : [...npmCmd.args, `--registry=${MIRROR_NPM_REGISTRY}`];
        result = await runCommandAsync(npmCmd.command, mirrorArgs, {
          cwd: resolvedRoot,
          env: childEnv,
          spawnImpl,
        });
      }
    }

    if (!result || !result.ok) {
      const detail = String(result?.stderr || result?.stdout || '').trim().slice(0, 400);
      throw new Error(
        `自动安装依赖失败（退出码 ${result?.code ?? -1}）。请检查网络连接后重试。${detail ? `\n${detail}` : ''}`,
      );
    }

    return { installed: true, skipped: false, usedMirror };
  } finally {
    releaseInstallLock(lockFilePath);
  }
}

export function buildSetupForwardArgs(parsedArgs) {
  const args = ['--setup-web'];
  if (parsedArgs.background) {
    args.push('--background');
  }
  if (parsedArgs.openBrowser) {
    args.push('--open-browser');
  }
  if (parsedArgs.port !== null && parsedArgs.port !== undefined) {
    args.push('--port', String(parsedArgs.port));
  }
  if (parsedArgs.appId) {
    args.push('--app-id', parsedArgs.appId);
  }
  if (parsedArgs.urlFile) {
    args.push('--url-file', parsedArgs.urlFile);
  }
  if (Array.isArray(parsedArgs.passthroughArgs) && parsedArgs.passthroughArgs.length > 0) {
    args.push(...parsedArgs.passthroughArgs);
  }
  return args;
}

function runSubScript(scriptPath, args, { cwd, execPath = process.execPath, platform = process.platform, env = process.env, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const childEnv = buildPathEnhancedEnv({ execPath, platform, env });
    const child = spawnImpl(execPath, [scriptPath, ...args], {
      cwd,
      env: childEnv,
      windowsHide: true,
      stdio: 'inherit',
    });
    child.on('error', (err) => {
      resolve({ ok: false, code: 1, error: err?.message || String(err) });
    });
    child.on('close', (code) => {
      resolve({ ok: code === 0, code: code ?? 1 });
    });
  });
}

export async function runBootstrapCli(
  argv = process.argv.slice(2),
  {
    projectRoot = PROJECT_ROOT,
    nodeVersion = process.versions.node,
    platform = process.platform,
    execPath = process.execPath,
    env = process.env,
    spawnImpl = spawn,
    runInstallImpl,
    runMainImpl,
    runScriptImpl,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  const parsed = parseBootstrapArgs(argv);

  if (parsed.help) {
    stdout?.write?.(`${formatHelpText()}\n`);
    return { exitCode: 0, action: 'help' };
  }

  if (parsed.version) {
    stdout?.write?.(`${readPackageVersion(projectRoot)}\n`);
    return { exitCode: 0, action: 'version' };
  }

  const versionCheck = checkNodeVersion(nodeVersion);
  if (!versionCheck.ok) {
    stderr?.write?.(`${versionCheck.message}\n`);
    return { exitCode: 1, action: 'node-version-error', error: versionCheck.message };
  }

  const resolvedRoot = path.resolve(projectRoot);
  const executeScript = runScriptImpl || ((scriptPath, scriptArgs) =>
    runSubScript(scriptPath, scriptArgs, { cwd: resolvedRoot, execPath, spawnImpl }));

  if (parsed.command === 'probe') {
    const probeScript = path.join(resolvedRoot, 'skill', 'feishu-harness-bot', 'scripts', 'probe-harnesses.mjs');
    const res = await executeScript(probeScript, parsed.passthroughArgs);
    return { exitCode: res.code ?? (res.ok ? 0 : 1), action: 'probe' };
  }

  if (parsed.command === 'pack-release') {
    const packScript = path.join(resolvedRoot, 'ops', 'pack-release.mjs');
    const res = await executeScript(packScript, parsed.passthroughArgs);
    return { exitCode: res.code ?? (res.ok ? 0 : 1), action: 'pack-release' };
  }

  await ensureDependencies({
    projectRoot: resolvedRoot,
    skipInstall: parsed.skipInstall,
    platform,
    execPath,
    env,
    spawnImpl,
    runInstallImpl,
    stdout,
  });

  let forwardArgs;
  if (parsed.command === 'mcp') {
    forwardArgs = ['--mcp-only', ...parsed.passthroughArgs];
  } else if (parsed.command === 'start') {
    forwardArgs = [...parsed.passthroughArgs];
  } else {
    forwardArgs = buildSetupForwardArgs(parsed);
  }

  if (runMainImpl) {
    await runMainImpl(forwardArgs, { projectRoot: resolvedRoot, command: parsed.command });
    return { exitCode: 0, action: parsed.command, forwardArgs };
  }

  const entryUrl = new URL('../src/index.mjs', import.meta.url);
  const { main } = await import(entryUrl.href);
  await main(forwardArgs);
  return { exitCode: 0, action: parsed.command, forwardArgs };
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(path.resolve(__filename));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectInvocation()) {
  runBootstrapCli(process.argv.slice(2))
    .then((result) => {
      if (result.exitCode !== 0) {
        process.exit(result.exitCode);
      }
    })
    .catch((err) => {
      process.stderr.write(`启动失败：${err?.message || String(err)}\n`);
      process.exit(1);
    });
}
