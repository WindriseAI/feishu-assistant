import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process';

export const TunnelState = Object.freeze({
  IDLE: 'idle',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  STOPPED: 'stopped',
  UNAVAILABLE: 'unavailable',
  ERROR: 'error',
});

const DEFAULT_MCP_PORT = 18920;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_START_TIMEOUT_MS = 20_000;
const TRY_CLOUDFLARE_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

const CLOUDFLARED_INSTALL_GUIDE =
  '电脑上还没装公网连接工具（cloudflared）。最省事的办法是直接让 AI 助手帮你装好公网连接工具；如需手动安装，Windows 可执行 winget install Cloudflare.cloudflared，macOS 可执行 brew install cloudflared，装好后重新点「一键开启连接地址」即可。';

function safeLog(logger, level, message, meta = {}) {
  if (!logger || typeof logger[level] !== 'function') return;
  try {
    logger[level](message, meta);
  } catch {
    // Logging must never break tunnel management.
  }
}

function normalizeMcpPort(mcpPort) {
  const num = Number(mcpPort);
  return Number.isInteger(num) && num > 0 && num <= 65535 ? num : DEFAULT_MCP_PORT;
}

function normalizeTargetUrl(targetUrl, fallbackPort) {
  const raw = String(targetUrl || '').trim();
  if (!raw) {
    return `http://127.0.0.1:${fallbackPort}`;
  }
  return raw.replace(/\/+$/, '');
}

function buildMcpEndpointUrl(publicUrl) {
  const clean = String(publicUrl || '').trim().replace(/\/+$/, '');
  return clean ? `${clean}/mcp` : '';
}

function extractFirstLine(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean);
  return line || '';
}

function probeSingleBinary(execFileImpl, command, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        command,
        args,
        {
          windowsHide: true,
          timeout: timeoutMs,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (error) {
            resolve({
              available: false,
              version: '',
              errorCode: String(error.code || 'probe_failed'),
            });
            return;
          }
          resolve({
            available: true,
            version: extractFirstLine(stdout || stderr),
            errorCode: '',
          });
        },
      );
    } catch (err) {
      resolve({
        available: false,
        version: '',
        errorCode: String(err?.code || 'probe_threw'),
      });
    }
  });
}

function isCommandNotFoundError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  if (code === 'ENOENT') return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('enoent') || msg.includes('not found');
}

