import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyRunner } from './agy-runner.mjs';
import { createOwnerAccessController } from './auth/owner-access.mjs';
import { createBitableSync } from './bitable.mjs';
import { FeishuAgyBot } from './bot.mjs';
import { PROJECT_ROOT, loadConfig, validateRuntimeConfig } from './config.mjs';
import { ContextLedger } from './context-ledger.mjs';
import {
  createDoubaoMcpHandlers,
  summarizeHarnessesForLog,
} from './doubao-handlers.mjs';
import { createDoubaoMcpServer } from './doubao-mcp.mjs';
import { createBitableFeedbackPoller } from './feedback/bitable-poller.mjs';
import { FeishuBridge } from './feishu.mjs';
import { pickDefaultHarnessId } from './harnesses/catalog.mjs';
import { createCustomHarnessStore } from './harnesses/custom-store.mjs';
import { discoverHarnesses } from './harnesses/registry.mjs';
import { applyFeishuNoProxyEnv } from './infra/network-proxy.mjs';
import { Logger, redactSensitive, registerSensitiveSecrets } from './logger.mjs';
import { saveOnboardingSettings } from './onboarding/env-writer.mjs';
import { getDoubaoLocalSkillStatus } from './onboarding/doubao-local-skill.mjs';
import {
  createQrRegistrationManager,
  verifyFeishuCredentials,
} from './onboarding/qr-registration.mjs';
import { renderQrSvg } from './onboarding/qr-svg.mjs';
import {
  createServiceController,
  getOrCreatePersistentSetupToken,
  runWindowsScheduledTaskAction,
} from './onboarding/service-controller.mjs';
import { createTunnelManager } from './onboarding/tunnel-helper.mjs';
import { renderOnboardingPage, sanitizeAppIdForPrefill } from './onboarding/ui-page.mjs';
import {
  findAvailableLoopbackPort,
  resolveRuntimePortsStatePath,
  writeRuntimePortState,
} from './onboarding/unbox-bootstrap.mjs';
import {
  createOnboardingWebServer,
  readOnboardingRuntimeState,
  removeOnboardingRuntimeState,
} from './onboarding/web-server.mjs';
import { CronManager } from './runtime-guards/cron-manager.mjs';
import { PermissionGateServer } from './runtime-guards/permission-gate.mjs';
import { FeishuWsHealthMonitor, ProcessWatchdog } from './runtime-guards/process-watchdog.mjs';
import { ReportScheduler } from './scheduler.mjs';
import { BotStore } from './store.mjs';
import { isDirectRun as isDirectRunOf } from './infra/direct-run.mjs';

applyFeishuNoProxyEnv(process.env);

const __filename = fileURLToPath(import.meta.url);

export function parseCliArgs(argv = process.argv.slice(2)) {
  const result = {
    mcpOnly: false,
    setupWeb: false,
    background: false,
    setupWebWorker: false,
    openBrowser: false,
    daemon: false,
    port: null,
    appId: '',
    urlFile: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--mcp-only') {
      result.mcpOnly = true;
    } else if (arg === '--setup-web') {
      result.setupWeb = true;
    } else if (arg === '--background') {
      result.background = true;
    } else if (arg === '--setup-web-worker') {
      result.setupWebWorker = true;
    } else if (arg === '--open-browser') {
      result.openBrowser = true;
    } else if (arg === '--daemon') {
      result.daemon = true;
    } else if (arg === '--port' && argv[i + 1] !== undefined) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        result.port = parsed;
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        result.port = parsed;
      }
    } else if (arg === '--app-id' && argv[i + 1] !== undefined) {
      result.appId = String(argv[i + 1] || '').trim();
      i += 1;
    } else if (arg.startsWith('--app-id=')) {
      result.appId = arg.slice('--app-id='.length).trim();
    } else if (arg === '--url-file' && argv[i + 1] !== undefined) {
      result.urlFile = String(argv[i + 1] || '').trim();
      i += 1;
    } else if (arg.startsWith('--url-file=')) {
      result.urlFile = arg.slice('--url-file='.length).trim();
    }
  }

  return result;
}

export function shouldFallbackToSetupWeb({ config, args, env = process.env } = {}) {
  if (!args || args.mcpOnly || args.daemon || args.setupWeb) {
    return false;
  }
  if (String(env?.FEISHU_BOT_DAEMON || '').trim() === '1') {
    return false;
  }
  if (config?.feishuWsEnabled === false) {
    return false;
  }
  return !config?.feishuAppId || !config?.feishuAppSecret;
}

