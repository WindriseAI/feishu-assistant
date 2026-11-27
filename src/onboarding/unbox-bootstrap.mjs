#!/usr/bin/env node
/**
 * 零外部依赖的首次拆箱秒开引导模块（仅使用 Node.js 内置模块）。
 *
 * 解决首次下载 ZIP 解压后可能遇到的 4 类致命体验问题：
 * 1. 缺 node_modules 时不静默报错退出：在 0.5 秒内拉起本地轻量进度页，后台执行 npm 安装；
 * 2. 官方源连接慢或超时时自动切换 registry.npmmirror.com 国内镜像重试，完成后无缝跳转正式控制页；
 * 3. 18921 / 18920 端口被其他软件占用时自动顺延空闲回环端口并持久化端口状态文件，绝不崩溃；
 * 4. 提供 getSafeDefaultChatDir，默认在 data/chat-workspace 创建干净工作目录，避免落入系统主目录。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyFeishuNoProxyEnv, buildFeishuDirectEnv } from '../infra/network-proxy.mjs';
import { isDirectRun as isDirectRunOf } from '../infra/direct-run.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export const MIN_NODE_MAJOR = 22;
export const DEFAULT_WEB_PORT = 18921;
export const DEFAULT_MCP_PORT = 18920;
export const DEFAULT_PORT_SCAN_ATTEMPTS = 40;
export const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/';
export const MIRROR_NPM_REGISTRY = 'https://registry.npmmirror.com/';
export const DEFAULT_OFFICIAL_INSTALL_TIMEOUT_MS = 25_000;
export const DEFAULT_MIRROR_INSTALL_TIMEOUT_MS = 180_000;
const INSTALL_LOCK_STALE_MS = 10 * 60 * 1000;

const MACOS_PROTECTED_SUBDIRS = new Set([
  'desktop',
  'documents',
  'downloads',
  'library',
  'pictures',
  'movies',
  'music',
]);

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atomicWriteJson(filePath, data) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const body = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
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

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function appendBootstrapLog(logFile, line) {
  if (!logFile) return;
  try {
    const resolved = path.resolve(logFile);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const stamp = new Date().toISOString();
    fs.appendFileSync(resolved, `[${stamp}] ${String(line)}\n`, 'utf8');
  } catch {
    // ignore log write failures
  }
}

/**
 * 校验 Node.js 主版本号是否满足要求（>= 22）。
 */
export function checkNodeMajorVersion(versionString = process.versions.node) {
  const raw = String(versionString || '').replace(/^v/i, '');
  const major = Number.parseInt(raw.split('.')[0], 10);
  const ok = Number.isInteger(major) && major >= MIN_NODE_MAJOR;
  return {
    ok,
    major: Number.isInteger(major) ? major : 0,
    version: raw,
    minMajor: MIN_NODE_MAJOR,
    message: ok
      ? ''
      : `当前 Node.js 版本为 ${raw || '未知'}，需要 Node.js ${MIN_NODE_MAJOR} 或以上版本。请前往 https://nodejs.org/zh-cn/download 更新后再试。`,
  };
}

/**
 * 判断某个路径是否指向系统主目录、磁盘根目录或 macOS 隐私弹窗高危目录。
 */
export function isUnsafeHomeOrRootDir(
  targetPath,
  { homeDir = os.homedir(), platform = process.platform } = {},
) {
  if (!targetPath || !String(targetPath).trim()) return true;
  const resolved = path.resolve(String(targetPath).trim());
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true;

  if (homeDir && String(homeDir).trim()) {
    const resolvedHome = path.resolve(String(homeDir).trim());
    const cmpA = platform === 'win32' ? resolved.toLowerCase() : resolved;
    const cmpHome = platform === 'win32' ? resolvedHome.toLowerCase() : resolvedHome;
    if (cmpA === cmpHome) return true;

    const rel = path.relative(resolvedHome, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const firstSeg = rel.split(/[\\/]/)[0]?.toLowerCase() || '';
      if (MACOS_PROTECTED_SUBDIRS.has(firstSeg)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 需求 5：获取或创建默认安全聊天工作目录（data/chat-workspace）。
 * 避免默认工作目录落入系统主目录（~）触发 macOS 隐私授权弹窗风暴或 omp 扫描报错。
 */
export function getSafeDefaultChatDir({
  projectRoot = PROJECT_ROOT,
  dataDir,
  env = process.env,
  create = true,
  subdir = 'chat-workspace',
  homeDir = os.homedir(),
  platform = process.platform,
  allowExplicitHome = false,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const resolvedDataDir = dataDir
    ? path.resolve(dataDir)
    : env?.DATA_DIR && String(env.DATA_DIR).trim()
      ? path.isAbsolute(String(env.DATA_DIR).trim())
        ? path.resolve(String(env.DATA_DIR).trim())
        : path.resolve(resolvedRoot, String(env.DATA_DIR).trim())
      : path.join(resolvedRoot, 'data');

  const explicitRaw = String(env?.DEFAULT_WORK_DIR || '').trim();
  if (explicitRaw) {
    const explicitPath = path.isAbsolute(explicitRaw)
      ? path.resolve(explicitRaw)
      : path.resolve(resolvedRoot, explicitRaw);
    const unsafe = !allowExplicitHome && isUnsafeHomeOrRootDir(explicitPath, { homeDir, platform });
    if (!unsafe && fs.existsSync(explicitPath) && fs.statSync(explicitPath).isDirectory()) {
      return explicitPath;
    }
  }

  const safeSubdir = String(subdir || 'chat-workspace').replace(/[\\/.]+/g, (m) =>
    m.includes('..') ? '' : m,
  ) || 'chat-workspace';
  const safeDir = path.resolve(resolvedDataDir, safeSubdir);
  const relCheck = path.relative(resolvedDataDir, safeDir);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`非法的默认聊天工作目录：${safeDir}`);
  }

  if (create) {
    fs.mkdirSync(safeDir, { recursive: true });
  }
  return safeDir;
}

/**
 * 检测项目运行所需依赖是否齐全。
 * 优先按 package.json 中声明的 dependencies 逐项核验，兜底核验 @larksuiteoapi/node-sdk。
 */
export function checkRuntimeDependencies(projectRoot = PROJECT_ROOT) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  let depNames = ['@larksuiteoapi/node-sdk'];

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const keys = Object.keys(pkg?.dependencies || {});
      if (keys.length > 0) {
        depNames = keys;
      }
    } catch {
      // fallback to core sdk check
    }
  }

  const missing = [];
  for (const dep of depNames) {
    const depPkgPath = path.join(resolvedRoot, 'node_modules', ...dep.split('/'), 'package.json');
    if (!fs.existsSync(depPkgPath)) {
      missing.push(dep);
    }
  }

  return {
    ready: missing.length === 0,
    checkedCount: depNames.length,
    missing,
  };
}