export function createTunnelManager(options = {}) {
  const spawnImpl = options.spawnImpl || defaultSpawn;
  const execFileImpl = options.execFileImpl || defaultExecFile;
  const mcpPort = normalizeMcpPort(options.mcpPort);
  const logger = options.logger || null;
  const probeTimeoutMs = Math.max(1000, Number(options.probeTimeoutMs) || DEFAULT_PROBE_TIMEOUT_MS);

  let activeChild = null;
  let pendingStartPromise = null;
  let intentionalStop = false;

  const state = {
    state: TunnelState.IDLE,
    provider: 'cloudflared',
    targetUrl: `http://127.0.0.1:${mcpPort}`,
    publicUrl: '',
    mcpUrl: '',
    pid: null,
    startedAt: 0,
    errorCode: '',
    message: '公网隧道尚未启动。',
    installGuide: '',
  };

  function getStatus() {
    return {
      state: state.state,
      provider: state.provider,
      targetUrl: state.targetUrl,
      publicUrl: state.publicUrl,
      mcpUrl: state.mcpUrl,
      pid: state.pid,
      startedAt: state.startedAt,
      errorCode: state.errorCode,
      message: state.message,
      installGuide: state.installGuide,
    };
  }

  function updateState(patch) {
    Object.assign(state, patch);
    return getStatus();
  }

  async function probeTools() {
    const [cloudflared, tailscale] = await Promise.all([
      probeSingleBinary(execFileImpl, 'cloudflared', ['--version'], probeTimeoutMs),
      probeSingleBinary(execFileImpl, 'tailscale', ['version'], probeTimeoutMs),
    ]);

    let recommended = 'none';
    let summary = '未检测到 cloudflared 或 tailscale，需要安装后才能一键开启临时公网隧道。';
    let installGuide = CLOUDFLARED_INSTALL_GUIDE;

    if (cloudflared.available) {
      recommended = 'cloudflared';
      summary = '已检测到 cloudflared，可以直接一键开启豆包工作所需的临时 HTTPS 隧道。';
      installGuide = '';
    } else if (tailscale.available) {
      recommended = 'tailscale';
      summary = '已检测到 tailscale（未检测到 cloudflared）。如需免配置一键临时链接，建议安装 cloudflared。';
    }

    return {
      cloudflared,
      tailscale,
      recommended,
      summary,
      installGuide,
    };
  }

  async function stopTunnel() {
    if (!activeChild) {
      pendingStartPromise = null;
      if (state.state === TunnelState.RUNNING || state.state === TunnelState.STARTING) {
        return updateState({
          state: TunnelState.STOPPED,
          publicUrl: '',
          mcpUrl: '',
          pid: null,
          errorCode: '',
          message: '公网隧道已停止。',
        });
      }
      if (state.state === TunnelState.IDLE) {
        return updateState({
          state: TunnelState.STOPPED,
          publicUrl: '',
          mcpUrl: '',
          pid: null,
          errorCode: '',
          message: '公网隧道已停止。',
        });
      }
      return getStatus();
    }

    const childToStop = activeChild;
    activeChild = null;
    pendingStartPromise = null;
    intentionalStop = true;

    updateState({
      state: TunnelState.STOPPING,
      message: '正在关闭公网隧道……',
    });

    try {
      if (typeof childToStop.kill === 'function') {
        childToStop.kill('SIGTERM');
      }
    } catch {
      // Ignore already-exited child process errors.
    }

    safeLog(logger, 'info', 'Quick tunnel stopped', { pid: childToStop.pid ?? null });

    return updateState({
      state: TunnelState.STOPPED,
      publicUrl: '',
      mcpUrl: '',
      pid: null,
      errorCode: '',
      message: '公网隧道已停止。',
    });
  }

  async function startQuickTunnel({ targetUrl, timeoutMs = DEFAULT_START_TIMEOUT_MS } = {}) {
    const resolvedTarget = normalizeTargetUrl(targetUrl, mcpPort);

    if (state.state === TunnelState.RUNNING && activeChild && state.targetUrl === resolvedTarget) {
      return {
        ok: true,
        ...getStatus(),
      };
    }

    if (pendingStartPromise && state.targetUrl === resolvedTarget) {
      return pendingStartPromise;
    }

    if (activeChild) {
      await stopTunnel();
    }

    intentionalStop = false;
    updateState({
      state: TunnelState.STARTING,
      provider: 'cloudflared',
      targetUrl: resolvedTarget,
      publicUrl: '',
      mcpUrl: '',
      pid: null,
      startedAt: 0,
      errorCode: '',
      message: '正在后台静默启动临时 HTTPS 公网隧道……',
      installGuide: '',
    });

    const effectiveTimeoutMs = Math.max(200, Number(timeoutMs) || DEFAULT_START_TIMEOUT_MS);

    const startPromise = new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let child = null;

      const finish = (ok, patch) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        pendingStartPromise = null;
        const snapshot = updateState(patch);
        resolve({ ok, ...snapshot });
      };

      try {
        child = spawnImpl('cloudflared', ['tunnel', '--no-autoupdate', '--url', resolvedTarget], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        if (isCommandNotFoundError(err)) {
          finish(false, {
            state: TunnelState.UNAVAILABLE,
            errorCode: 'cloudflared_not_installed',
            message: '本机还没有安装 cloudflared，暂时无法自动拉起公网隧道。',
            installGuide: CLOUDFLARED_INSTALL_GUIDE,
          });
          return;
        }
        finish(false, {
          state: TunnelState.ERROR,
          errorCode: String(err?.code || 'spawn_failed'),
          message: '启动公网隧道失败，请检查本机环境后重试。',
          installGuide: CLOUDFLARED_INSTALL_GUIDE,
        });
        return;
      }

      activeChild = child;

      const handleChunk = (chunk) => {
        const text = String(chunk || '');
        const match = TRY_CLOUDFLARE_URL_RE.exec(text);
        if (!match) return;
        const publicUrl = match[0].replace(/\/+$/, '');
        const mcpUrl = buildMcpEndpointUrl(publicUrl);
        safeLog(logger, 'info', 'Quick tunnel ready', {
          targetUrl: resolvedTarget,
          publicUrl,
          mcpUrl,
          pid: child.pid ?? null,
        });
        finish(true, {
          state: TunnelState.RUNNING,
          publicUrl,
          mcpUrl,
          pid: child.pid ?? null,
          startedAt: Date.now(),
          errorCode: '',
          message: '临时公网 HTTPS 隧道已就绪，可以直接把下方地址贴进豆包工作。',
          installGuide: '',
        });
      };

      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);

      child.on('error', (err) => {
        if (activeChild === child) {
          activeChild = null;
        }
        if (isCommandNotFoundError(err)) {
          finish(false, {
            state: TunnelState.UNAVAILABLE,
            pid: null,
            errorCode: 'cloudflared_not_installed',
            message: '本机还没有安装 cloudflared，暂时无法自动拉起公网隧道。',
            installGuide: CLOUDFLARED_INSTALL_GUIDE,
          });
          return;
        }
        safeLog(logger, 'warn', 'Quick tunnel process error', {
          errorCode: err?.code || 'process_error',
        });
        finish(false, {
          state: TunnelState.ERROR,
          pid: null,
          errorCode: String(err?.code || 'process_error'),
          message: '公网隧道进程启动出错，请稍后重试。',
          installGuide: CLOUDFLARED_INSTALL_GUIDE,
        });
      });

      child.on('exit', (code, signal) => {
        const wasActive = activeChild === child;
        if (wasActive) {
          activeChild = null;
        }
        if (!settled) {
          if (intentionalStop) {
            finish(false, {
              state: TunnelState.STOPPED,
              pid: null,
              errorCode: 'stopped',
              message: '公网隧道已停止。',
            });
          } else {
            finish(false, {
              state: TunnelState.ERROR,
              pid: null,
              errorCode: `exit_${code ?? signal ?? 'unknown'}`,
              message: '公网隧道在分配地址前意外退出了，请检查网络连接后重试。',
              installGuide: CLOUDFLARED_INSTALL_GUIDE,
            });
          }
          return;
        }

        if (wasActive && !intentionalStop && state.state === TunnelState.RUNNING) {
          updateState({
            state: code === 0 ? TunnelState.STOPPED : TunnelState.ERROR,
            publicUrl: '',
            mcpUrl: '',
            pid: null,
            errorCode: code === 0 ? '' : `exit_${code ?? signal ?? 'unknown'}`,
            message: code === 0 ? '公网隧道已关闭。' : '公网隧道意外断开，点一下重新开启即可恢复。',
          });
        }
      });

      timer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill?.('SIGTERM');
        } catch {
          // Ignore kill failure on timeout cleanup.
        }
        if (activeChild === child) {
          activeChild = null;
        }
        finish(false, {
          state: TunnelState.ERROR,
          pid: null,
          errorCode: 'start_timeout',
          message: '等待隧道分配公网地址超时了，请检查网络能否访问 Cloudflare 后再试。',
          installGuide: CLOUDFLARED_INSTALL_GUIDE,
        });
      }, effectiveTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });

    pendingStartPromise = startPromise;
    return startPromise;
  }

  return {
    probeTools,
    startQuickTunnel,
    getStatus,
    stopTunnel,
  };
}