export async function openBrowserHidden(
  targetUrl,
  logger,
  { execFileImpl = execFile, spawnImpl = spawn, platform = process.platform } = {},
) {
  try {
    if (platform === 'win32') {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve(true);
        };
        const child = execFileImpl(
          'rundll32.exe',
          ['url.dll,FileProtocolHandler', targetUrl],
          {
            windowsHide: true,
            timeout: 5_000,
          },
          (err) => {
            if (err) {
              logger?.warn?.('自动打开浏览器失败，请手动复制配置页链接访问', {
                error: redactSensitive(err?.message || String(err)),
              });
            }
            done();
          },
        );
        if (child && typeof child.unref === 'function') {
          child.unref();
        }
        const timer = setTimeout(done, 1500);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });
      return true;
    }
    const opener = platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawnImpl(opener, [targetUrl], {
      detached: true,
      stdio: 'ignore',
    });
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return true;
  } catch (err) {
    logger?.warn?.('自动打开浏览器失败，请手动复制配置页链接访问', {
      error: redactSensitive(err?.message || String(err)),
    });
    return false;
  }
}

function isPidAliveSafe(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireBotPidFile(
  dataDir,
  { currentPid = process.pid, isPidAliveImpl = isPidAliveSafe } = {},
) {
  const resolvedDir = path.resolve(String(dataDir || path.join(PROJECT_ROOT, 'data')));
  const pidFile = path.join(resolvedDir, 'bot.pid');
  try {
    if (fs.existsSync(pidFile)) {
      const raw = fs.readFileSync(pidFile, 'utf8').trim();
      const firstLine = raw.split(/\r?\n/)[0]?.trim() || '';
      const existingPid = Number(firstLine);
      if (
        Number.isInteger(existingPid) &&
        existingPid > 0 &&
        existingPid !== currentPid &&
        isPidAliveImpl(existingPid)
      ) {
        // 外层守护进程（如 Windows run-bot.ps1）已写入存活父 PID，绝不覆盖也绝不清理。
        return { owned: false, pidFile, existingPid, release: () => {} };
      }
    }
    fs.mkdirSync(resolvedDir, { recursive: true });
    const tmpPath = `${pidFile}.tmp.${currentPid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${currentPid}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, pidFile);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        if (!fs.existsSync(pidFile)) return;
        const current = Number(fs.readFileSync(pidFile, 'utf8').trim().split(/\r?\n/)[0] || '');
        if (current === currentPid) {
          fs.unlinkSync(pidFile);
        }
      } catch {
        // ignore cleanup errors
      }
    };
    return { owned: true, pidFile, existingPid: currentPid, release };
  } catch {
    return { owned: false, pidFile, existingPid: 0, release: () => {} };
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function probeOnboardingHealth(port, fetchImpl = globalThis.fetch) {
  if (!Number.isInteger(port) || port <= 0 || typeof fetchImpl !== 'function') {
    return false;
  }
  try {
    const resp = await fetchImpl(`http://127.0.0.1:${port}/healthz`, {
      method: 'GET',
      signal: AbortSignal.timeout(1500),
    });
    if (!resp || !resp.ok) return false;
    const data = await resp.json().catch(() => null);
    return Boolean(
      data &&
        data.ok === true &&
        data.service === 'feishu-onboarding-web' &&
        Number(data.port) === port,
    );
  } catch {
    return false;
  }
}

function buildSetupWebWorkerExtraArgs({ port = null, appId = '' } = {}) {
  const extra = [];
  if (Number.isInteger(port) && port >= 0 && port <= 65535) {
    extra.push('--port', String(port));
  }
  const cleanAppId = sanitizeAppIdForPrefill(appId);
  if (cleanAppId) {
    extra.push('--app-id', cleanAppId);
  }
  return extra;
}