/**
 * 探测指定回环端口当前是否空闲可绑定。
 */
export function isLoopbackPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve(false);
      return;
    }
    const tester = net.createServer();
    tester.unref();
    tester.once('error', () => {
      resolve(false);
    });
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    try {
      tester.listen({ host, port, exclusive: true });
    } catch {
      resolve(false);
    }
  });
}

function allocateEphemeralLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.once('listening', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
    server.listen({ host, port: 0, exclusive: true });
  });
}

/**
 * 需求 2：从首选端口开始自动顺延探活空闲回环端口，全部占用时回退系统随机空闲端口，绝不崩溃。
 */
export async function findAvailableLoopbackPort({
  preferredPort = DEFAULT_WEB_PORT,
  maxAttempts = DEFAULT_PORT_SCAN_ATTEMPTS,
  host = '127.0.0.1',
  excludePorts = [],
  probePortImpl = isLoopbackPortAvailable,
} = {}) {
  const basePort = Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort <= 65535
    ? preferredPort
    : DEFAULT_WEB_PORT;
  const attemptsLimit = Math.max(1, Math.min(200, Number(maxAttempts) || DEFAULT_PORT_SCAN_ATTEMPTS));
  const excluded = new Set(
    (Array.isArray(excludePorts) ? excludePorts : []).filter((p) => Number.isInteger(p) && p > 0),
  );

  let attempts = 0;
  for (let offset = 0; offset < attemptsLimit; offset += 1) {
    const candidate = basePort + offset;
    if (candidate > 65535) break;
    if (excluded.has(candidate)) continue;
    attempts += 1;
    const free = await probePortImpl(candidate, host);
    if (free) {
      return {
        port: candidate,
        preferredPort: basePort,
        shifted: candidate !== basePort,
        attempts,
        fallbackEphemeral: false,
      };
    }
  }

  const ephemeralPort = await allocateEphemeralLoopbackPort(host);
  return {
    port: ephemeralPort,
    preferredPort: basePort,
    shifted: ephemeralPort !== basePort,
    attempts: attempts + 1,
    fallbackEphemeral: true,
  };
}

/**
 * 探测已有本机服务是否健康在线。
 */
export async function probeServiceHealth({
  port,
  expectedService = '',
  pathName = '/healthz',
  timeoutMs = 1200,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!Number.isInteger(port) || port <= 0 || typeof fetchImpl !== 'function') {
    return false;
  }
  try {
    const resp = await fetchImpl(`http://127.0.0.1:${port}${pathName}`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp || !resp.ok) return false;
    const data = await resp.json().catch(() => null);
    if (!data || data.ok !== true) return false;
    if (expectedService && data.service && data.service !== expectedService) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveRuntimePortsStatePath({
  projectRoot = PROJECT_ROOT,
  dataDir,
  stateFilePath,
} = {}) {
  if (stateFilePath && String(stateFilePath).trim()) {
    return path.resolve(String(stateFilePath).trim());
  }
  const baseDataDir = dataDir
    ? path.resolve(dataDir)
    : path.join(path.resolve(projectRoot || PROJECT_ROOT), 'data');
  return path.join(baseDataDir, 'runtime-ports.json');
}

/**
 * 读取指定服务的已持久化端口状态。
 */
export function readRuntimePortsState(stateFilePath) {
  const parsed = readJsonSafe(stateFilePath);
  if (!parsed || typeof parsed.services !== 'object') {
    return { updatedAt: '', services: {} };
  }
  return {
    updatedAt: String(parsed.updatedAt || ''),
    services: parsed.services,
  };
}

/**
 * 更新指定服务的运行端口状态文件（原子写入，不覆盖其他服务条目）。
 */
export function writeRuntimePortState(stateFilePath, serviceName, record) {
  const existing = readRuntimePortsState(stateFilePath);
  const now = new Date().toISOString();
  const next = {
    updatedAt: now,
    services: {
      ...existing.services,
      [serviceName]: {
        ...record,
        updatedAt: now,
      },
    },
  };
  atomicWriteJson(stateFilePath, next);
  return next;
}

/**
 * 需求 2：为单个服务（如 18921 控制中心或 18920 豆包 MCP）做端口探活与自动顺延，并更新状态文件。
 */
export async function resolveServicePortWithState({
  serviceName = 'onboarding-web',
  expectedHealthService = '',
  preferredPort = DEFAULT_WEB_PORT,
  projectRoot = PROJECT_ROOT,
  dataDir,
  stateFilePath,
  host = '127.0.0.1',
  maxAttempts = DEFAULT_PORT_SCAN_ATTEMPTS,
  excludePorts = [],
  reuseIfHealthy = true,
  probePortImpl = isLoopbackPortAvailable,
  probeHealthImpl = probeServiceHealth,
  pid = process.pid,
  metadata = {},
} = {}) {
  const targetStatePath = resolveRuntimePortsStatePath({ projectRoot, dataDir, stateFilePath });

  if (reuseIfHealthy) {
    const existing = readRuntimePortsState(targetStatePath);
    const saved = existing.services?.[serviceName];
    const candidatePorts = [];
    if (saved && Number.isInteger(saved.port) && saved.port > 0) {
      candidatePorts.push(saved.port);
    }
    if (!candidatePorts.includes(preferredPort)) {
      candidatePorts.push(preferredPort);
    }

    for (const candidate of candidatePorts) {
      const alive = await probeHealthImpl({
        port: candidate,
        expectedService: expectedHealthService,
      });
      if (alive) {
        const record = {
          preferredPort,
          port: candidate,
          shifted: candidate !== preferredPort,
          reused: true,
          host,
          pid: saved?.pid || pid,
          ...metadata,
        };
        writeRuntimePortState(targetStatePath, serviceName, record);
        return {
          ...record,
          stateFilePath: targetStatePath,
        };
      }
    }
  }

  const allocated = await findAvailableLoopbackPort({
    preferredPort,
    maxAttempts,
    host,
    excludePorts,
    probePortImpl,
  });

  const record = {
    preferredPort: allocated.preferredPort,
    port: allocated.port,
    shifted: allocated.shifted,
    reused: false,
    attempts: allocated.attempts,
    fallbackEphemeral: allocated.fallbackEphemeral,
    host,
    pid,
    ...metadata,
  };
  writeRuntimePortState(targetStatePath, serviceName, record);

  return {
    ...record,
    stateFilePath: targetStatePath,
  };
}

/**
 * 一次性协调 18921（控制中心）与 18920（豆包 MCP）端口，自动顺延并避免二者冲突。
 */
export async function allocateAssistantPorts({
  projectRoot = PROJECT_ROOT,
  dataDir,
  stateFilePath,
  preferredWebPort = DEFAULT_WEB_PORT,
  preferredMcpPort = DEFAULT_MCP_PORT,
  maxAttempts = DEFAULT_PORT_SCAN_ATTEMPTS,
  reuseIfHealthy = false,
  probePortImpl = isLoopbackPortAvailable,
  probeHealthImpl = probeServiceHealth,
} = {}) {
  const targetStatePath = resolveRuntimePortsStatePath({ projectRoot, dataDir, stateFilePath });
  const web = await resolveServicePortWithState({
    serviceName: 'onboarding-web',
    expectedHealthService: 'feishu-onboarding-web',
    preferredPort: preferredWebPort,
    projectRoot,
    dataDir,
    stateFilePath: targetStatePath,
    maxAttempts,
    reuseIfHealthy,
    probePortImpl,
    probeHealthImpl,
  });

  const mcp = await resolveServicePortWithState({
    serviceName: 'doubao-mcp',
    expectedHealthService: '',
    preferredPort: preferredMcpPort,
    projectRoot,
    dataDir,
    stateFilePath: targetStatePath,
    maxAttempts,
    excludePorts: [web.port],
    reuseIfHealthy,
    probePortImpl,
    probeHealthImpl,
  });

  return {
    web,
    mcp,
    stateFilePath: targetStatePath,
  };
}

/**
 * 解析用于执行 npm install 的命令规格。
 * 优先直接用当前 node 可执行文件调用 npm-cli.js，彻底规避 Windows 含空格或中文括号路径下的 cmd 引号解析问题。
 */
export function resolveNpmCliSpec({
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
  existsSyncImpl = fs.existsSync,
  registry = '',
} = {}) {
  const installArgs = ['install', '--no-audit', '--no-fund', '--prefer-offline'];
  if (registry) {
    installArgs.push(`--registry=${registry}`);
  }

  const npmExecPath = String(env?.npm_execpath || '').trim();
  if (npmExecPath && npmExecPath.endsWith('.js') && existsSyncImpl(npmExecPath)) {
    return {
      command: execPath,
      args: [npmExecPath, ...installArgs],
      directNode: true,
    };
  }

  const nodeDir = path.dirname(execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (existsSyncImpl(candidate)) {
      return {
        command: execPath,
        args: [candidate, ...installArgs],
        directNode: true,
      };
    }
  }

  if (platform === 'win32') {
    return {
      command: 'npm.cmd',
      args: installArgs,
      directNode: false,
      shell: false,
    };
  }

  return {
    command: 'npm',
    args: installArgs,
    directNode: false,
  };
}

function runSingleNpmAttempt({
  projectRoot,
  registry,
  timeoutMs,
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  spawnImpl = spawn,
  existsSyncImpl = fs.existsSync,
  onOutput,
}) {
  return new Promise((resolve) => {
    const spec = resolveNpmCliSpec({ execPath, platform, env, existsSyncImpl, registry });
    const childEnv = buildFeishuDirectEnv(env, {
      extraNoProxy: registry.includes('npmmirror.com') ? ['registry.npmmirror.com', '.npmmirror.com'] : [],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    let child;
    try {
      child = spawnImpl(spec.command, spec.args, {
        cwd: projectRoot,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        code: -1,
        timedOut: false,
        registry,
        stdout: '',
        stderr: err?.message || String(err),
      });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore kill error
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore force kill error
        }
      }, 1500).unref?.();

      finish({
        ok: false,
        code: -1,
        timedOut: true,
        registry,
        stdout,
        stderr: stderr || `安装超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`,
      });
    }, Math.max(50, Number(timeoutMs) || DEFAULT_OFFICIAL_INSTALL_TIMEOUT_MS));
    timer.unref?.();

    const handleChunk = (chunk, isErr) => {
      const text = chunk.toString('utf8');
      if (isErr) stderr += text;
      else stdout += text;
      if (typeof onOutput === 'function') {
        const cleanLine = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .pop();
        if (cleanLine) {
          onOutput(cleanLine.slice(0, 180));
        }
      }
    };

    child.stdout?.on('data', (chunk) => handleChunk(chunk, false));
    child.stderr?.on('data', (chunk) => handleChunk(chunk, true));
    child.on('error', (err) => {
      finish({
        ok: false,
        code: -1,
        timedOut,
        registry,
        stdout,
        stderr: err?.message || String(err),
      });
    });
    child.on('close', (code) => {
      finish({
        ok: code === 0 && !timedOut,
        code: code ?? -1,
        timedOut,
        registry,
        stdout,
        stderr,
      });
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
    if (err?.code !== 'EEXIST') return false;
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
    // ignore cleanup error
  }
}

/**
 * 需求 1：后台执行 npm 依赖安装，官方源超时或失败自动切换 registry.npmmirror.com 国内镜像。
 */
export async function installDependenciesWithMirrorFallback({
  projectRoot = PROJECT_ROOT,
  officialRegistry = OFFICIAL_NPM_REGISTRY,
  mirrorRegistry = MIRROR_NPM_REGISTRY,
  officialTimeoutMs = DEFAULT_OFFICIAL_INSTALL_TIMEOUT_MS,
  mirrorTimeoutMs = DEFAULT_MIRROR_INSTALL_TIMEOUT_MS,
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  spawnImpl = spawn,
  existsSyncImpl = fs.existsSync,
  runAttemptImpl,
  onProgress,
  logFile = '',
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const startedAt = Date.now();
  const lockFilePath = path.join(resolvedRoot, 'data', 'unbox-install.lock');

  if (checkRuntimeDependencies(resolvedRoot).ready) {
    return {
      ok: true,
      skipped: true,
      usedMirror: false,
      registry: '',
      attempts: [],
      durationMs: 0,
      error: '',
    };
  }

  const acquired = tryAcquireInstallLock(lockFilePath);
  if (!acquired) {
    onProgress?.({
      phase: 'installing',
      progress: 35,
      title: '检测到另一个窗口正在准备运行组件',
      detail: '正在等待现有安装完成，请稍候。',
    });
    const waitDeadline = Date.now() + 90_000;
    while (Date.now() < waitDeadline) {
      if (checkRuntimeDependencies(resolvedRoot).ready) {
        return {
          ok: true,
          skipped: true,
          waited: true,
          usedMirror: false,
          registry: '',
          attempts: [],
          durationMs: Date.now() - startedAt,
          error: '',
        };
      }
      if (!fs.existsSync(lockFilePath)) break;
      await sleepMs(300);
    }
    if (!tryAcquireInstallLock(lockFilePath)) {
      return {
        ok: false,
        skipped: false,
        usedMirror: false,
        registry: '',
        attempts: [],
        durationMs: Date.now() - startedAt,
        error: '已有另一个安装任务正在执行，请稍后再试。',
      };
    }
  }

  const attempts = [];
  const executeAttempt = async (registry, timeoutMs) => {
    if (typeof runAttemptImpl === 'function') {
      return runAttemptImpl({ projectRoot: resolvedRoot, registry, timeoutMs });
    }
    return runSingleNpmAttempt({
      projectRoot: resolvedRoot,
      registry,
      timeoutMs,
      platform,
      execPath,
      env,
      spawnImpl,
      existsSyncImpl,
      onOutput: (line) => {
        appendBootstrapLog(logFile, `[npm] ${line}`);
      },
    });
  };

  try {
    onProgress?.({
      phase: 'installing',
      progress: 22,
      title: '首次启动，正在自动准备运行组件',
      detail: '正在连接官方组件源下载基础依赖，首次通常需要数十秒。',
      registry: officialRegistry,
      usedMirror: false,
    });
    appendBootstrapLog(logFile, `开始安装运行依赖，首选源：${officialRegistry}`);

    const officialRes = await executeAttempt(officialRegistry, officialTimeoutMs);
    attempts.push({
      registry: officialRegistry,
      ok: Boolean(officialRes?.ok),
      timedOut: Boolean(officialRes?.timedOut),
      code: officialRes?.code ?? -1,
    });

    if (officialRes?.ok) {
      appendBootstrapLog(logFile, '官方源安装依赖成功');
      return {
        ok: true,
        skipped: false,
        usedMirror: false,
        registry: officialRegistry,
        attempts,
        durationMs: Date.now() - startedAt,
        error: '',
      };
    }

    const switchReason = officialRes?.timedOut
      ? '官方组件源连接超时，已自动切换国内高速镜像（npmmirror）继续安装。'
      : '官方组件源安装受阻，已自动切换国内高速镜像（npmmirror）重试。';
    appendBootstrapLog(logFile, `${switchReason} 切换源：${mirrorRegistry}`);
    onProgress?.({
      phase: 'installing_mirror',
      progress: 55,
      title: '已自动切换国内镜像加速准备组件',
      detail: switchReason,
      registry: mirrorRegistry,
      usedMirror: true,
    });

    const mirrorRes = await executeAttempt(mirrorRegistry, mirrorTimeoutMs);
    attempts.push({
      registry: mirrorRegistry,
      ok: Boolean(mirrorRes?.ok),
      timedOut: Boolean(mirrorRes?.timedOut),
      code: mirrorRes?.code ?? -1,
    });

    if (mirrorRes?.ok) {
      appendBootstrapLog(logFile, '国内镜像安装依赖成功');
      return {
        ok: true,
        skipped: false,
        usedMirror: true,
        registry: mirrorRegistry,
        attempts,
        durationMs: Date.now() - startedAt,
        error: '',
      };
    }

    const detail = String(mirrorRes?.stderr || mirrorRes?.stdout || officialRes?.stderr || '')
      .trim()
      .slice(0, 320);
    const errMsg = `自动准备运行组件未完成，请检查网络后点击重试。${detail ? ` 详情：${detail}` : ''}`;
    appendBootstrapLog(logFile, `依赖安装失败：${errMsg}`);
    return {
      ok: false,
      skipped: false,
      usedMirror: true,
      registry: mirrorRegistry,
      attempts,
      durationMs: Date.now() - startedAt,
      error: errMsg,
    };
  } finally {
    releaseInstallLock(lockFilePath);
  }
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 渲染轻量零外部资源本地进度页 HTML（确保 0.5 秒内即可打开看到清晰中文反馈）。
 */
export function renderBootstrapProgressHtml(initialState = {}) {
  const title = escapeHtml(initialState.title || '首次启动，正在自动准备运行组件');
  const detail = escapeHtml(
    initialState.detail || '只需要几十秒，完成后会自动进入飞书 AI 助手配置页面，无需任何手动命令。',
  );
  const progress = Math.max(5, Math.min(100, Number(initialState.progress) || 15));

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>飞书 AI 助手正在准备运行环境</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f7fb;
      --card: #ffffff;
      --text: #172033;
      --muted: #5a6578;
      --accent: #2563eb;
      --accent-soft: #dbeafe;
      --ok: #16a34a;
      --err: #dc2626;
      --border: #e5eaf2;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: radial-gradient(circle at top, #eef4ff, var(--bg) 60%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 32px 28px;
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--accent);
      background: var(--accent-soft);
      padding: 6px 12px;
      border-radius: 999px;
      margin-bottom: 18px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--accent);
      animation: pulse 1.2s ease-in-out infinite;
    }
    .dot[data-phase="ready"] {
      background: var(--ok);
    }
    .dot[data-phase="error"] {
      background: var(--err);
    }
    @keyframes pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.45); opacity: 0.45; }
    }
    h1 {
      margin: 0 0 10px;
      font-size: 22px;
      line-height: 1.35;
    }
    p {
      margin: 0 0 20px;
      color: var(--muted);
      font-size: 14px;
      line-height: 1.65;
    }
    .bar-progress {
      display: block;
      width: 100%;
      height: 10px;
      border: 0;
      border-radius: 999px;
      overflow: hidden;
      margin-bottom: 14px;
      appearance: none;
      -webkit-appearance: none;
      background: #edf1f7;
    }
    .bar-progress::-webkit-progress-bar {
      background: #edf1f7;
      border-radius: 999px;
    }
    .bar-progress::-webkit-progress-value {
      background: linear-gradient(90deg, #2563eb, #3b82f6);
      border-radius: 999px;
      transition: width 0.35s ease;
    }
    .bar-progress::-moz-progress-bar {
      background: linear-gradient(90deg, #2563eb, #3b82f6);
      border-radius: 999px;
    }
    .meta {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 16px;
    }
    .error-box {
      display: block;
      margin-top: 14px;
      padding: 12px 14px;
      border-radius: 12px;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: var(--err);
      font-size: 13px;
      line-height: 1.55;
      word-break: break-word;
    }
    .actions {
      display: flex;
      margin-top: 16px;
      gap: 10px;
    }
    .error-box[hidden],
    .actions[hidden] {
      display: none;
    }
    button {
      border: 0;
      border-radius: 10px;
      padding: 10px 18px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      background: var(--accent);
      color: #fff;
    }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge"><span class="dot" id="dot" data-phase="working"></span><span id="phaseLabel">首次自动准备</span></div>
    <h1 id="title">${title}</h1>
    <p id="detail">${detail}</p>
    <progress id="bar" class="bar-progress" max="100" value="${progress}"></progress>
    <div class="meta">
      <span id="sourceLabel">正在检测网络与组件源</span>
      <span id="percentLabel">${progress}%</span>
    </div>
    <div class="error-box" id="errorBox" hidden></div>
    <div class="actions" id="actions" hidden>
      <button type="button" id="retryBtn">重新尝试安装</button>
    </div>
  </main>
  <script>
    (function () {
      var titleEl = document.getElementById('title');
      var detailEl = document.getElementById('detail');
      var barEl = document.getElementById('bar');
      var percentEl = document.getElementById('percentLabel');
      var phaseEl = document.getElementById('phaseLabel');
      var sourceEl = document.getElementById('sourceLabel');
      var errorBox = document.getElementById('errorBox');
      var actions = document.getElementById('actions');
      var retryBtn = document.getElementById('retryBtn');
      var dot = document.getElementById('dot');
      var redirected = false;

      function applyState(data) {
        if (!data) return;
        if (data.title) titleEl.textContent = data.title;
        if (data.detail) detailEl.textContent = data.detail;
        var pct = Math.max(5, Math.min(100, Number(data.progress) || 15));
        barEl.value = pct;
        percentEl.textContent = pct + '%';
        if (data.usedMirror) {
          sourceEl.textContent = '国内高速镜像：npmmirror';
        } else if (data.registry) {
          sourceEl.textContent = '官方组件源：npmjs';
        } else {
          sourceEl.textContent = '本机环境检查中';
        }

        if (data.phase === 'ready' && data.targetUrl && !redirected) {
          redirected = true;
          phaseEl.textContent = '准备完成，正在进入配置页';
          dot.setAttribute('data-phase', 'ready');
          window.location.replace(data.targetUrl);
          return;
        }

        if (data.phase === 'error') {
          phaseEl.textContent = '准备组件受阻';
          dot.setAttribute('data-phase', 'error');
          errorBox.hidden = false;
          errorBox.textContent = data.error || '网络连接异常，请检查网络后点击重试。';
          actions.hidden = false;
          retryBtn.disabled = false;
        } else {
          dot.setAttribute('data-phase', 'working');
          errorBox.hidden = true;
          actions.hidden = true;
          if (data.phase === 'launching') {
            phaseEl.textContent = '正在启动控制页';
          } else if (data.phase === 'installing_mirror') {
            phaseEl.textContent = '国内镜像加速安装中';
          } else {
            phaseEl.textContent = '首次自动准备';
          }
        }
      }

      function poll() {
        if (redirected) return;
        fetch('/api/status', { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (data) { applyState(data); })
          .catch(function () {});
      }

      retryBtn.addEventListener('click', function () {
        retryBtn.disabled = true;
        fetch('/api/retry', { method: 'POST' })
          .then(function () { poll(); })
          .catch(function () { retryBtn.disabled = false; });
      });

      poll();
      setInterval(poll, 700);
    })();
  </script>
</body>
</html>`;
}

/**
 * 拉起轻量零依赖本地进度页服务（< 0.5s 启动就绪）。
 */
export async function createBootstrapProgressServer({
  preferredPort = DEFAULT_WEB_PORT + 10,
  host = '127.0.0.1',
  onRetry,
  probePortImpl = isLoopbackPortAvailable,
} = {}) {
  const startedAt = Date.now();
  const state = {
    phase: 'preparing',
    progress: 12,
    title: '首次启动，正在自动准备运行组件',
    detail: '正在检查本地环境并自动安装基础组件，完成后会自动切入正式配置页。',
    usedMirror: false,
    registry: '',
    targetUrl: '',
    error: '',
    port: 0,
    shiftedPort: false,
  };

  const portInfo = await findAvailableLoopbackPort({
    preferredPort,
    host,
    probePortImpl,
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}:${portInfo.port}`);
    const commonHeaders = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store',
    };

    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'feishu-unbox-bootstrap',
          port: state.port,
          phase: state.phase,
        }),
      );
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/status') {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          ...state,
          elapsedMs: Date.now() - startedAt,
        }),
      );
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/retry') {
      const origin = String(req.headers.origin || '').trim();
      const allowedOrigin = `http://${host}:${state.port}`;
      if (origin && origin !== allowedOrigin) {
        res.writeHead(403, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
        return;
      }
      if (typeof onRetry === 'function') {
        void onRetry();
      }
      res.writeHead(202, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/bootstrap')) {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Type': 'text/html; charset=utf-8',
      });
      res.end(renderBootstrapProgressHtml(state));
      return;
    }

    res.writeHead(404, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port: portInfo.port, exclusive: true }, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : portInfo.port;
  state.port = actualPort;
  state.shiftedPort = portInfo.shifted;
  const url = `http://${host}:${actualPort}/`;

  return {
    port: actualPort,
    url,
    shiftedPort: portInfo.shifted,
    getState() {
      return { ...state };
    },
    updateState(patch = {}) {
      Object.assign(state, patch);
      return { ...state };
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/**
 * 隐藏窗口打开系统默认浏览器（兼容 Windows / macOS / Linux，且安全处理 URL）。
 */
export function openLocalBrowserUrl(targetUrl, { platform = process.platform, spawnImpl = spawn } = {}) {
  const urlStr = String(targetUrl || '').trim();
  if (!urlStr) return false;
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
  } catch {
    return false;
  }

  try {
    if (platform === 'win32') {
      const child = spawnImpl('rundll32.exe', ['url.dll,FileProtocolHandler', urlStr], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.unref?.();
      return true;
    }
    if (platform === 'darwin') {
      const child = spawnImpl('open', [urlStr], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref?.();
      return true;
    }
    const child = spawnImpl('xdg-open', [urlStr], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * 默认正式控制页拉起器：调用 src/index.mjs --setup-web --background，并等待正式页面地址就绪。
 */
async function defaultLaunchControlCenter({
  projectRoot = PROJECT_ROOT,
  port = DEFAULT_WEB_PORT,
  appId = '',
  openBrowser = false,
  background = true,
  execPath = process.execPath,
  env = process.env,
  spawnImpl = spawn,
  logFile = '',
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const entryScript = path.join(resolvedRoot, 'src', 'index.mjs');
  const urlFile = path.join(resolvedRoot, 'data', `bootstrap-url-${process.pid}-${Date.now()}.txt`);
  const args = [entryScript, '--setup-web', '--port', String(port), '--url-file', urlFile];
  if (background) args.push('--background');
  if (openBrowser) args.push('--open-browser');
  if (appId) args.push('--app-id', appId);

  const childEnv = buildFeishuDirectEnv(env);
  appendBootstrapLog(logFile, `拉起正式控制页：port=${port}, background=${background}`);

  const runRes = await new Promise((resolve) => {
    let stderr = '';
    const child = spawnImpl(execPath, args, {
      cwd: resolvedRoot,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => resolve({ ok: false, code: -1, stderr: err?.message || String(err) }));
    child.on('close', (code) => resolve({ ok: code === 0, code: code ?? -1, stderr }));
  });

  let setupUrl = '';
  if (fs.existsSync(urlFile)) {
    try {
      setupUrl = fs.readFileSync(urlFile, 'utf8').trim();
    } catch {
      setupUrl = '';
    }
    try {
      fs.rmSync(urlFile, { force: true });
    } catch {
      // ignore temp cleanup
    }
  }

  if (!setupUrl) {
    const runtimeState = readJsonSafe(path.join(resolvedRoot, 'data', 'onboarding-web.json'));
    if (runtimeState?.setupUrl) {
      setupUrl = String(runtimeState.setupUrl).trim();
    }
  }

  if (!runRes.ok && !setupUrl) {
    throw new Error(`启动正式配置页失败（退出码 ${runRes.code}）${runRes.stderr ? `：${runRes.stderr.slice(0, 240)}` : ''}`);
  }

  return {
    port,
    setupUrl: setupUrl || `http://127.0.0.1:${port}/`,
  };
}

/**
 * 完整拆箱秒开引导编排入口。
 */
export async function runUnboxBootstrap({
  projectRoot = PROJECT_ROOT,
  preferredPort = DEFAULT_WEB_PORT,
  preferredMcpPort = DEFAULT_MCP_PORT,
  appId = '',
  openBrowser = true,
  background = true,
  nodeVersion = process.versions.node,
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  openBrowserImpl = openLocalBrowserUrl,
  probePortImpl = isLoopbackPortAvailable,
  installImpl = installDependenciesWithMirrorFallback,
  launchControlCenterImpl = defaultLaunchControlCenter,
  handoffGraceMs = 2500,
  logFile = '',
  autoCloseOnError = false,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const effectiveLogFile = logFile || path.join(resolvedRoot, 'logs', 'bootstrap.log');

  const nodeCheck = checkNodeMajorVersion(nodeVersion);
  if (!nodeCheck.ok) {
    appendBootstrapLog(effectiveLogFile, nodeCheck.message);
    return {
      ok: false,
      exitCode: 1,
      error: nodeCheck.message,
    };
  }

  // 1. 强制为当前引导流程注入飞书与国内直连 NO_PROXY
  applyFeishuNoProxyEnv(env);

  // 2. 预创建默认安全聊天工作目录（data/chat-workspace）
  const safeChatDir = getSafeDefaultChatDir({
    projectRoot: resolvedRoot,
    env,
    create: true,
    platform,
  });

  // 3. 协调配置中心与豆包 MCP 端口（占用时自动顺延并写状态文件）
  const portAlloc = await allocateAssistantPorts({
    projectRoot: resolvedRoot,
    preferredWebPort: preferredPort,
    preferredMcpPort,
    reuseIfHealthy: true,
    probePortImpl,
    probeHealthImpl: (opts) => probeServiceHealth({ ...opts, fetchImpl }),
  });

  const depStatus = checkRuntimeDependencies(resolvedRoot);
  if (depStatus.ready) {
    const launched = await launchControlCenterImpl({
      projectRoot: resolvedRoot,
      port: portAlloc.web.port,
      appId,
      openBrowser,
      background,
      execPath,
      env,
      spawnImpl,
      logFile: effectiveLogFile,
    });
    return {
      ok: true,
      exitCode: 0,
      installed: false,
      usedMirror: false,
      safeChatDir,
      webPort: launched?.port || portAlloc.web.port,
      mcpPort: portAlloc.mcp.port,
      shiftedWebPort: portAlloc.web.shifted,
      shiftedMcpPort: portAlloc.mcp.shifted,
      portsStateFile: portAlloc.stateFilePath,
      setupUrl: launched?.setupUrl || `http://127.0.0.1:${portAlloc.web.port}/`,
    };
  }

  // 4. 缺失 node_modules：0.5 秒内拉起轻量本地进度页，并先打开浏览器给用户确定性视觉反馈
  let retryRunning = false;
  let progressServer;

  const executeInstallAndHandoff = async () => {
    if (retryRunning) return null;
    retryRunning = true;
    try {
      progressServer.updateState({
        phase: 'installing',
        progress: 20,
        title: '首次启动，正在自动准备运行组件',
        detail: '正在后台安装基础依赖，官方源超时会自动切换国内高速镜像。',
        error: '',
      });

      const installRes = await installImpl({
        projectRoot: resolvedRoot,
        platform,
        execPath,
        env,
        spawnImpl,
        logFile: effectiveLogFile,
        onProgress: (patch) => progressServer.updateState(patch),
      });

      if (!installRes || !installRes.ok) {
        const errMsg = installRes?.error || '安装运行组件失败，请检查网络连接后重试。';
        progressServer.updateState({
          phase: 'error',
          progress: 100,
          title: '自动准备组件遇到网络问题',
          detail: '请确认当前网络畅通，点击下方按钮即可重新安装。',
          error: errMsg,
          usedMirror: Boolean(installRes?.usedMirror),
        });
        return { ok: false, installRes, error: errMsg };
      }

      progressServer.updateState({
        phase: 'launching',
        progress: 88,
        title: '组件已就绪，正在进入正式配置页',
        detail: '马上为你自动跳转到飞书 AI 助手配置页面。',
        usedMirror: Boolean(installRes.usedMirror),
        registry: installRes.registry || '',
      });

      // 重新确认正式控制页端口（避开当前进度页监听端口）
      const finalWebPort = await resolveServicePortWithState({
        serviceName: 'onboarding-web',
        expectedHealthService: 'feishu-onboarding-web',
        preferredPort: portAlloc.web.port,
        projectRoot: resolvedRoot,
        stateFilePath: portAlloc.stateFilePath,
        excludePorts: [progressServer.port],
        reuseIfHealthy: true,
        probePortImpl,
        probeHealthImpl: (opts) => probeServiceHealth({ ...opts, fetchImpl }),
      });

      const launched = await launchControlCenterImpl({
        projectRoot: resolvedRoot,
        port: finalWebPort.port,
        appId,
        openBrowser: false,
        background,
        execPath,
        env,
        spawnImpl,
        logFile: effectiveLogFile,
      });

      const setupUrl = launched?.setupUrl || `http://127.0.0.1:${finalWebPort.port}/`;
      progressServer.updateState({
        phase: 'ready',
        progress: 100,
        title: '准备完成，正在自动跳转',
        detail: '如果浏览器未自动跳转，请刷新或访问配置页地址。',
        targetUrl: setupUrl,
      });

      return {
        ok: true,
        installRes,
        setupUrl,
        webPort: launched?.port || finalWebPort.port,
        shiftedWebPort: finalWebPort.shifted,
      };
    } finally {
      retryRunning = false;
    }
  };

  const bootStart = Date.now();
  progressServer = await createBootstrapProgressServer({
    preferredPort: preferredPort + 10,
    probePortImpl,
    onRetry: () => void executeInstallAndHandoff(),
  });
  const bootReadyMs = Date.now() - bootStart;
  appendBootstrapLog(effectiveLogFile, `零依赖进度页已启动（耗时 ${bootReadyMs}ms）：${progressServer.url}`);

  if (openBrowser) {
    openBrowserImpl(progressServer.url, { platform, spawnImpl });
  }

  const outcome = await executeInstallAndHandoff();
  if (outcome?.ok) {
    if (handoffGraceMs > 0) {
      await sleepMs(handoffGraceMs);
    }
    await progressServer.close();
    return {
      ok: true,
      exitCode: 0,
      installed: true,
      usedMirror: Boolean(outcome.installRes?.usedMirror),
      bootReadyMs,
      bootstrapUrl: progressServer.url,
      safeChatDir,
      webPort: outcome.webPort,
      mcpPort: portAlloc.mcp.port,
      shiftedWebPort: outcome.shiftedWebPort,
      shiftedMcpPort: portAlloc.mcp.shifted,
      portsStateFile: portAlloc.stateFilePath,
      setupUrl: outcome.setupUrl,
    };
  }

  if (autoCloseOnError) {
    await progressServer.close();
  }
  return {
    ok: false,
    exitCode: 1,
    installed: false,
    usedMirror: Boolean(outcome?.installRes?.usedMirror),
    bootReadyMs,
    bootstrapUrl: progressServer.url,
    safeChatDir,
    webPort: portAlloc.web.port,
    mcpPort: portAlloc.mcp.port,
    portsStateFile: portAlloc.stateFilePath,
    error: outcome?.error || '安装运行组件失败',
    closeProgressServer: () => progressServer.close(),
  };
}

export function parseUnboxCliArgs(argv = []) {
  const opts = {
    preferredPort: DEFAULT_WEB_PORT,
    preferredMcpPort: DEFAULT_MCP_PORT,
    appId: '',
    openBrowser: true,
    background: true,
    logFile: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '').trim();
    if (arg === '--port' && argv[i + 1]) {
      const n = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) opts.preferredPort = n;
      i += 1;
    } else if (arg === '--mcp-port' && argv[i + 1]) {
      const n = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) opts.preferredMcpPort = n;
      i += 1;
    } else if (arg === '--app-id' && argv[i + 1]) {
      opts.appId = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg === '--log-file' && argv[i + 1]) {
      opts.logFile = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg === '--no-browser') {
      opts.openBrowser = false;
    } else if (arg === '--open-browser') {
      opts.openBrowser = true;
    } else if (arg === '--foreground') {
      opts.background = false;
    }
  }
  return opts;
}

const isDirectRun = isDirectRunOf(import.meta.url);
if (isDirectRun) {
  const parsed = parseUnboxCliArgs(process.argv.slice(2));
  runUnboxBootstrap({
    ...parsed,
    autoCloseOnError: false,
  })
    .then((result) => {
      if (!result.ok) {
        console.error(result.error || '启动引导失败');
        if (!result.closeProgressServer) {
          process.exit(result.exitCode || 1);
        }
        // 保留进度页供用户点击重试，15 分钟后自动回收退出
        setTimeout(() => {
          void result.closeProgressServer().finally(() => process.exit(1));
        }, 15 * 60 * 1000).unref?.();
        return;
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error(`启动引导异常：${err?.message || String(err)}`);
      process.exit(1);
    });
}