function applyAppIdAndWriteUrlFile(rawSetupUrl, appId, urlFile) {
  const parsedSetup = new URL(rawSetupUrl);
  const cleanAppId = sanitizeAppIdForPrefill(appId);
  if (cleanAppId) {
    parsedSetup.searchParams.set('appId', cleanAppId);
  }
  const setupUrl = parsedSetup.toString();

  if (urlFile) {
    const resolvedUrlFile = path.resolve(urlFile);
    fs.mkdirSync(path.dirname(resolvedUrlFile), { recursive: true });
    fs.writeFileSync(resolvedUrlFile, `${setupUrl}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  return setupUrl;
}

export async function launchSetupWebBackground({
  config = {},
  args = {},
  logger,
  projectRoot = PROJECT_ROOT,
  runtimeStateFile,
  platform = process.platform,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  openBrowserImpl = openBrowserHidden,
  pollIntervalMs = 150,
  pollTimeoutMs = 15_000,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const statePath = runtimeStateFile
    ? path.resolve(runtimeStateFile)
    : path.join(config?.dataDir || path.join(resolvedRoot, 'data'), 'onboarding-web.json');
  const explicitPort = args.port !== null && args.port !== undefined;
  const requestedPort = explicitPort ? args.port : 18921;

  const reuseResult = await tryReuseExistingOnboardingServer({
    projectRoot: resolvedRoot,
    runtimeStateFile: statePath,
    requestedPort,
    appId: args.appId || '',
    urlFile: args.urlFile || '',
    openBrowser: Boolean(args.openBrowser),
    logger,
    fetchImpl,
    openBrowserImpl,
  });

  if (reuseResult.reused) {
    logger?.info?.('检测到配置中心已在运行，已复用现有本机实例', {
      port: reuseResult.port,
      openBrowser: Boolean(args.openBrowser),
      prefillAppId: args.appId || '(未指定)',
    });
    if (config.logToConsole) {
      console.log(`飞书 AI 助手可视化配置中心已在运行，已直接复用：${reuseResult.url}`);
      console.log(`本机专属配置页地址：${reuseResult.setupUrl}`);
    }
    return {
      reused: true,
      backgroundLaunched: false,
      viaTask: false,
      port: reuseResult.port,
      url: reuseResult.url,
      setupUrl: reuseResult.setupUrl,
    };
  }

  const workerExtraArgs = buildSetupWebWorkerExtraArgs({
    port: explicitPort ? requestedPort : null,
    appId: args.appId || '',
  });
  const setupWebVbs = path.join(resolvedRoot, 'ops', 'start-setup-web-hidden.vbs');
  const entryScript = path.join(resolvedRoot, 'src', 'index.mjs');
  let viaTask = false;

  if (platform === 'win32') {
    const useVbs = fs.existsSync(setupWebVbs);
    const taskRes = await runWindowsScheduledTaskAction({
      taskName: 'FeishuAgySetupWeb',
      execute: useVbs ? 'wscript.exe' : process.execPath,
      args: useVbs
        ? ['//B', setupWebVbs, '--node-exe', process.execPath, ...workerExtraArgs]
        : [entryScript, '--setup-web', '--setup-web-worker', ...workerExtraArgs],
      workingDirectory: resolvedRoot,
      description: 'feishu-assistant 本地可视化配置中心后台服务',
      spawnImpl,
      timeoutMs: 15_000,
    });
    viaTask = taskRes.ok;
    if (!taskRes.ok) {
      logger?.warn?.('用户态计划任务拉起配置中心失败，将回退到直接隐藏启动', {
        code: taskRes.code,
        error: redactSensitive(taskRes.error || ''),
      });
      const child = spawnImpl(
        useVbs ? 'wscript.exe' : process.execPath,
        useVbs
          ? ['//B', setupWebVbs, '--node-exe', process.execPath, ...workerExtraArgs]
          : [entryScript, '--setup-web', '--setup-web-worker', ...workerExtraArgs],
        {
          cwd: resolvedRoot,
          windowsHide: true,
          stdio: 'ignore',
        },
      );
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
    }
  } else {
    const child = spawnImpl(
      process.execPath,
      [entryScript, '--setup-web', '--setup-web-worker', ...workerExtraArgs],
      {
        cwd: resolvedRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
  }

  const interval = Math.max(20, Number(pollIntervalMs) || 150);
  const timeout = Math.max(200, Number(pollTimeoutMs) || 15_000);
  const deadline = Date.now() + timeout;
  let readyState = null;

  while (Date.now() <= deadline) {
    const state = readOnboardingRuntimeState(statePath);
    if (state && state.port > 0 && state.setupUrl) {
      const healthy = await probeOnboardingHealth(state.port, fetchImpl);
      if (healthy) {
        readyState = state;
        break;
      }
    }
    await sleepMs(interval);
  }

  if (!readyState) {
    throw new Error('后台配置中心启动超时，未检测到有效的本机运行状态或 /healthz 200 响应');
  }

  const setupUrl = applyAppIdAndWriteUrlFile(
    readyState.setupUrl,
    args.appId || '',
    args.urlFile || '',
  );
  const baseUrl = `http://127.0.0.1:${readyState.port}`;

  logger?.info?.('可视化配置中心已在独立后台会话就绪', {
    port: readyState.port,
    viaTask,
    healthUrl: `${baseUrl}/healthz`,
    openBrowser: Boolean(args.openBrowser),
    prefillAppId: args.appId || '(未指定)',
  });

  if (config.logToConsole) {
    console.log(`飞书 AI 助手可视化配置中心已启动：${baseUrl}`);
    console.log(`本机专属配置页地址：${setupUrl}`);
  }

  if (args.openBrowser) {
    await openBrowserImpl(setupUrl, logger);
  }

  return {
    reused: false,
    backgroundLaunched: true,
    viaTask,
    pid: readyState.pid,
    port: readyState.port,
    url: baseUrl,
    setupUrl,
  };
}

export async function tryReuseExistingOnboardingServer({
  projectRoot = PROJECT_ROOT,
  runtimeStateFile,
  requestedPort = 18921,
  appId = '',
  urlFile = '',
  openBrowser = false,
  logger,
  fetchImpl = globalThis.fetch,
  openBrowserImpl = openBrowserHidden,
} = {}) {
  const statePath = runtimeStateFile
    ? path.resolve(runtimeStateFile)
    : path.join(path.resolve(projectRoot || PROJECT_ROOT), 'data', 'onboarding-web.json');
  const state = readOnboardingRuntimeState(statePath);
  if (!state) {
    return { reused: false };
  }
  if (Number.isInteger(requestedPort) && requestedPort > 0 && state.port !== requestedPort) {
    return { reused: false };
  }

  let parsedSetup;
  try {
    parsedSetup = new URL(state.setupUrl);
    if (
      parsedSetup.protocol !== 'http:' ||
      parsedSetup.hostname !== '127.0.0.1' ||
      Number(parsedSetup.port) !== state.port ||
      !parsedSetup.searchParams.get('token')
    ) {
      return { reused: false };
    }
  } catch {
    return { reused: false };
  }

  let healthy = await probeOnboardingHealth(state.port, fetchImpl);

  if (!healthy) {
    removeOnboardingRuntimeState(statePath, state.pid || 0);
    return { reused: false };
  }

  const setupUrl = applyAppIdAndWriteUrlFile(state.setupUrl, appId, urlFile);

  if (openBrowser) {
    await openBrowserImpl(setupUrl, logger);
  }

  return {
    reused: true,
    pid: state.pid,
    port: state.port,
    setupUrl,
    url: `http://127.0.0.1:${state.port}`,
  };
}

export function buildOnboardingWebServer({
  config,
  port = 18921,
  appId = '',
  logger,
  projectRoot = PROJECT_ROOT,
  configFilePath,
  runtimeStateFile,
  bootToken,
  ownerAccess = null,
  customStore = null,
  bot = null,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot || PROJECT_ROOT);
  const resolvedDataDir = path.resolve(
    config?.dataDir ||
      (runtimeStateFile ? path.dirname(path.resolve(runtimeStateFile)) : path.join(resolvedRoot, 'data')),
  );
  const mcpPort = config?.doubaoMcpPort || 18920;
  const mcpHost = config?.doubaoMcpHost || '127.0.0.1';
  const qrManager = createQrRegistrationManager({ logger });
  const tunnelManager = createTunnelManager({ mcpPort, logger });
  const serviceController = createServiceController({
    projectRoot: resolvedRoot,
    mcpHost,
    mcpPort,
    logger,
  });
  const sharedOwnerAccess =
    ownerAccess ||
    createOwnerAccessController({
      dataDir: resolvedDataDir,
      initialOwnerOpenId: config?.ownerOpenId || '',
      initialApproverIds: Array.isArray(config?.codeApproverUserIds) ? config.codeApproverUserIds : [],
      initialAccessMode: config?.feishuAccessMode || 'group_collab',
      onPersistEnv: (updates) => saveOnboardingSettings({ configFilePath, updates }),
    });
  const sharedCustomStore = customStore || createCustomHarnessStore({ dataDir: resolvedDataDir });
  const persistentBootToken =
    typeof bootToken === 'string' && bootToken.trim().length >= 16
      ? bootToken.trim()
      : getOrCreatePersistentSetupToken(resolvedDataDir).token;

  return createOnboardingWebServer({
    projectRoot: resolvedRoot,
    dataDir: resolvedDataDir,
    configFilePath,
    runtimeStateFile,
    host: '127.0.0.1',
    port,
    bootToken: persistentBootToken,
    defaultAppId: appId,
    discoverHarnesses: (opts = {}) =>
      discoverHarnesses({
        ...opts,
        dataDir: resolvedDataDir,
        customStore: sharedCustomStore,
      }),
    ownerAccess: sharedOwnerAccess,
    customStore: sharedCustomStore,
    bot,
    qrManager,
    verifyCredentials: verifyFeishuCredentials,
    renderQrSvg,
    renderOnboardingPage,
    tunnelManager,
    serviceController,
    skillZipPath: path.join(resolvedRoot, 'dist', 'feishu-local-harness-skill.zip'),
    logger,
  });
}

async function runSetupWebMode({ config, args, logger }) {
  const explicitPort = args.port !== null;
  const requestedPort = explicitPort ? args.port : 18921;
  const runtimeStateFile = path.join(
    config?.dataDir || path.join(PROJECT_ROOT, 'data'),
    'onboarding-web.json',
  );

  if (args.background && !args.setupWebWorker) {
    await launchSetupWebBackground({
      config,
      args,
      logger,
      projectRoot: PROJECT_ROOT,
      runtimeStateFile,
    });
    return;
  }

  const reuseResult = await tryReuseExistingOnboardingServer({
    projectRoot: PROJECT_ROOT,
    runtimeStateFile,
    requestedPort,
    appId: args.appId,
    urlFile: args.urlFile,
    openBrowser: args.openBrowser,
    logger,
  });

  if (reuseResult.reused) {
    logger.info('检测到配置中心已在运行，已复用现有本机实例', {
      port: reuseResult.port,
      openBrowser: Boolean(args.openBrowser),
      prefillAppId: args.appId || '(未指定)',
    });
    if (config.logToConsole) {
      console.log(`飞书 AI 助手可视化配置中心已在运行，已直接复用：${reuseResult.url}`);
      console.log(`本机专属配置页地址：${reuseResult.setupUrl}`);
    }
    process.exit(0);
    return;
  }

  const dataDir = config?.dataDir || path.join(PROJECT_ROOT, 'data');
  let bindPort = requestedPort;
  if (!explicitPort) {
    try {
      const allocated = await findAvailableLoopbackPort({
        preferredPort: requestedPort,
        host: '127.0.0.1',
      });
      if (allocated?.port > 0) {
        bindPort = allocated.port;
        if (allocated.shifted) {
          logger.warn(`默认配置端口 ${requestedPort} 已被其他程序占用，已自动顺延至 ${bindPort}`);
        }
      }
    } catch {
      bindPort = requestedPort;
    }
  }

  let web = buildOnboardingWebServer({
    config,
    port: bindPort,
    appId: args.appId,
    logger,
    runtimeStateFile,
  });

  let addr;
  try {
    addr = await web.start();
  } catch (err) {
    if (!explicitPort && err?.code === 'EADDRINUSE') {
      const retryAllocated = await findAvailableLoopbackPort({
        preferredPort: bindPort + 1,
        host: '127.0.0.1',
      }).catch(() => ({ port: 0 }));
      const nextPort = retryAllocated?.port > 0 ? retryAllocated.port : 0;
      logger.warn(`配置端口 ${bindPort} 已被占用，将自动顺延至端口 ${nextPort || '随机空闲端口'}`);
      web = buildOnboardingWebServer({
        config,
        port: nextPort,
        appId: args.appId,
        logger,
        runtimeStateFile,
      });
      addr = await web.start();
    } else {
      throw err;
    }
  }

  try {
    const portsStatePath = resolveRuntimePortsStatePath({ projectRoot: PROJECT_ROOT, dataDir });
    writeRuntimePortState(portsStatePath, 'onboarding-web', {
      preferredPort: requestedPort,
      port: addr.port,
      shifted: addr.port !== requestedPort,
      reused: false,
      host: addr.host,
      pid: process.pid,
    });
  } catch {
    // ignore runtime-ports persistence errors
  }

  const setupUrl = args.appId ? web.getSetupUrl({ appId: args.appId }) : addr.setupUrl;

  if (args.urlFile) {
    const resolvedUrlFile = path.resolve(args.urlFile);
    fs.mkdirSync(path.dirname(resolvedUrlFile), { recursive: true });
    fs.writeFileSync(resolvedUrlFile, `${setupUrl}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  logger.info('可视化配置中心已就绪', {
    host: addr.host,
    port: addr.port,
    healthUrl: `${addr.url}/healthz`,
    openBrowser: Boolean(args.openBrowser),
    prefillAppId: args.appId || '(未指定)',
  });

  if (config.logToConsole) {
    console.log(`飞书 AI 助手可视化配置中心已启动：${addr.url}`);
    console.log(`本机专属配置页地址：${setupUrl}`);
  }

  if (args.openBrowser) {
    await openBrowserHidden(setupUrl, logger);
  }

  const cleanupRuntimeState = () => {
    removeOnboardingRuntimeState(runtimeStateFile, process.pid);
  };
  process.once('exit', cleanupRuntimeState);

  let closing = false;
  const closeAll = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info(`收到 ${signal}，正在关闭本地可视化配置中心…`);
    try {
      await web.close();
    } catch {
      // best-effort close
    }
    cleanupRuntimeState();
    process.exit(0);
  };
  process.on('SIGINT', () => void closeAll('SIGINT'));
  process.on('SIGTERM', () => void closeAll('SIGTERM'));
}

function createNoopFeishuBridge() {
  return {
    client: null,
    getConnectionState: () => '未开启飞书对话通道',
    async start() {},
    stop() {},
    async sendText() {
      return null;
    },
    async replyText() {
      return null;
    },
    async sendCard() {
      return null;
    },
    async replyCard() {
      return null;
    },
    async patchCard() {
      return null;
    },
  };
}

export async function main(argv = process.argv.slice(2)) {
  applyFeishuNoProxyEnv(process.env);
  const processStartedAt = new Date().toISOString();
  const args = parseCliArgs(argv);
  let mcpOnly = args.mcpOnly;
  const config = loadConfig();
  if (mcpOnly) {
    config.feishuWsEnabled = false;
    config.doubaoMcpEnabled = true;
  }

  registerSensitiveSecrets([
    config.feishuAppSecret,
    config.doubaoMcpToken,
    config.doubaoAilyJwtSecret,
  ]);

  const logger = new Logger({
    logDir: config.logDir,
    level: config.logLevel,
    silentConsole: !config.logToConsole,
  });

  if (args.setupWeb) {
    await runSetupWebMode({ config, args, logger });
    return;
  }

  // 没配飞书机器人、但装了豆包本机技能：自动只开豆包通道，让只用豆包工作的同事不用建机器人也能用。
  if (
    !mcpOnly &&
    config.doubaoMcpEnabled &&
    !config.feishuAppId &&
    !config.feishuAppSecret &&
    getDoubaoLocalSkillStatus().installed
  ) {
    mcpOnly = true;
    config.feishuWsEnabled = false;
    logger.info('尚未配置飞书机器人，但已装好豆包本机技能：本次只开豆包工作通道');
  }

  const errors = validateRuntimeConfig(config, { mcpOnly });
  if (errors.length > 0) {
    if (shouldFallbackToSetupWeb({ config, args })) {
      logger.info('尚未配置飞书应用密钥，自动切换至可视化配置网页并打开浏览器…');
      await runSetupWebMode({
        config,
        args: { ...args, setupWeb: true, openBrowser: true },
        logger,
      });
      return;
    }
    for (const err of errors) {
      logger.error(err);
    }
    logger.error('配置不完整，请先双击「双击打开飞书助手配置.vbs」或运行 `npm run setup` 完成配置；若仅需豆包工作 MCP，请运行 `npm run start:mcp`。');
    process.exit(1);
  }

  const pidLock = acquireBotPidFile(config.dataDir);
  if (pidLock.owned) {
    process.once('exit', pidLock.release);
  }

  const ownerAccess = createOwnerAccessController({
    dataDir: config.dataDir,
    initialOwnerOpenId: config.ownerOpenId,
    initialApproverIds: config.codeApproverUserIds,
    initialAccessMode: config.feishuAccessMode,
    onPersistEnv: (updates) => saveOnboardingSettings({ updates }),
  });

  const customStore = createCustomHarnessStore({
    dataDir: config.dataDir,
  });

  // 自动扫描本机全部国内外 Coding CLI Harness（纯只读，零密钥读取）
  let discoveredHarnesses = [];
  try {
    discoveredHarnesses = await discoverHarnesses({
      dataDir: config.dataDir,
      customStore,
    });
  } catch (err) {
    logger.warn('自动扫描本机 Harness 出现异常，将回退到默认 agy', {
      error: redactSensitive(err?.message || String(err)),
    });
  }

  const defaultHarnessId = pickDefaultHarnessId(discoveredHarnesses, config.defaultHarness);
  const readyHarnesses = discoveredHarnesses.filter((h) => h.ready);

  logger.info('本机多模型 Harness 扫描完成', {
    defaultHarnessId,
    configuredDefault: config.defaultHarness || '(自动选择)',
    readyIds: readyHarnesses.map((h) => h.id),
    harnesses: summarizeHarnessesForLog(discoveredHarnesses),
  });
  if (readyHarnesses.length === 0) {
    logger.warn('当前未检测到已就绪的本地 Harness，请先在本机登录至少一个 CLI（如 agy / codex / opencode / qwen / arkcli）');
  }

  const store = new BotStore({
    dataDir: config.dataDir,
    similarityThreshold: config.similarityThreshold,
  });
  if (store.recoverInFlight()) {
    logger.warn('检测到上次异常退出残留的任务状态，已自动恢复');
  }

  const ledger = new ContextLedger({
    dataDir: config.dataDir,
    defaultHarnessId,
  });

  const watchdog = new ProcessWatchdog({
    logger,
    patchCard: (messageId, card) => feishu.patchCard(messageId, card),
    onStopButtonReady: async ({ chatId, card }) => {
      if (chatId && card && config.feishuWsEnabled && feishu?.sendCard) {
        return await feishu.sendCard(chatId, card).catch(() => null);
      }
      return null;
    },
  });

  let bot;
  let wsHealthMonitor = null;
  const feishu = config.feishuWsEnabled
    ? new FeishuBridge(config, {
        logger,
        store,
        onMessage: (msg) => bot.handleMessage(msg),
        onCardAction: (act) => bot.handleCardAction(act),
        onWsActivity: () => wsHealthMonitor?.markActivity(),
      })
    : createNoopFeishuBridge();

  const permissionAdminIds = Array.from(
    new Set([
      ...(Array.isArray(config.codeApproverUserIds) ? config.codeApproverUserIds : []),
      ...(Array.isArray(config.allowedUserIds) ? config.allowedUserIds : []),
      ...(config.ownerOpenId ? [config.ownerOpenId] : []),
    ]),
  );
  const permissionGate = config.feishuWsEnabled
    ? new PermissionGateServer({
        auditFilePath: path.join(config.dataDir, 'permissions-audit.jsonl'),
        isUserAllowed: (openId) => (bot ? bot._isUserAllowed(openId) : true),
        adminUserIds: permissionAdminIds,
        ownerAccess,
        isAdminUser: (openId) => ownerAccess.isCodeApprover(openId),
        sendCard: (chatId, card) => feishu.sendCard(chatId, card),
        patchCard: (messageId, card) => feishu.patchCard(messageId, card),
        logger,
      })
    : null;

  const runner = new AgyRunner(config, {
    logger,
    harnesses: discoveredHarnesses,
    defaultHarnessId,
    watchdog,
    permissionGate,
    customStore,
  });

  if (config.feishuWsEnabled) {
    wsHealthMonitor = new FeishuWsHealthMonitor({
      logger,
      getConnectionState: () => feishu.getConnectionState(),
      probeFn: async () => {
        const st = String(feishu.getConnectionState() || '');
        if (st === '已停止' || st === '未连接') return false;
        if (typeof feishu.fetchBotInfo === 'function') {
          return Boolean(await feishu.fetchBotInfo());
        }
        return true;
      },
      onRecover: async () => {
        if (typeof feishu.reconnect === 'function') {
          await feishu.reconnect();
        }
      },
    });
  }

  const bitable = config.feishuWsEnabled
    ? createBitableSync({
        client: feishu.client,
        appToken: config.feishuBitableAppToken,
        tableId: config.feishuBitableTableId,
        logger,
      })
    : createBitableSync({ client: null, appToken: '', tableId: '', logger });

  const scheduler = config.feishuWsEnabled
    ? new ReportScheduler({
        reportTimes: config.reportTimes,
        reportWeekdays: config.reportWeekdays,
        getLastSlot: () => store.getLastReportSlot(),
        setLastSlot: (slot) => store.setLastReportSlot(slot),
        onTrigger: async (slotKey) => {
          await bot.pushDigestReport({ manual: false, slotLabel: slotKey });
        },
        bitablePollMinutes: bitable.enabled ? config.feishuBitablePollMinutes : 0,
        onBitablePoll: bitable.enabled ? () => bot.pollBitablePendingBugs() : null,
        dataDir: config.dataDir,
        store,
        runner,
        logger,
      })
    : {
        start() {},
        stop() {},
        getNextRunLabel: () => '未开启定时汇总',
      };

  const cronManager = config.feishuWsEnabled
    ? new CronManager({
        storeFilePath: path.join(config.dataDir, 'cron-jobs.json'),
        sendCard: (chatId, card) => feishu.sendCard(chatId, card),
        executor: async (job) => {
          if (!bot || !job?.prompt) {
            return { status: 'ok', summary: '巡检完成' };
          }
          const targetChatId = job.chatId || bot.getReportTargetChatId() || 'cron';
          const res = await bot.runPortableChat({
            chatId: targetChatId,
            prompt: job.prompt,
            allowEdits: false,
          });
          if (!res.ok) {
            return { status: 'anomaly', summary: res.error || '巡检执行异常' };
          }
          const reply = String(res.reply || '').trim();
          const hasAnomaly = /(?:异常|报错|失败|告警|error|failed|exception|500|502|503|504)/i.test(reply);
          return {
            status: hasAnomaly ? 'anomaly' : 'ok',
            summary: reply.slice(0, 600) || '巡检正常',
          };
        },
        logger,
      })
    : null;

  const persistDefaultHarness = (nextHarnessId) => {
    saveOnboardingSettings({
      updates: { defaultHarness: nextHarnessId },
    });
  };

  bot = new FeishuAgyBot({
    config,
    store,
    runner,
    scheduler,
    feishu,
    bitable,
    logger,
    ledger,
    harnesses: discoveredHarnesses,
    defaultHarnessId,
    watchdog,
    permissionGate,
    cronManager,
    ownerAccess,
    customStore,
    onPersistDefaultHarness: persistDefaultHarness,
  });

  let feedbackPoller = null;
  if (bitable.enabled) {
    const pollMinutes = Number(config.feishuBitablePollMinutes);
    const feedbackPollIntervalMs =
      Number.isFinite(pollMinutes) && pollMinutes > 0
        ? Math.max(5_000, Math.floor(pollMinutes * 60_000))
        : 60_000;
    feedbackPoller = createBitableFeedbackPoller({
      bitableSync: bitable,
      store,
      repoPath: config.targetRepo || config.defaultWorkDir || '',
      intervalMs: feedbackPollIntervalMs,
      logger,
      onFeedbackClaimed: async (claimedEnvelope) => {
        await bot.handleClaimedBitableFeedback(claimedEnvelope, feedbackPoller);
      },
      onHighRiskFlagged: async (flaggedItem) => {
        logger.warn('多维表格反馈检测到高风险提示词注入，已转人工复核', {
          recordId: flaggedItem?.recordId || '',
          riskLevel: flaggedItem?.inspection?.riskLevel || 'high',
        });
        const notifyChatId = bot.getReportTargetChatId();
        if (notifyChatId && config.feishuWsEnabled && feishu?.sendText) {
          await feishu
            .sendText(
              notifyChatId,
              `⚠️ 多维表格反馈记录（${flaggedItem?.recordId || '未知'}）触发防提示词注入拦截，已自动标记为「待人工复核」，未执行自动分析。`,
            )
            .catch(() => {});
        }
      },
    });
  }

  let doubaoMcp = null;
  let doubaoMcpAddr = null;
  if (config.doubaoMcpEnabled) {
    const mcpHandlers = createDoubaoMcpHandlers({
      config,
      store,
      runner,
      bot,
      ledger,
      bitable,
      bitableSync: bitable,
      getHarnesses: () => bot.getHarnesses(),
      onPersistDefaultHarness: persistDefaultHarness,
      logger,
    });
    doubaoMcp = createDoubaoMcpServer({
      projectRoot: PROJECT_ROOT,
      host: config.doubaoMcpHost,
      port: config.doubaoMcpPort,
      bearerToken: config.doubaoMcpToken,
      ailyJwtSecret: config.doubaoAilyJwtSecret,
      requireAilyJwt: config.doubaoRequireAilyJwt,
      handlers: mcpHandlers,
      getActivityState: () => {
        const q = runner.getQueueStatus();
        return {
          busy: Boolean(q.running || q.queueLength > 0 || q.activeWatchdogRuns > 0),
          activeTask: q.activeTask,
          activeTaskCount: (q.running ? 1 : 0) + q.queueLength,
          startedAt: processStartedAt,
        };
      },
      logger,
    });
  }

  process.on('uncaughtException', (err) => {
    logger.error('未捕获异常', { error: redactSensitive(err?.stack || err?.message || String(err)) });
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('未处理的 Promise 拒绝', {
      error: redactSensitive(reason?.stack || reason?.message || String(reason)),
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`收到 ${signal}，正在平滑关闭服务并清理活跃子进程…`);
    scheduler.stop();
    feedbackPoller?.stop();
    wsHealthMonitor?.stop();
    cronManager?.stop();
    feishu.stop();
    if (permissionGate) {
      try {
        await permissionGate.stop();
      } catch {
        // best-effort permission gate close
      }
    }
    if (doubaoMcp) {
      try {
        await doubaoMcp.close();
      } catch {
        // best-effort HTTP server close
      }
    }
    try {
      await runner.killActiveProcesses();
    } catch {
      // best-effort process tree cleanup
    }
    pidLock.release();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  if (doubaoMcp) {
    doubaoMcpAddr = await doubaoMcp.start();
  }

  if (permissionGate) {
    try {
      await permissionGate.start();
    } catch (permErr) {
      logger.warn('启动本地高危权限审批服务失败（降级运行）', {
        error: redactSensitive(permErr?.message || String(permErr)),
      });
    }
  }

  if (config.feishuWsEnabled) {
    await feishu.start();
    scheduler.start();
    feedbackPoller?.start({ immediate: false });
    wsHealthMonitor?.start();
    if (cronManager) {
      await cronManager.start({ recoverMisfires: true }).catch((cronErr) => {
        logger.warn('启动持久化巡检任务调度器失败', {
          error: redactSensitive(cronErr?.message || String(cronErr)),
        });
      });
    }
    bot.resumePendingWork();
  }

  logger.info('feishu-assistant 启动完成', {
    mode: config.feishuWsEnabled
      ? doubaoMcpAddr
        ? 'feishu-ws + doubao-mcp'
        : 'feishu-ws'
      : 'doubao-mcp-only',
    defaultHarnessId,
    readyHarnesses: readyHarnesses.map((h) => h.id),
    doubaoMcp: doubaoMcpAddr
      ? {
          mcpUrl: doubaoMcpAddr.mcpUrl,
          sseUrl: doubaoMcpAddr.sseUrl,
          healthUrl: doubaoMcpAddr.healthUrl,
          bearerAuthEnabled: Boolean(config.doubaoMcpToken),
          ailyJwtVerifyEnabled: Boolean(config.doubaoAilyJwtSecret),
        }
      : 'disabled',
    targetRepo: config.targetRepo || `（未设置，默认工作目录：${config.defaultWorkDir}）`,
    defaultDmMode: config.defaultDmMode,
    chatAllowEdits: config.chatAllowEdits,
    reportTimes: config.reportTimes,
    nextReport: scheduler.getNextRunLabel(),
    bitableEnabled: bitable.enabled,
    bitablePollMinutes: bitable.enabled ? config.feishuBitablePollMinutes : 0,
    feedbackPollerEnabled: Boolean(feedbackPoller),
  });
}

const isDirectRun = isDirectRunOf(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error('启动失败:', redactSensitive(err?.message || String(err)));
    process.exit(1);
  });
}
