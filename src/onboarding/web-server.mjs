import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { packDoubaoSkill } from '../../ops/pack-doubao-skill.mjs';
import { PROJECT_ROOT } from '../config.mjs';
import { runHarnessTask as defaultRunHarnessTask } from '../harnesses/adapters.mjs';
import { pickDefaultHarnessId } from '../harnesses/catalog.mjs';
import { createCustomHarnessStore } from '../harnesses/custom-store.mjs';
import { discoverHarnesses as defaultDiscoverHarnesses } from '../harnesses/registry.mjs';
import {
  isLoginLaunchableHarness,
  launchHarnessLogin,
  LOGIN_BUTTON_LABEL,
} from '../harnesses/login-launcher.mjs';
import { createNoopLogger, redactSensitive, registerSensitiveSecrets } from '../logger.mjs';
import { BotStore } from '../store.mjs';
import {
  atomicWriteFile,
  readMcpToken,
  readRedactedSettings,
  readStoredAppSecret,
  resolveConfigFilePath,
  saveOnboardingSettings,
} from './env-writer.mjs';
import { canHandleHarnessRoute, createHarnessRoutesHandler } from './harness-routes.mjs';
import {
  checkFeishuAppReadiness as realCheckFeishuAppReadiness,
  createQrRegistrationManager,
  verifyFeishuCredentials as realVerifyFeishuCredentials,
} from './qr-registration.mjs';
import { renderQrSvg as realRenderQrSvg } from './qr-svg.mjs';
import { createServiceController } from './service-controller.mjs';
import { createTunnelManager as realCreateTunnelManager } from './tunnel-helper.mjs';
import {
  getDoubaoLocalSkillStatus,
  installDoubaoLocalSkill,
  uninstallDoubaoLocalSkill,
} from './doubao-local-skill.mjs';
import {
  escapeHtml,
  getFriendlyHarnessLabel,
  renderOnboardingPage,
  sanitizeAppIdForPrefill,
} from './ui-page.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18921;
const SESSION_COOKIE_NAME = 'feishu_onboarding_sid';
const MAX_BODY_BYTES = 64 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function timingSafeEqualStr(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length === 0 || left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

/**
 * 本机没有任何就绪 AI 时，不把未就绪工具写成默认，留空让后续首个就绪 AI 自动接管。
 */
export function normalizeDefaultHarnessForSave(requestedHarness, harnesses = []) {
  const requested = String(requestedHarness || '').trim();
  if (!requested) return '';
  const list = Array.isArray(harnesses) ? harnesses : [];
  const readyCount = list.filter((item) => item?.ready === true).length;
  if (readyCount === 0) {
    return '';
  }
  return requested;
}

/**
 * 保存代码目录前自动剥掉首尾包裹引号，并校验必须是真实存在的本地文件夹。
 */
export function normalizeTargetRepoPath(rawValue) {
  const stripped = String(rawValue || '')
    .trim()
    .replace(/^["'`“”‘’]+/, '')
    .replace(/["'`“”‘’]+$/, '')
    .trim();
  if (!stripped) return '';
  let stat = null;
  try {
    stat = fs.statSync(stripped);
  } catch {
    const err = new Error('找不到这个文件夹，请核对路径是否存在');
    err.statusCode = 400;
    throw err;
  }
  if (!stat.isDirectory()) {
    const err = new Error('找不到这个文件夹，请核对路径是否存在');
    err.statusCode = 400;
    throw err;
  }
  return stripped;
}

/**
 * 只探测本机回环 MCP 健康接口，供远程隧道开启前确认飞书助手真的在线。
 */
export async function probeLocalMcpHealth(mcpPort, { timeoutMs = 800 } = {}) {
  const port = Number(mcpPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal });
    return Boolean(response && response.ok);
  } catch {
    return false;
  }
}

function assertLoopbackOnlyHost(host) {
  const normalized = String(host ?? '').trim().toLowerCase();
  if (normalized !== '127.0.0.1') {
    throw new Error(`安全拦截：配置中心仅允许绑定 127.0.0.1，禁止绑定 ${String(host)}`);
  }
  return '127.0.0.1';
}

function isAllowedHostHeader(rawHost, expectedPort) {
  if (!rawHost || typeof rawHost !== 'string') return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.includes('@') || trimmed.includes('/') || trimmed.includes('\\')) {
    return false;
  }
  const match = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(trimmed);
  if (!match) return false;
  const hostname = match[1];
  const portStr = match[2];
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    return false;
  }
  if (portStr !== undefined && Number(portStr) !== expectedPort) {
    return false;
  }
  return true;
}

function isAllowedLocalOrigin(rawOrigin, expectedPort) {
  if (!rawOrigin || typeof rawOrigin !== 'string') return false;
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    const originPort = parsed.port ? Number(parsed.port) : 80;
    return originPort === expectedPort;
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader) {
  const map = new Map();
  if (!cookieHeader || typeof cookieHeader !== 'string') return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      map.set(key, val);
    }
  }
  return map;
}

function buildSecurityHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(
    statusCode,
    buildSecurityHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      ...extraHeaders,
    }),
  );
  res.end(body);
}

function sendHtml(res, statusCode, html, cspNonce = '', extraHeaders = {}) {
  const csp = cspNonce
    ? `default-src 'self'; script-src 'nonce-${cspNonce}'; style-src 'nonce-${cspNonce}'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
    : `default-src 'none'; frame-ancestors 'none'`;
  res.writeHead(
    statusCode,
    buildSecurityHeaders({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'Content-Length': Buffer.byteLength(html, 'utf8'),
      ...extraHeaders,
    }),
  );
  res.end(html);
}

function isAllowedFetchSite(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (!fetchSite) return true;
  return fetchSite === 'same-origin';
}

export function writeOnboardingRuntimeState(stateFilePath, state) {
  if (!stateFilePath) return;
  const payload = {
    pid: Number(state?.pid) || process.pid,
    port: Number(state?.port) || 0,
    setupUrl: String(state?.setupUrl || ''),
    startedAt: String(state?.startedAt || new Date().toISOString()),
  };
  atomicWriteFile(stateFilePath, `${JSON.stringify(payload, null, 2)}\n`);
}

export function readOnboardingRuntimeState(stateFilePath) {
  if (!stateFilePath || !fs.existsSync(stateFilePath)) return null;
  try {
    const raw = fs.readFileSync(stateFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const port = Number(parsed.port);
    const pid = Number(parsed.pid);
    const setupUrl = String(parsed.setupUrl || '').trim();
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !setupUrl) {
      return null;
    }
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
      port,
      setupUrl,
      startedAt: String(parsed.startedAt || ''),
    };
  } catch {
    return null;
  }
}

export function removeOnboardingRuntimeState(stateFilePath, expectedPid = process.pid) {
  if (!stateFilePath || !fs.existsSync(stateFilePath)) return;
  try {
    if (Number.isInteger(expectedPid) && expectedPid > 0) {
      const current = readOnboardingRuntimeState(stateFilePath);
      if (current && current.pid > 0 && current.pid !== expectedPid) {
        return;
      }
    }
    fs.unlinkSync(stateFilePath);
  } catch {
    // ignore cleanup errors
  }
}

/** 用系统默认浏览器打开本机链接（隐藏窗口，不弹黑框）。 */
export function openUrlInDefaultBrowser(url) {
  const target = String(url || '');
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(target)) return false;
  try {
    const opts = { detached: true, stdio: 'ignore', windowsHide: true };
    const child =
      process.platform === 'win32'
        ? spawn('rundll32', ['url.dll,FileProtocolHandler', target], opts)
        : process.platform === 'darwin'
          ? spawn('open', [target], opts)
          : spawn('xdg-open', [target], opts);
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function renderUnauthorizedHtml(message, cspNonce = '') {
  const safeNonce = escapeHtml(cspNonce);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>需要从本机入口打开</title>
  <style nonce="${safeNonce}">
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #F7F8FA;
      color: #1F2329;
      padding: 48px 20px;
      text-align: center;
    }
    .unauth-card {
      max-width: 460px;
      margin: 0 auto;
      background: #FFFFFF;
      border: 1px solid #E5E7EB;
      border-radius: 14px;
      padding: 28px 24px;
    }
    .unauth-title {
      font-size: 18px;
      margin: 0 0 10px;
    }
    .unauth-desc {
      font-size: 14px;
      color: #646A73;
      margin: 0;
      line-height: 1.6;
    }
    .unauth-action { margin: 18px 0 6px; }
    .unauth-btn {
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      color: #FFFFFF;
      background: #3370FF;
      border: 0;
      border-radius: 10px;
      padding: 10px 18px;
      cursor: pointer;
    }
    .unauth-btn:disabled { opacity: 0.6; cursor: default; }
    .unauth-note { min-height: 1.6em; }
    .unauth-foot { margin-top: 14px; font-size: 12px; color: #8F959E; }
  </style>
</head>
<body>
  <div class="unauth-card">
    <h1 class="unauth-title">这个地址少了本机令牌</h1>
    <p class="unauth-desc">想在这个浏览器里用：先点下面的按钮，在默认浏览器重新打开配置页，再在那边点右上角「换个浏览器打开」，把复制的链接粘贴到这里的地址栏。</p>
    ${cspNonce ? `<p class="unauth-action"><button id="reopenBtn" type="button" class="unauth-btn">在默认浏览器重新打开</button></p>
    <p id="reopenNote" class="unauth-desc unauth-note" role="status" aria-live="polite"></p>` : ''}
    <p class="unauth-desc unauth-foot">${escapeHtml(message)}</p>
  </div>
  ${cspNonce ? `<script nonce="${escapeHtml(cspNonce)}">
  (function () {
    var btn = document.getElementById('reopenBtn');
    var note = document.getElementById('reopenNote');
    if (!btn) return;
    btn.addEventListener('click', function () {
      btn.disabled = true;
      fetch('/api/reopen-setup', { method: 'POST', credentials: 'same-origin' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          note.textContent = d && d.ok
            ? '已在默认浏览器打开。去那边点右上角「换个浏览器打开」，复制的链接粘贴到这里就行。'
            : (d && d.error) || '没打开成功，请双击启动文件重新打开。';
        })
        .catch(function () { note.textContent = '没打开成功，请双击启动文件重新打开。'; })
        .then(function () { setTimeout(function () { btn.disabled = false; }, 3000); });
    });
  })();
  </script>` : ''}
</body>
</html>`;
}

async function readJsonBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        const err = new Error('请求体超出大小限制');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('请求内容必须为 JSON 对象');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('请求 JSON 格式不正确');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function translateFeishuAuthError(code, msg) {
  const num = Number(code);
  if (num === 10003) return '应用编号不存在，请检查是否复制完整';
  if (num === 10014) return '应用密钥不正确，请重新从飞书后台复制';
  if (num === 99991663 || num === 99991664) return '飞书密钥校验未通过，请确认应用编号与密钥配对无误';
  if (msg) return `飞书校验未通过：${redactSensitive(String(msg))}`;
  return '飞书密钥校验未通过，请核对应用编号和应用密钥';
}

export async function defaultVerifyFeishuCredentials({ appId, appSecret, domain = 'feishu' }) {
  const cleanId = String(appId || '').trim();
  const cleanSecret = String(appSecret || '').trim();
  if (!cleanId) {
    return { ok: false, code: 'MISSING_APP_ID', message: '请先填写飞书应用编号' };
  }
  if (!cleanSecret) {
    return { ok: false, code: 'MISSING_APP_SECRET', message: '请先填写飞书应用密钥' };
  }

  registerSensitiveSecrets([cleanSecret]);

  const endpoint =
    domain === 'lark'
      ? 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal'
      : 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';

  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: cleanId, app_secret: cleanSecret }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) {
      return {
        ok: false,
        code: `HTTP_${resp.status}`,
        message: `连接飞书服务器异常（状态码 ${resp.status}），请检查本机网络后重试`,
      };
    }
    if (data.code === 0 && typeof data.tenant_access_token === 'string' && data.tenant_access_token.length > 0) {
      return { ok: true, code: '0', message: '飞书密钥验证通过' };
    }
    return {
      ok: false,
      code: String(data.code ?? 'AUTH_FAILED'),
      message: translateFeishuAuthError(data.code, data.msg),
    };
  } catch (err) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: `无法连接飞书接口：${redactSensitive(err?.message || '网络超时')}`,
    };
  }
}

export function defaultRenderQrSvg(authUrl) {
  const label = authUrl ? '请点右侧按钮打开飞书授权' : '扫码授权准备中';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180" role="img" aria-label="飞书授权引导图">
  <rect x="2" y="2" width="176" height="176" rx="12" fill="#FFFFFF" stroke="#E5E7EB" stroke-width="2"/>
  <rect x="20" y="20" width="38" height="38" rx="6" fill="none" stroke="#3370FF" stroke-width="6"/>
  <rect x="31" y="31" width="16" height="16" rx="2" fill="#3370FF"/>
  <rect x="122" y="20" width="38" height="38" rx="6" fill="none" stroke="#3370FF" stroke-width="6"/>
  <rect x="133" y="31" width="16" height="16" rx="2" fill="#3370FF"/>
  <rect x="20" y="122" width="38" height="38" rx="6" fill="none" stroke="#3370FF" stroke-width="6"/>
  <rect x="31" y="133" width="16" height="16" rx="2" fill="#3370FF"/>
  <rect x="74" y="74" width="32" height="32" rx="6" fill="#EFF4FF" stroke="#3370FF" stroke-width="2"/>
  <text x="90" y="95" text-anchor="middle" font-size="14" font-weight="600" fill="#3370FF">飞书</text>
  <text x="90" y="148" text-anchor="middle" font-size="10" fill="#646A73">${escapeHtml(label)}</text>
</svg>`;
}

function mapQrStateToStatus(rawState) {
  const normalized = String(rawState || '').trim().toLowerCase();
  if (normalized === 'authorized' || normalized === 'confirmed' || normalized === 'success' || normalized === 'completed') {
    return 'confirmed';
  }
  if (normalized === 'awaiting_scan' || normalized === 'pending' || normalized === 'idle') {
    return 'pending';
  }
  if (normalized === 'scanned') return 'scanned';
  if (normalized === 'expired') return 'expired';
  if (normalized === 'unsupported') return 'unsupported';
  return 'error';
}

export function adaptQrManager(rawManager) {
  if (!rawManager) return null;
  if (typeof rawManager.start === 'function' && typeof rawManager.poll === 'function') {
    return rawManager;
  }
  if (typeof rawManager.startSession === 'function' && typeof rawManager.pollSession === 'function') {
    return {
      async start({ domain = 'feishu' } = {}) {
        const res = await rawManager.startSession({ domain });
        const status = mapQrStateToStatus(res?.state);
        return {
          sessionId: String(res?.sessionId || '').trim(),
          status,
          authUrl: String(res?.verificationUrl || res?.qrUrl || '').trim(),
          qrUrl: String(res?.qrUrl || res?.verificationUrl || '').trim(),
          expiresIn: Number(res?.remainingSec) || 0,
          intervalSec: Number(res?.intervalSec) || 5,
          userCode: String(res?.userCode || '').trim(),
          domain: res?.domain === 'lark' ? 'lark' : 'feishu',
          errorCode: String(res?.errorCode || '').trim(),
          message: String(res?.message || '').trim(),
          fallbackHint: String(res?.fallbackHint || '').trim(),
        };
      },
      async poll(sessionId) {
        const res = await rawManager.pollSession(sessionId);
        const status = mapQrStateToStatus(res?.state);
        if (status === 'confirmed' && typeof rawManager.consumeAuthorizedCredentials === 'function') {
          const creds = rawManager.consumeAuthorizedCredentials(sessionId);
          if (creds && creds.appId && creds.appSecret) {
            return {
              status: 'confirmed',
              appId: creds.appId,
              appSecret: creds.appSecret,
              domain: creds.domain || res?.domain || 'feishu',
              openId: creds.openId || res?.openId || '',
              message: String(res?.message || '').trim(),
            };
          }
        }
        return {
          status,
          intervalSec: Number(res?.intervalSec) || 5,
          remainingSec: Number(res?.remainingSec) || 0,
          domain: res?.domain === 'lark' ? 'lark' : 'feishu',
          errorCode: String(res?.errorCode || '').trim(),
          message: String(res?.message || '').trim(),
          fallbackHint: String(res?.fallbackHint || '').trim(),
        };
      },
    };
  }
  return null;
}

export function normalizeTunnelStatus(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      running: false,
      state: 'idle',
      provider: 'cloudflared',
      publicUrl: '',
      mcpUrl: '',
      message: '尚未开启连接地址',
      installGuide: '',
    };
  }
  const state = String(raw.state || (raw.running ? 'running' : 'idle'));
  const running = typeof raw.running === 'boolean' ? raw.running : state === 'running';
  return {
    ...raw,
    state,
    running,
    publicUrl: String(raw.publicUrl || ''),
    mcpUrl: String(raw.mcpUrl || ''),
    message: String(raw.message || ''),
    installGuide: String(raw.installGuide || ''),
  };
}

export function adaptTunnelManager(rawManager) {
  if (!rawManager) return null;
  return {
    async getStatus() {
      if (typeof rawManager.getStatus !== 'function') {
        return normalizeTunnelStatus(null);
      }
      return normalizeTunnelStatus(await rawManager.getStatus());
    },
    async start({ port = 18920 } = {}) {
      if (typeof rawManager.start === 'function') {
        return normalizeTunnelStatus(await rawManager.start({ port }));
      }
      if (typeof rawManager.startQuickTunnel === 'function') {
        const targetPort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : 18920;
        return normalizeTunnelStatus(
          await rawManager.startQuickTunnel({ targetUrl: `http://127.0.0.1:${targetPort}` }),
        );
      }
      return normalizeTunnelStatus(null);
    },
    async stop() {
      if (typeof rawManager.stop === 'function') {
        return normalizeTunnelStatus(await rawManager.stop());
      }
      if (typeof rawManager.stopTunnel === 'function') {
        return normalizeTunnelStatus(await rawManager.stopTunnel());
      }
      return normalizeTunnelStatus(null);
    },
  };
}

function formatHarnessesForUi(harnesses = []) {
  return (Array.isArray(harnesses) ? harnesses : []).map((item) => ({
    id: String(item.id || ''),
    name: String(item.name || item.id || ''),
    label: getFriendlyHarnessLabel(item.id, item.name),
    installed: Boolean(item.installed),
    ready: Boolean(item.ready),
    reason: redactSensitive(String(item.reason || '')),
    ...(item.loginAction && typeof item.loginAction === 'object'
      ? { loginAction: { ...item.loginAction } }
      : {}),
  }));
}

function pickRecommendedHarness(harnesses, configuredDefault) {
  const list = Array.isArray(harnesses) ? harnesses : [];
  if (list.length === 0) return configuredDefault || '';
  if (list.some((item) => item && item.ready === true)) {
    return pickDefaultHarnessId(list, configuredDefault);
  }
  return configuredDefault || list[0]?.id || '';
}

/* -------------------------------------------------------------------------- */
/* 负责人身份与同事使用权限（owner-state.json）                                    */
/* -------------------------------------------------------------------------- */

export const ACCESS_MODES = Object.freeze(['solo', 'group_collab', 'org_open']);
export const DEFAULT_ACCESS_MODE = 'group_collab';
export const OWNER_REBIND_TTL_MS = 10 * 60 * 1000;
const OWNER_STATE_FILENAME = 'owner-state.json';

export function normalizeAccessMode(raw) {
  const mode = String(raw || '').trim().toLowerCase();
  return ACCESS_MODES.includes(mode) ? mode : DEFAULT_ACCESS_MODE;
}

function toEpochMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value).trim();
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(ms) ? ms : 0;
}

function emptyOwnerState() {
  return {
    version: 1,
    ownerOpenId: '',
    boundAt: '',
    boundVia: '',
    accessMode: DEFAULT_ACCESS_MODE,
    pendingRebind: null,
  };
}

/** 把磁盘或外部控制器给的状态收成统一契约，脏数据一律回落到安全默认值。 */
export function normalizeOwnerState(raw) {
  const base = emptyOwnerState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const pending = raw.pendingRebind;
  const code = pending && typeof pending === 'object' ? String(pending.code || '').trim() : '';
  return {
    ...raw,
    version: 1,
    ownerOpenId: typeof raw.ownerOpenId === 'string' ? raw.ownerOpenId.trim() : '',
    boundAt: raw.boundAt == null ? '' : String(raw.boundAt),
    boundVia: typeof raw.boundVia === 'string' ? raw.boundVia : '',
    accessMode: normalizeAccessMode(raw.accessMode),
    pendingRebind: /^\d{4}$/.test(code) ? { ...pending, code } : null,
  };
}

/** 只露首尾，完整编号绝不进网页。 */
export function maskOpenId(openId) {
  const id = String(openId || '').trim();
  if (!id) return '';
  if (id.length <= 8) return `${id.slice(0, 2)}…`;
  return `${id.slice(0, 5)}…${id.slice(-4)}`;
}

/** 给网页的负责人状态视图：过期的配对码视为不存在。 */
export function buildOwnerView(state, now = Date.now()) {
  const safe = normalizeOwnerState(state);
  const pending = safe.pendingRebind;
  const expiresAtMs = pending ? toEpochMs(pending.expiresAt) : 0;
  const pendingActive = Boolean(pending && expiresAtMs > now);
  return {
    accessMode: safe.accessMode,
    owner: {
      bound: Boolean(safe.ownerOpenId),
      maskedId: maskOpenId(safe.ownerOpenId),
      boundAt: safe.boundAt || '',
      boundVia: safe.boundVia || '',
      pendingRebind: pendingActive
        ? { active: true, code: pending.code, expiresAt: pending.expiresAt }
        : null,
    },
  };
}

function generatePairingCode() {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

/**
 * 兜底的负责人状态读写器：直接读写 dataDir/owner-state.json。
 * 只在真要改的时候才落盘，单纯读取绝不创建文件。
 */
export function createFileOwnerAccess({ filePath, now = () => Date.now() } = {}) {
  const target = path.resolve(String(filePath || OWNER_STATE_FILENAME));

  function read() {
    try {
      return normalizeOwnerState(JSON.parse(fs.readFileSync(target, 'utf8')));
    } catch {
      return emptyOwnerState();
    }
  }

  function write(next) {
    const normalized = normalizeOwnerState(next);
    atomicWriteFile(target, `${JSON.stringify(normalized, null, 2)}\n`);
    return normalized;
  }

  return {
    filePath: target,
    getState: read,
    setAccessMode(mode) {
      const state = read();
      state.accessMode = normalizeAccessMode(mode);
      return write(state);
    },
    startRebind() {
      const state = read();
      const createdAt = now();
      state.pendingRebind = {
        code: generatePairingCode(),
        createdAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(createdAt + OWNER_REBIND_TTL_MS).toISOString(),
      };
      return write(state);
    },
    cancelRebind() {
      const state = read();
      if (!state.pendingRebind) return state;
      state.pendingRebind = null;
      return write(state);
    },
    setOwner({ openId = '', via = '' } = {}) {
      const state = read();
      const id = String(openId || '').trim();
      state.ownerOpenId = id;
      state.boundAt = id ? new Date(now()).toISOString() : '';
      state.boundVia = id ? String(via || '') : '';
      state.pendingRebind = null;
      return write(state);
    },
  };
}

/**
 * 接上外部注入的负责人控制器（由机器人那一侧提供）；缺哪个方法就用文件兜底补哪个，
 * 方法名按常见写法依次尝试，保证两路并行开发不必同时落地也能跑通。
 */
export function adaptOwnerAccess(rawController, fallback) {
  const raw = rawController && typeof rawController === 'object' ? rawController : null;
  function pick(...names) {
    if (!raw) return null;
    for (const name of names) {
      if (typeof raw[name] === 'function') return raw[name].bind(raw);
    }
    return null;
  }
  const getFn = pick('getState', 'readState', 'read', 'load');
  const setModeFn = pick('setAccessMode');
  const startFn = pick('startRebind', 'startRebindCode', 'createPendingRebind', 'beginRebind');
  const cancelFn = pick('cancelRebind', 'cancelRebindCode', 'clearPendingRebind');
  const setOwnerObjFn = pick('setOwner', 'claimOwner');
  const bindOwnerFn = pick('bindOwner');
  const clearOwnerFn = pick('clearOwner', 'unbindOwner');

  async function readState() {
    if (getFn) return normalizeOwnerState(await getFn());
    return fallback.getState();
  }

  return {
    readState,
    async setAccessMode(mode) {
      if (setModeFn) {
        await setModeFn(mode);
        return readState();
      }
      return fallback.setAccessMode(mode);
    },
    async startRebind() {
      if (startFn) {
        await startFn();
        return readState();
      }
      return fallback.startRebind();
    },
    async cancelRebind() {
      if (cancelFn) {
        await cancelFn();
        return readState();
      }
      return fallback.cancelRebind();
    },
    async setOwner(payload = {}) {
      const cleanId = String(payload?.openId || '').trim();
      const via = String(payload?.via || '').trim();
      if (!cleanId) {
        if (clearOwnerFn) {
          await clearOwnerFn();
          return readState();
        }
        if (setOwnerObjFn) {
          await setOwnerObjFn({ openId: '', via: '' });
          return readState();
        }
        return fallback.setOwner({ openId: '', via: '' });
      }
      if (bindOwnerFn) {
        await bindOwnerFn(cleanId, { via: via || 'qr_register' });
        return readState();
      }
      if (setOwnerObjFn) {
        await setOwnerObjFn({ openId: cleanId, via: via || 'qr_register' });
        return readState();
      }
      return fallback.setOwner({ openId: cleanId, via: via || 'qr_register' });
    },
  };
}

export function createOnboardingWebServer(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
  const resolvedConfigPath = resolveConfigFilePath({
    projectRoot,
    configFilePath: options.configFilePath,
  });
  const bindHost = assertLoopbackOnlyHost(options.host ?? DEFAULT_HOST);
  const requestedPort = options.port !== undefined ? Number(options.port) : DEFAULT_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`无效端口号：${String(options.port)}`);
  }

  const bootToken =
    typeof options.bootToken === 'string' && options.bootToken.trim().length >= 16
      ? options.bootToken.trim()
      : crypto.randomBytes(32).toString('hex');

  const logger = options.logger || createNoopLogger();
  const defaultAppId = sanitizeAppIdForPrefill(options.defaultAppId || '');
  const loginLauncher = typeof options.loginLauncher === 'function' ? options.loginLauncher : launchHarnessLogin;
  const loginPlatform =
    typeof options.loginPlatform === 'string' && options.loginPlatform ? options.loginPlatform : process.platform;
  // `node --test` 下没显式给用户目录时，改用临时目录：测试绝不能装进或卸掉真实用户目录里的技能。
  const localSkillHomeDir = path.resolve(
    String(
      options.localSkillHomeDir ||
        (process.env.NODE_TEST_CONTEXT ? path.join(os.tmpdir(), `feishu-test-home-${process.pid}`) : os.homedir()),
    ),
  );
  const probeMcpHealth =
    typeof options.probeMcpHealth === 'function' ? options.probeMcpHealth : probeLocalMcpHealth;
  const closeSetupWebAfterUninstall =
    options.closeSetupWebAfterUninstall === undefined
      ? null
      : Boolean(options.closeSetupWebAfterUninstall);

  const discoverHarnessesFn = options.discoverHarnesses || defaultDiscoverHarnesses;
  const qrManager = adaptQrManager(options.qrManager || createQrRegistrationManager({ logger }));
  const verifyCredentialsFn = options.verifyCredentials || realVerifyFeishuCredentials;
  const checkReadinessFn = options.checkAppReadiness || realCheckFeishuAppReadiness;
  const openBrowserFn = typeof options.openBrowser === 'function' ? options.openBrowser : openUrlInDefaultBrowser;
  let lastReopenAt = 0;
  let readinessCache = null;
  const READINESS_CACHE_MS = 5 * 60 * 1000;

  // 连上之后还差哪一步：缺哪些权限（给直达开通页的链接）、可用范围是不是只有负责人自己。只读，5 分钟缓存。
  async function getFeishuReadiness(forceRefresh = false) {
    const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
    if (!settings?.appId || !settings?.hasAppSecret) {
      return { ok: false, code: 'not_configured' };
    }
    const cacheId = `${settings.appId}|${settings.domain || 'feishu'}`;
    if (!forceRefresh && readinessCache && readinessCache.cacheId === cacheId && nowFn() - readinessCache.at < READINESS_CACHE_MS) {
      return readinessCache.value;
    }
    const storedSecret = readStoredAppSecret({ configFilePath: resolvedConfigPath });
    registerSensitiveSecrets([storedSecret]);
    let value;
    try {
      value = await checkReadinessFn({ appId: settings.appId, appSecret: storedSecret, domain: settings.domain || 'feishu' });
    } catch (err) {
      logger.warn('检查飞书应用就绪状态失败', { error: redactSensitive(err?.message || String(err)) });
      value = { ok: false, code: 'check_failed' };
    }
    readinessCache = { cacheId, at: nowFn(), value };
    return value;
  }
  const renderQrSvgFn = options.renderQrSvg || realRenderQrSvg;
  const renderPageFn =
    typeof options.renderOnboardingPage === 'function' ? options.renderOnboardingPage : renderOnboardingPage;
  const tunnelManager = adaptTunnelManager(options.tunnelManager || realCreateTunnelManager({ logger }));
  const serviceController = options.serviceController || createServiceController({ projectRoot, logger });
  const skillZipPath = path.resolve(
    options.skillZipPath || path.join(projectRoot, 'dist', 'feishu-local-harness-skill.zip'),
  );
  const runtimeStateFile = options.runtimeStateFile ? path.resolve(options.runtimeStateFile) : '';
  // 数据目录：显式传入优先；其次跟运行状态文件同目录（正式启动时就在 data/ 下）；
  // 最后跟配置文件同级的 data/，测试用临时配置时自然落在临时目录里，不污染仓库。
  const dataDir = path.resolve(
    options.dataDir ||
      (runtimeStateFile ? path.dirname(runtimeStateFile) : path.join(path.dirname(resolvedConfigPath), 'data')),
  );
  const ownerAccess = adaptOwnerAccess(
    options.ownerAccess,
    createFileOwnerAccess({
      filePath: path.join(dataDir, OWNER_STATE_FILENAME),
      now: () => (typeof options.now === 'function' ? options.now() : Date.now()),
    }),
  );
  const customStore = options.customStore || createCustomHarnessStore({ dataDir });
  const attachedBot = options.bot || null;
  const hasCustomDiscover = typeof options.discoverHarnesses === 'function';
  const effectiveDiscoverHarnesses = async (discoverOpts = {}) => {
    if (hasCustomDiscover) {
      return await discoverHarnessesFn(discoverOpts);
    }
    return await defaultDiscoverHarnesses({
      ...discoverOpts,
      dataDir,
      customStore,
    });
  };

  const QR_REUSE_MIN_REMAINING_MS = 60_000;
  const idleSleepMs =
    Number.isFinite(Number(options.idleSleepMs)) && Number(options.idleSleepMs) > 0
      ? Number(options.idleSleepMs)
      : 0;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  const sessions = new Map();
  const qrSessionMeta = new Map();
  const activeQrByDomain = new Map();
  const inFlightQrByDomain = new Map();
  const invalidatedQrSessions = new Set();
  const completedQrSessions = new Map();
  let cachedHarnesses = null;
  let cachedHarnessHelp = null;
  let actualPort = requestedPort;
  let started = false;
  let lastActivityAt = nowFn();
  let idleSleepTimer = null;

  function trimSingleLineField(rawValue) {
    if (typeof rawValue !== 'string') return '';
    // Only strip horizontal whitespace & BOM at both ends; preserve \r/\n/\0 so env-writer security guard still intercepts injection.
    return rawValue.replace(/^[ \t\u00A0\uFEFF]+|[ \t\u00A0\uFEFF]+$/g, '');
  }

  function isServiceBusy(status) {
    if (!status || typeof status !== 'object') return false;
    if (status.busy === true) return true;
    if (Number(status.activeTaskCount || 0) > 0) return true;
    const taskLabel = String(status.activeTask || '').trim();
    if (taskLabel && taskLabel !== '空闲' && taskLabel.toLowerCase() !== 'idle') return true;
    return false;
  }

  function getActiveQrSessionCount() {
    const now = nowFn();
    for (const [dom, entry] of activeQrByDomain.entries()) {
      if (
        !entry ||
        invalidatedQrSessions.has(entry.sessionId) ||
        completedQrSessions.has(entry.sessionId) ||
        entry.expiresAt <= now
      ) {
        activeQrByDomain.delete(dom);
      }
    }
    return activeQrByDomain.size;
  }

  function invalidatePendingQrSessions(exceptSessionId = '') {
    for (const sid of qrSessionMeta.keys()) {
      if (sid === exceptSessionId || completedQrSessions.has(sid)) continue;
      invalidatedQrSessions.add(sid);
      qrSessionMeta.delete(sid);
    }
    for (const [dom, entry] of activeQrByDomain.entries()) {
      if (!entry || entry.sessionId !== exceptSessionId) {
        if (entry?.sessionId && !completedQrSessions.has(entry.sessionId)) {
          invalidatedQrSessions.add(entry.sessionId);
        }
        activeQrByDomain.delete(dom);
      }
    }
    inFlightQrByDomain.clear();
  }

  /**
 * 只有当前进程本身就是后台常驻的配置页时，才在卸载响应刷出后延迟自行退出，避免测试或前台调用误关服务。
 */
  function shouldCloseSetupWebAfterUninstall() {
    if (closeSetupWebAfterUninstall !== null) return closeSetupWebAfterUninstall;
    if (!runtimeStateFile) return false;
    try {
      const state = JSON.parse(fs.readFileSync(runtimeStateFile, 'utf8'));
      return Number(state?.pid) === process.pid;
    } catch {
      return false;
    }
  }

  async function canIdleSleep() {
    const tunnel = await getTunnelStatusSafe();
    if (tunnel && tunnel.running) {
      return { allowed: false, reason: 'doubao_tunnel_running' };
    }
    if (getActiveQrSessionCount() > 0) {
      return { allowed: false, reason: 'active_qr_session' };
    }
    return { allowed: true, reason: 'idle' };
  }

  function signHmacHex(purpose, payload) {
    return crypto.createHmac('sha256', bootToken).update(`${purpose}:${payload}`).digest('hex');
  }

  function deriveCsrfToken(sid) {
    return signHmacHex('csrf:v1', sid);
  }

  function verifyStatelessSessionId(rawSid) {
    if (typeof rawSid !== 'string' || !rawSid.startsWith('v1.')) return null;
    const parts = rawSid.split('.');
    if (parts.length !== 4) return null;
    const [, expStr, nonceHex, sigHex] = parts;
    if (!/^\d{10,16}$/.test(expStr) || !/^[a-f0-9]{16,64}$/i.test(nonceHex) || !/^[a-f0-9]{64}$/i.test(sigHex)) {
      return null;
    }
    const expMs = Number(expStr);
    const now = nowFn();
    if (!Number.isFinite(expMs) || expMs <= now) {
      return null;
    }
    const payload = `v1.${expStr}.${nonceHex}`;
    const expectedSig = signHmacHex('sid:v1', payload);
    if (!timingSafeEqualStr(sigHex, expectedSig)) {
      return null;
    }
    return {
      sid: rawSid,
      csrfToken: deriveCsrfToken(rawSid),
      createdAt: now,
      expiresAt: expMs,
    };
  }

  function pruneExpiredSessions() {
    const now = nowFn();
    for (const [sid, session] of sessions.entries()) {
      if (now - session.createdAt > SESSION_TTL_MS || (session.expiresAt && now > session.expiresAt)) {
        sessions.delete(sid);
      }
    }
  }

  function createSession() {
    pruneExpiredSessions();
    const now = nowFn();
    const expMs = now + SESSION_TTL_MS;
    const nonceHex = crypto.randomBytes(16).toString('hex');
    const payload = `v1.${expMs}.${nonceHex}`;
    const sigHex = signHmacHex('sid:v1', payload);
    const sid = `${payload}.${sigHex}`;
    const csrfToken = deriveCsrfToken(sid);
    const session = { sid, csrfToken, createdAt: now, expiresAt: expMs };
    sessions.set(sid, session);
    return session;
  }

  function getSessionFromRequest(req) {
    pruneExpiredSessions();
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies.get(SESSION_COOKIE_NAME);
    if (!sid) return null;
    for (const [storedSid, session] of sessions.entries()) {
      if (timingSafeEqualStr(storedSid, sid)) {
        return session;
      }
    }
    const verified = verifyStatelessSessionId(sid);
    if (verified) {
      sessions.set(verified.sid, verified);
      return verified;
    }
    return null;
  }

  function validatePostSecurity(req) {
    const session = getSessionFromRequest(req);
    if (!session) {
      return { ok: false, reason: '缺少有效页面会话，请从配置页重新操作' };
    }
    const csrfHeader = req.headers['x-csrf-token'];
    if (typeof csrfHeader !== 'string' || !timingSafeEqualStr(csrfHeader.trim(), session.csrfToken)) {
      return { ok: false, reason: '安全校验令牌无效，请刷新配置页面后重试' };
    }
    const originHeader = req.headers.origin;
    if (!isAllowedLocalOrigin(originHeader, actualPort)) {
      return { ok: false, reason: '来源校验未通过，仅允许本机配置页发起请求' };
    }
    if (!isAllowedFetchSite(req)) {
      return { ok: false, reason: '跨站或跨端口请求已被拦截' };
    }
    return { ok: true, session };
  }

  function validateGetApiSecurity(req, { requireCsrf = true } = {}) {
    const session = getSessionFromRequest(req);
    if (!session) {
      return { ok: false, statusCode: 401, reason: '未授权访问，请先通过配置页入口打开' };
    }
    if (!isAllowedFetchSite(req)) {
      return { ok: false, statusCode: 403, reason: '跨站或跨端口请求已被拦截' };
    }
    const originHeader = req.headers.origin;
    if (originHeader && !isAllowedLocalOrigin(originHeader, actualPort)) {
      return { ok: false, statusCode: 403, reason: '来源校验未通过，仅允许本机配置页发起请求' };
    }
    if (requireCsrf) {
      const csrfHeader = req.headers['x-csrf-token'];
      if (typeof csrfHeader !== 'string' || !timingSafeEqualStr(csrfHeader.trim(), session.csrfToken)) {
        return { ok: false, statusCode: 403, reason: '安全校验令牌无效，请刷新配置页面后重试' };
      }
    }
    return { ok: true, session };
  }

  async function startOrRestartService(serviceOpts = {}) {
    const effectiveOpts = {
      takeoverForeign: true,
      ...serviceOpts,
    };
    const current = await getServiceStatusSafe();
    if (current?.running) {
      return typeof serviceController.restart === 'function'
        ? await serviceController.restart(effectiveOpts)
        : (await serviceController.stop(), await serviceController.startBackground(effectiveOpts));
    }
    return await serviceController.startBackground(effectiveOpts);
  }

  async function restartServiceIfRunning(serviceOpts = {}) {
    const effectiveOpts = {
      takeoverForeign: true,
      ...serviceOpts,
    };
    const current = await getServiceStatusSafe();
    if (!current?.running) {
      return { restarted: false, service: current };
    }
    const service =
      typeof serviceController.restart === 'function'
        ? await serviceController.restart(effectiveOpts)
        : (await serviceController.stop(), await serviceController.startBackground(effectiveOpts));
    return { restarted: true, service };
  }

  const runHarnessTaskImpl =
    typeof options.runHarnessTask === 'function' ? options.runHarnessTask : defaultRunHarnessTask;

  const invokeReadyAiFn =
    typeof options.invokeReadyAiFn === 'function'
      ? options.invokeReadyAiFn
      : async ({ prompt }) => {
          const list = await getHarnesses(false);
          const ready = list.find((item) => item && item.ready);
          if (!ready) {
            return { ok: false, text: '' };
          }
          const res = await runHarnessTaskImpl({
            harnessId: ready.id,
            mode: 'chat',
            prompt,
            cwd: projectRoot,
            dataDir,
            customStore,
            timeoutMs: 25_000,
          });
          return {
            ok: Boolean(res && res.ok && String(res.text || '').trim()),
            text: String(res?.text || '').trim(),
            harnessId: ready.id,
            label: ready.label || ready.name || ready.id,
          };
        };

  async function getHarnesses(forceRefresh = false) {
    if (!forceRefresh && Array.isArray(cachedHarnesses)) {
      return cachedHarnesses;
    }
    try {
      const raw = await harnessRoutes.discoverMergedHarnesses();
      cachedHarnesses = formatHarnessesForUi(raw);
    } catch (err) {
      logger.warn('扫描本机 AI 助手失败', { error: redactSensitive(err?.message || String(err)) });
      cachedHarnesses = [];
    }
    return cachedHarnesses;
  }

  const harnessRoutes =
    options.harnessRoutes ||
    createHarnessRoutesHandler({
      projectRoot,
      dataDir,
      customStore,
      discoverHarnesses: effectiveDiscoverHarnesses,
      invokeReadyAiFn,
      ownerAccess: options.ownerAccess || null,
      getPort: () => actualPort,
      validateRequest: (req, method) => {
        if (method === 'POST') return validatePostSecurity(req);
        return validateGetApiSecurity(req, { requireCsrf: true });
      },
      onHarnessesChanged: (list) => {
        cachedHarnesses = formatHarnessesForUi(list);
        cachedHarnessHelp = null;
      },
    });

  function syncGlobalTargetRepoSessions(previousRepoRaw, nextRepoRaw) {
    const prevRaw = String(previousRepoRaw || '').trim();
    const nextRaw = String(nextRepoRaw || '').trim();
    if (attachedBot && typeof attachedBot.syncGlobalTargetRepo === 'function') {
      try {
        attachedBot.syncGlobalTargetRepo(nextRaw);
        return;
      } catch (err) {
        logger.warn('同步机器人全局工作目录失败', { error: redactSensitive(err?.message || String(err)) });
      }
    }
    const stateFilePath = path.join(dataDir, 'state.json');
    try {
      BotStore.syncGlobalTargetRepoFile(stateFilePath, prevRaw, nextRaw);
    } catch (err) {
      logger.warn('更新离线会话默认代码目录失败', { error: redactSensitive(err?.message || String(err)) });
    }
  }

  async function getServiceStatusSafe() {
    try {
      if (typeof serviceController.getStatus === 'function') {
        return await serviceController.getStatus();
      }
    } catch (err) {
      logger.warn('获取后台服务状态失败', { error: redactSensitive(err?.message || String(err)) });
    }
    return { running: false, pid: null, message: '未运行' };
  }

  async function getTunnelStatusSafe() {
    try {
      if (typeof tunnelManager.getStatus === 'function') {
        return await tunnelManager.getStatus();
      }
    } catch (err) {
      logger.warn('获取连接地址状态失败', { error: redactSensitive(err?.message || String(err)) });
    }
    return { running: false, publicUrl: '', mcpUrl: '', message: '未开启' };
  }

  const DOUBAO_RECOMMENDED_CONNECTOR_NAME = '本机AI助手';

  /**
   * 给配置页与飞书自定义连接器共用的豆包连接信息。
   * directMcpUrl 把口令放在路径里，用户在飞书只粘一个服务器 URL 即可直连，无需再填 Headers。
   */
  function buildDoubaoConnection(tunnel, { ensureGenerated = false } = {}) {
    const tokenInfo = readMcpToken({
      configFilePath: resolvedConfigPath,
      ensureGenerated,
    });
    if (tokenInfo.token) {
      registerSensitiveSecrets([tokenInfo.token]);
    }
    const token = tokenInfo.token || '';
    const mcpUrl = String(tunnel?.mcpUrl || '').trim();
    const publicUrl = String(tunnel?.publicUrl || '').trim().replace(/\/+$/, '');
    const baseMcpUrl = mcpUrl || (publicUrl ? `${publicUrl}/mcp` : '');
    const directMcpUrl = token && baseMcpUrl ? `${baseMcpUrl.replace(/\/+$/, '')}/${encodeURIComponent(token)}` : '';
    return {
      recommendedConnectorName: DOUBAO_RECOMMENDED_CONNECTOR_NAME,
      authHeaderName: 'Authorization',
      authHeaderValue: token ? `Bearer ${token}` : '',
      directMcpUrl,
      mcpUrl: baseMcpUrl,
      token,
      mcpPort: tokenInfo.mcpPort,
      tunnelRunning: Boolean(tunnel?.running),
    };
  }

  function decorateTunnelWithDoubao(tunnel, doubao) {
    return {
      ...(tunnel && typeof tunnel === 'object' ? tunnel : {}),
      directMcpUrl: doubao.directMcpUrl,
      recommendedConnectorName: doubao.recommendedConnectorName,
      authHeaderName: doubao.authHeaderName,
      authHeaderValue: doubao.authHeaderValue,
    };
  }

  async function getOwnerViewSafe() {
    try {
      return buildOwnerView(await ownerAccess.readState(), nowFn());
    } catch (err) {
      logger.warn('读取负责人账号状态失败', { error: redactSensitive(err?.message || String(err)) });
      return buildOwnerView(null, nowFn());
    }
  }

  /**
   * 换了一个飞书机器人：旧机器人下的个人编号在新机器人里对不上，
   * 有新编号就直接认领，没有就清空，等首条私聊自动认领，避免负责人被锁在门外。
   */
  async function syncOwnerAfterAppChange({ previousAppId = '', nextAppId = '', openId = '', via = 'qr' } = {}) {
    try {
      const cleanOpenId = trimSingleLineField(String(openId || ''));
      if (cleanOpenId) {
        await ownerAccess.setOwner({ openId: cleanOpenId, via });
        return;
      }
      if (!previousAppId || previousAppId === nextAppId) return;
      const current = await ownerAccess.readState();
      if (current.ownerOpenId || current.pendingRebind) {
        await ownerAccess.setOwner({ openId: '', via: '' });
      }
    } catch (err) {
      logger.warn('同步负责人账号状态失败', { error: redactSensitive(err?.message || String(err)) });
    }
  }

  async function buildStatePayload(forceRefresh) {
    const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
    const [harnesses, service, tunnel, ownerView] = await Promise.all([
      getHarnesses(forceRefresh),
      getServiceStatusSafe(),
      getTunnelStatusSafe(),
      getOwnerViewSafe(),
    ]);
    let harnessHelp = cachedHarnessHelp;
    if (forceRefresh || !harnessHelp) {
      harnessHelp = { found: [], bindings: [], extraDirs: [], providers: [] };
      try {
        if (typeof harnessRoutes.buildHarnessHelp === 'function') {
          harnessHelp = await harnessRoutes.buildHarnessHelp({ harnesses });
          cachedHarnessHelp = harnessHelp;
        }
      } catch (err) {
        logger.warn('读取 AI 探测帮助状态失败', { error: redactSensitive(err?.message || String(err)) });
      }
    }
    const autostartEnabled = Boolean(service?.autostartEnabled ?? service?.autoStartOnBoot ?? false);
    const autostartSupported =
      service?.autostartSupported !== undefined ? Boolean(service.autostartSupported) : true;
    const doubaoConnection = buildDoubaoConnection(tunnel, { ensureGenerated: false });
    return {
      ok: true,
      settings,
      harnesses,
      harnessHelp,
      recommendedHarness: pickRecommendedHarness(harnesses, settings.defaultHarness),
      service: {
        ...service,
        autostartEnabled,
        autostartSupported,
      },
      autostartEnabled,
      autostartSupported,
      tunnel: decorateTunnelWithDoubao(tunnel, doubaoConnection),
      doubao: doubaoConnection,
      doubaoLocalSkill: getDoubaoLocalSkillStatus({ homeDir: localSkillHomeDir }),
      accessMode: ownerView.accessMode,
      owner: ownerView.owner,
      skillZipAvailable:
        fs.existsSync(skillZipPath) ||
        fs.existsSync(path.join(projectRoot, 'doubao-work-skill', 'feishu-local-harness', 'SKILL.md')),
    };
  }

  function resolveSkillZipBuffer() {
    if (!fs.existsSync(skillZipPath)) {
      const sourceDir = path.join(projectRoot, 'doubao-work-skill', 'feishu-local-harness');
      if (fs.existsSync(path.join(sourceDir, 'SKILL.md'))) {
        packDoubaoSkill({ sourceDir, outputPath: skillZipPath });
      }
    }
    if (!fs.existsSync(skillZipPath)) {
      return null;
    }
    return fs.readFileSync(skillZipPath);
  }

  async function handleRequest(req, res) {
    lastActivityAt = nowFn();
    const method = String(req.method || 'GET').toUpperCase();
    const hostHeader = req.headers.host;

    if (!isAllowedHostHeader(hostHeader, actualPort)) {
      sendJson(res, 403, { ok: false, error: '非法 Host 头，已拒绝访问' });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    } catch {
      sendJson(res, 400, { ok: false, error: '请求地址格式无效' });
      return;
    }

    const pathname = parsedUrl.pathname;

    if (method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, {
        ok: true,
        status: 'ok',
        service: 'feishu-onboarding-web',
        host: bindHost,
        port: actualPort,
      });
      return;
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/setup')) {
      const incomingToken = parsedUrl.searchParams.get('token') || '';
      const prefillAppId = sanitizeAppIdForPrefill(parsedUrl.searchParams.get('appId') || '');
      let session = getSessionFromRequest(req);
      let setCookieHeader = '';

      if (incomingToken) {
        if (!timingSafeEqualStr(incomingToken, bootToken)) {
          const unauthNonce = crypto.randomBytes(16).toString('base64');
          sendHtml(
            res,
            401,
            renderUnauthorizedHtml(
              '启动令牌无效或已过期，请双击「启动飞书助手.cmd」（Windows）、「启动飞书助手.command」（macOS）或「双击打开飞书助手配置.vbs」重新打开本页面。',
              unauthNonce,
            ),
            unauthNonce,
          );
          return;
        }
        if (!session) {
          session = createSession();
          setCookieHeader = `${SESSION_COOKIE_NAME}=${session.sid}; HttpOnly; SameSite=Strict; Path=/`;
        } else {
          session.createdAt = Date.now();
          setCookieHeader = `${SESSION_COOKIE_NAME}=${session.sid}; HttpOnly; SameSite=Strict; Path=/`;
        }
      } else if (!session) {
        const unauthNonce = crypto.randomBytes(16).toString('base64');
        sendHtml(
          res,
          401,
          renderUnauthorizedHtml(
            '为了保护你的密钥安全，请双击「启动飞书助手.cmd」（Windows）、「启动飞书助手.command」（macOS）或「双击打开飞书助手配置.vbs」从专属链接进入配置页。',
            unauthNonce,
          ),
          unauthNonce,
        );
        return;
      }

      const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
      const [initialHarnesses, serviceStatus, ownerView] = await Promise.all([
        getHarnesses(false),
        getServiceStatusSafe(),
        getOwnerViewSafe(),
      ]);
      const recommendedHarness = pickRecommendedHarness(initialHarnesses, settings.defaultHarness);
      const cspNonce = crypto.randomBytes(16).toString('base64');
      const serviceRunning = Boolean(serviceStatus?.running);
      const serviceStartedAt = serviceRunning && typeof serviceStatus?.startedAt === 'string'
        ? serviceStatus.startedAt
        : '';
      const autostartEnabled = Boolean(serviceStatus?.autostartEnabled ?? serviceStatus?.autoStartOnBoot ?? true);
      const autostartSupported =
        serviceStatus?.autostartSupported !== undefined ? Boolean(serviceStatus.autostartSupported) : true;
      const html = renderPageFn({
        csrfToken: session.csrfToken,
        prefillAppId: prefillAppId || defaultAppId || settings.appId,
        cspNonce,
        initialDomain: settings.domain,
        initialHarnesses,
        recommendedHarness,
        configured: Boolean(settings.configured),
        serviceRunning,
        serviceStartedAt,
        autostartEnabled,
        autostartSupported,
        targetRepo: settings.targetRepo || '',
        accessMode: ownerView.accessMode,
        ownerBound: ownerView.owner.bound,
        ownerPendingRebind: ownerView.owner.pendingRebind,
        doubaoLocalSkill: getDoubaoLocalSkillStatus({ homeDir: localSkillHomeDir }),
      });
      const extraHeaders = setCookieHeader ? { 'Set-Cookie': setCookieHeader } : {};
      sendHtml(res, 200, html, cspNonce, extraHeaders);
      return;
    }

    // 被拦页面上的「在默认浏览器重新打开」：不要令牌，但只认本机同源发起，且限速；只会在这台电脑上打开配置页。
    if (method === 'POST' && pathname === '/api/reopen-setup') {
      if (!isAllowedLocalOrigin(req.headers.origin, actualPort) || !isAllowedFetchSite(req)) {
        sendJson(res, 403, { ok: false, error: '来源校验未通过，仅允许本机配置页发起请求' });
        return;
      }
      if (nowFn() - lastReopenAt < 5000) {
        sendJson(res, 429, { ok: false, error: '刚打开过，稍等几秒再点。' });
        return;
      }
      lastReopenAt = nowFn();
      const opened = openBrowserFn(buildSetupUrl());
      sendJson(res, opened ? 200 : 500, opened ? { ok: true } : { ok: false, error: '没打开成功，请双击启动文件重新打开。' });
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (method === 'POST' || method === 'DELETE') {
        const check = validatePostSecurity(req);
        if (!check.ok) {
          sendJson(res, 403, { ok: false, error: check.reason });
          return;
        }
      } else if (method === 'GET') {
        const isBinaryDownload = pathname === '/api/doubao/skill.zip';
        const check = validateGetApiSecurity(req, { requireCsrf: !isBinaryDownload });
        if (!check.ok) {
          sendJson(res, check.statusCode, { ok: false, error: check.reason });
          return;
        }
      } else {
        sendJson(res, 405, { ok: false, error: '不支持的请求方式' });
        return;
      }

      try {
        if (method === 'GET' && (pathname === '/api/state' || pathname === '/api/status')) {
          const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
          sendJson(res, 200, await buildStatePayload(forceRefresh));
          return;
        }

        // 带令牌的本页链接：配置页「换个浏览器打开」复制用。只有已进入本页的本机会话能拿到。
        if (method === 'GET' && pathname === '/api/setup-link') {
          sendJson(res, 200, { ok: true, url: buildSetupUrl() });
          return;
        }

        if (method === 'GET' && pathname === '/api/feishu/readiness') {
          sendJson(res, 200, await getFeishuReadiness(parsedUrl.searchParams.get('refresh') === '1'));
          return;
        }

        if (method === 'POST' && pathname === '/api/launch-harness-login') {
          const body = await readJsonBody(req);
          const harnessId = String(body.harnessId || '').trim();
          if (!isLoginLaunchableHarness(harnessId)) {
            sendJson(res, 400, { ok: false, error: '这个 AI 暂不支持一键打开登录窗口' });
            return;
          }
          const harnesses =
            typeof harnessRoutes.discoverMergedHarnesses === 'function'
              ? await harnessRoutes.discoverMergedHarnesses().catch(() => [])
              : await getHarnesses(true);
          const target = (Array.isArray(harnesses) ? harnesses : []).find((item) => item?.id === harnessId);
          if (!target) {
            sendJson(res, 404, { ok: false, error: '没找到这个 AI，请先点「重新扫描电脑」' });
            return;
          }
          const binaryPath = String(target.resolvedBinPath || target.binaryPath || '').trim();
          const launchResult = await loginLauncher({
            harnessId,
            binaryPath,
            platform: loginPlatform,
            cwd: projectRoot,
          });
          if (!launchResult || launchResult.ok !== true) {
            const statusCode = Number(launchResult?.statusCode) || 500;
            sendJson(res, statusCode, {
              ok: false,
              error: String(launchResult?.error || '登录窗口没弹出来，请稍后再点一次'),
            });
            return;
          }
          logger.info('已打开 AI 官方登录窗口', { harnessId });
          sendJson(res, 200, {
            ok: true,
            harnessId,
            launched: true,
            buttonLabel: LOGIN_BUTTON_LABEL,
          });
          return;
        }

        if (canHandleHarnessRoute(pathname)) {
          const handled = await harnessRoutes.handle(req, res, { parsedUrl, method, pathname });
          if (handled) return;
        }

        if (method === 'POST' && pathname === '/api/owner/rebind') {
          const body = await readJsonBody(req);
          const action = String(body.action || '').trim();
          if (action !== 'start' && action !== 'cancel') {
            sendJson(res, 400, { ok: false, error: '不支持的换绑操作' });
            return;
          }
          const nextState = action === 'start' ? await ownerAccess.startRebind() : await ownerAccess.cancelRebind();
          const view = buildOwnerView(nextState, nowFn());
          if (action === 'start' && !view.owner.pendingRebind) {
            sendJson(res, 500, { ok: false, error: '配对码没生成成功，请再点一次' });
            return;
          }
          logger.info(action === 'start' ? '已生成负责人换绑配对码' : '已取消负责人换绑');
          sendJson(res, 200, {
            ok: true,
            pendingRebind: action === 'start' ? view.owner.pendingRebind : null,
            owner: view.owner,
            accessMode: view.accessMode,
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/qr/start') {
          const body = await readJsonBody(req);
          const domain = body.domain === 'lark' ? 'lark' : 'feishu';
          const autostart = body.autostart !== false && body.autoStartOnBoot !== false;
          const forceRefresh = Boolean(body.forceRefresh);
          const allowReplace = Boolean(body.allowReplace);
          const now = nowFn();

          if (!forceRefresh) {
            const cached = activeQrByDomain.get(domain);
            if (
              cached &&
              !invalidatedQrSessions.has(cached.sessionId) &&
              !completedQrSessions.has(cached.sessionId) &&
              cached.expiresAt - now > QR_REUSE_MIN_REMAINING_MS
            ) {
              const remainingSec = Math.max(1, Math.floor((cached.expiresAt - now) / 1000));
              sendJson(res, 200, {
                ok: true,
                sessionId: cached.sessionId,
                status: cached.status,
                authUrl: cached.authUrl,
                svg: cached.svg,
                expiresIn: remainingSec,
                intervalSec: cached.intervalSec,
                errorCode: cached.errorCode,
                fallbackHint: cached.fallbackHint,
                message: cached.message,
                reused: true,
              });
              return;
            }
            const inFlight = inFlightQrByDomain.get(domain);
            if (inFlight) {
              const sharedPayload = await inFlight;
              sendJson(res, 200, {
                ...sharedPayload,
                reused: true,
              });
              return;
            }
          }

          const startPromise = (async () => {
            const startedQr = await qrManager.start({ domain });
            const sessionId = String(startedQr?.sessionId || '').trim();
            const status = startedQr?.status || (sessionId ? 'pending' : 'unsupported');
            const authUrl = String(startedQr?.authUrl || startedQr?.url || '').trim();
            const expiresIn = Number(startedQr?.expiresIn) || 300;
            const intervalSec = Number(startedQr?.intervalSec) || 5;
            const errorCode = String(startedQr?.errorCode || '');
            const fallbackHint = String(startedQr?.fallbackHint || '');
            const message = startedQr?.message || '请使用手机飞书扫码，或直接点当前浏览器一键授权';
            let svg = '';
            if (typeof startedQr?.svg === 'string' && startedQr.svg.trim()) {
              svg = startedQr.svg;
            } else if (authUrl) {
              const qrPayloadUrl = String(startedQr?.qrUrl || authUrl).trim();
              try {
                svg = renderQrSvgFn(qrPayloadUrl);
              } catch (err) {
                logger.warn('生成二维码 SVG 失败，已降级为引导图', {
                  error: redactSensitive(err?.message || String(err)),
                });
                svg = defaultRenderQrSvg(authUrl);
              }
            }

            if (sessionId && status !== 'unsupported' && status !== 'error') {
              const currentSettings = readRedactedSettings({ configFilePath: resolvedConfigPath });
              const startedNow = nowFn();
              const expiresAt = startedNow + expiresIn * 1000;
              qrSessionMeta.set(sessionId, {
                domain,
                autostart,
                allowReplace,
                startedConfiguredAppId: currentSettings.configured ? currentSettings.appId : '',
                createdAt: startedNow,
                expiresAt,
              });
              activeQrByDomain.set(domain, {
                sessionId,
                status,
                authUrl,
                svg,
                expiresIn,
                intervalSec,
                errorCode,
                fallbackHint,
                message,
                createdAt: startedNow,
                expiresAt,
              });
            }

            return {
              ok: true,
              sessionId,
              status,
              authUrl,
              svg,
              expiresIn,
              intervalSec,
              errorCode,
              fallbackHint,
              message,
              reused: false,
            };
          })();

          inFlightQrByDomain.set(domain, startPromise);
          try {
            const payload = await startPromise;
            sendJson(res, 200, payload);
          } finally {
            if (inFlightQrByDomain.get(domain) === startPromise) {
              inFlightQrByDomain.delete(domain);
            }
          }
          return;
        }

        if (method === 'GET' && pathname === '/api/qr/poll') {
          const sessionId = String(parsedUrl.searchParams.get('sessionId') || '').trim();
          if (!sessionId) {
            sendJson(res, 400, { ok: false, error: '缺少扫码会话编号' });
            return;
          }

          if (completedQrSessions.has(sessionId)) {
            sendJson(res, 200, completedQrSessions.get(sessionId));
            return;
          }

          if (invalidatedQrSessions.has(sessionId)) {
            sendJson(res, 200, {
              ok: true,
              status: 'cancelled',
              errorCode: 'session_invalidated',
              message: '该扫码会话已作废（已有新配置生效），如需更换机器人请重新发起扫码。',
            });
            return;
          }

          const pollRes = await qrManager.poll(sessionId);
          const rawStatus = String(pollRes?.status || 'pending').toLowerCase();
          const isDone =
            rawStatus === 'confirmed' ||
            rawStatus === 'success' ||
            rawStatus === 'completed' ||
            Boolean(pollRes?.appId && pollRes?.appSecret);

          if (['expired', 'denied', 'access_denied', 'cancelled', 'error', 'unsupported'].includes(rawStatus)) {
            for (const [dom, entry] of activeQrByDomain.entries()) {
              if (entry?.sessionId === sessionId) {
                activeQrByDomain.delete(dom);
              }
            }
          }

          if (isDone) {
            if (completedQrSessions.has(sessionId)) {
              sendJson(res, 200, completedQrSessions.get(sessionId));
              return;
            }
            if (invalidatedQrSessions.has(sessionId)) {
              sendJson(res, 200, {
                ok: true,
                status: 'cancelled',
                errorCode: 'session_invalidated',
                message: '该扫码会话已作废（已有新配置生效），如需更换机器人请重新发起扫码。',
              });
              return;
            }
            const appId = trimSingleLineField(String(pollRes?.appId || ''));
            const appSecret = trimSingleLineField(String(pollRes?.appSecret || ''));
            if (!appId || !appSecret) {
              sendJson(res, 502, { ok: false, status: 'error', error: '扫码结果缺少应用密钥，请重新扫码或改用粘贴密钥连接' });
              return;
            }
            registerSensitiveSecrets([appSecret]);

            const meta = qrSessionMeta.get(sessionId) || {
              domain: 'feishu',
              autostart: true,
              allowReplace: false,
              startedConfiguredAppId: '',
            };
            const currentSettings = readRedactedSettings({ configFilePath: resolvedConfigPath });
            if (
              currentSettings.configured &&
              currentSettings.appId &&
              currentSettings.appId !== appId &&
              !meta.allowReplace &&
              currentSettings.appId !== (meta.startedConfiguredAppId || '')
            ) {
              invalidatedQrSessions.add(sessionId);
              for (const [dom, entry] of activeQrByDomain.entries()) {
                if (entry?.sessionId === sessionId) {
                  activeQrByDomain.delete(dom);
                }
              }
              sendJson(res, 200, {
                ok: true,
                status: 'cancelled',
                errorCode: 'already_configured',
                message: '本机已绑定其他飞书机器人，已拦截旧扫码会话以防串号覆盖。',
              });
              return;
            }

            const domain = pollRes?.domain === 'lark' || meta.domain === 'lark' ? 'lark' : 'feishu';
            const savedSettings = saveOnboardingSettings({
              configFilePath: resolvedConfigPath,
              updates: {
                appId,
                appSecret,
                domain,
              },
            });
            invalidatePendingQrSessions(sessionId);
            for (const [dom, entry] of activeQrByDomain.entries()) {
              if (entry?.sessionId === sessionId) {
                activeQrByDomain.delete(dom);
              }
            }
            // 扫码的人就是电脑负责人：接口带了个人编号就顺手认领，没带就等首条私聊自动认领
            await syncOwnerAfterAppChange({
              previousAppId: currentSettings.configured ? currentSettings.appId : '',
              nextAppId: appId,
              openId: pollRes?.openId || pollRes?.operatorOpenId || pollRes?.userOpenId || '',
              via: 'qr_register',
            });
            const service = await startOrRestartService({
              autostart: meta.autostart,
              autoStartOnBoot: meta.autostart,
            });
            const safeResult = {
              ok: true,
              status: 'confirmed',
              appId: savedSettings.appId,
              settings: savedSettings,
              service,
              message: '扫码授权成功！应用密钥已安全保存，飞书助手已在后台启动，现在去飞书发条消息试试吧。',
            };
            completedQrSessions.set(sessionId, safeResult);
            logger.info('扫码建应用成功并已启动后台服务', { appId: savedSettings.appId, domain });
            sendJson(res, 200, safeResult);
            return;
          }

          sendJson(res, 200, {
            ok: true,
            status: rawStatus,
            intervalSec: Number(pollRes?.intervalSec) || 5,
            errorCode: String(pollRes?.errorCode || ''),
            fallbackHint: String(pollRes?.fallbackHint || ''),
            message: redactSensitive(String(pollRes?.message || '等待扫码确认中…')),
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/credentials/save-and-start') {
          const body = await readJsonBody(req);
          const appId = trimSingleLineField(String(body.appId || ''));
          const rawSecret = typeof body.appSecret === 'string' ? trimSingleLineField(body.appSecret) : '';
          const domain = trimSingleLineField(String(body.domain || '')) === 'lark' ? 'lark' : 'feishu';
          const autostart = body.autostart !== false;

          if (!appId) {
            sendJson(res, 400, { ok: false, error: '请先填写飞书应用编号' });
            return;
          }

          const storedSecret = rawSecret ? '' : readStoredAppSecret({ configFilePath: resolvedConfigPath });
          const effectiveSecret = rawSecret || storedSecret;
          if (!effectiveSecret) {
            sendJson(res, 400, { ok: false, error: '请填写飞书应用密钥' });
            return;
          }

          registerSensitiveSecrets([effectiveSecret]);

          const verifyRes = await verifyCredentialsFn({
            appId,
            appSecret: effectiveSecret,
            domain,
          });

          if (!verifyRes || !verifyRes.ok) {
            const safeMsg = redactSensitive(
              String(verifyRes?.message || '飞书密钥验证失败，请核对应用编号和密钥是否复制完整'),
              [effectiveSecret],
            );
            logger.warn('飞书密钥验证未通过', { appId, code: verifyRes?.code || 'INVALID_CREDENTIALS' });
            sendJson(res, 400, {
              ok: false,
              code: String(verifyRes?.code || 'INVALID_CREDENTIALS'),
              error: safeMsg,
            });
            return;
          }

          const updates = {
            appId,
            appSecret: rawSecret,
            domain,
          };
          if (body.defaultHarness !== undefined) {
            const requestedHarness = trimSingleLineField(String(body.defaultHarness || ''));
            updates.defaultHarness = normalizeDefaultHarnessForSave(requestedHarness, await getHarnesses(true));
          }
          if (body.defaultDmMode !== undefined) {
            updates.defaultDmMode = trimSingleLineField(String(body.defaultDmMode || 'chat'));
          }
          if (body.targetRepo !== undefined) {
            updates.targetRepo = normalizeTargetRepoPath(body.targetRepo);
          }

          const previousSettings = readRedactedSettings({ configFilePath: resolvedConfigPath });
          const savedSettings = saveOnboardingSettings({
            configFilePath: resolvedConfigPath,
            updates,
          });
          // Manual save invalidates any lingering uncompleted QR sessions to prevent cross-account overwrite.
          invalidatePendingQrSessions();
          await syncOwnerAfterAppChange({
            previousAppId: previousSettings.configured ? previousSettings.appId : '',
            nextAppId: savedSettings.appId,
          });
          if (updates.targetRepo !== undefined && updates.targetRepo !== previousSettings.targetRepo) {
            syncGlobalTargetRepoSessions(previousSettings.targetRepo, updates.targetRepo);
          }
          const service = await startOrRestartService({
            autostart,
            autoStartOnBoot: autostart,
          });

          logger.info('飞书密钥校验通过并已启动后台服务', { appId: savedSettings.appId, domain, autostart });
          sendJson(res, 200, {
            ok: true,
            manualConnected: true,
            settings: savedSettings,
            service,
            message: '验证通过！飞书助手已在后台启动，现在去飞书发条消息试试吧。',
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/settings/preferences') {
          const body = await readJsonBody(req);
          const hasAccessMode = body.accessMode !== undefined;
          let accessView = null;
          if (hasAccessMode) {
            const requestedMode = String(body.accessMode || '').trim();
            if (!ACCESS_MODES.includes(requestedMode)) {
              sendJson(res, 400, { ok: false, error: '使用权限只能选：仅我自己、群里同事可用、同事私聊也可用' });
              return;
            }
            if (requestedMode === 'org_open') {
              const currentOwnerView = buildOwnerView(await ownerAccess.readState(), nowFn());
              if (!currentOwnerView.owner.bound) {
                sendJson(res, 400, {
                  ok: false,
                  error: '请先用你自己的飞书私聊机器人发第一句话完成绑定，再开放给同事私聊，避免被别人抢先绑定',
                });
                return;
              }
            }
            accessView = buildOwnerView(await ownerAccess.setAccessMode(requestedMode), nowFn());
            // 同步写一份到配置文件，方便机器人侧兜底读取；配置写入器暂不认识这个字段时静默跳过，
            // 以 owner-state.json 为准。机器人每次收消息都现读，所以无需重启。
            try {
              saveOnboardingSettings({
                configFilePath: resolvedConfigPath,
                updates: { feishuAccessMode: requestedMode },
              });
            } catch (err) {
              logger.debug?.('配置文件暂不支持保存使用权限，已仅写入负责人状态文件', {
                error: redactSensitive(err?.message || String(err)),
              });
            }
          }
          const beforeSettings = readRedactedSettings({ configFilePath: resolvedConfigPath });
          const updates = {};
          if (body.domain !== undefined) updates.domain = trimSingleLineField(String(body.domain || 'feishu'));
          if (body.defaultHarness !== undefined) {
            const requestedHarness = trimSingleLineField(String(body.defaultHarness || ''));
            updates.defaultHarness = normalizeDefaultHarnessForSave(requestedHarness, await getHarnesses(true));
          }
          if (body.defaultDmMode !== undefined) {
            updates.defaultDmMode = trimSingleLineField(String(body.defaultDmMode || 'chat'));
          }
          if (body.targetRepo !== undefined) {
            updates.targetRepo = normalizeTargetRepoPath(body.targetRepo);
          }
          const hasAutostart = body.autostart !== undefined || body.autoStartOnBoot !== undefined;
          const requestedAutostart = hasAutostart
            ? body.autostart !== false && body.autoStartOnBoot !== false
            : undefined;
          const hasUpdateFields = Object.keys(updates).length > 0;
          const savedSettings = hasUpdateFields
            ? saveOnboardingSettings({
                configFilePath: resolvedConfigPath,
                updates,
              })
            : beforeSettings;

          const runtimePrefsChanged =
            (updates.domain !== undefined && updates.domain !== beforeSettings.domain) ||
            (updates.defaultHarness !== undefined && updates.defaultHarness !== beforeSettings.defaultHarness) ||
            (updates.defaultDmMode !== undefined && updates.defaultDmMode !== beforeSettings.defaultDmMode) ||
            (updates.targetRepo !== undefined && updates.targetRepo !== beforeSettings.targetRepo);

          if (updates.targetRepo !== undefined && updates.targetRepo !== beforeSettings.targetRepo) {
            syncGlobalTargetRepoSessions(beforeSettings.targetRepo, updates.targetRepo);
          }

          let autostartSynced = false;
          if (hasAutostart && typeof serviceController.syncAutostart === 'function') {
            const syncRes = await serviceController.syncAutostart({
              autostart: requestedAutostart,
              autoStartOnBoot: requestedAutostart,
            });
            autostartSynced = Boolean(syncRes?.ok ?? true);
          }

          const currentService = await getServiceStatusSafe();
          const accessFields = accessView ? { accessMode: accessView.accessMode, owner: accessView.owner } : {};
          if ((hasAutostart || hasAccessMode) && !runtimePrefsChanged) {
            sendJson(res, 200, {
              ok: true,
              settings: savedSettings,
              service: currentService,
              restarted: false,
              deferredRestart: false,
              autostartSynced,
              ...accessFields,
              message: hasAccessMode ? '已保存，飞书里马上按新权限回复' : '开机自启设置已保存，未中断运行中的对话',
            });
            return;
          }

          if (currentService?.running && isServiceBusy(currentService)) {
            sendJson(res, 200, {
              ok: true,
              settings: savedSettings,
              service: currentService,
              restarted: false,
              deferredRestart: true,
              autostartSynced,
              ...accessFields,
              message: '设置已温和保存，当前有活跃任务执行中未中断，新对话或空闲重启后将自动生效',
            });
            return;
          }
          const { restarted, service } = await restartServiceIfRunning(
            hasAutostart ? { autostart: requestedAutostart, autoStartOnBoot: requestedAutostart } : {},
          );
          sendJson(res, 200, {
            ok: true,
            settings: savedSettings,
            service,
            restarted,
            deferredRestart: false,
            autostartSynced,
            ...accessFields,
            message: restarted ? '设置已保存，并已自动重启后台服务立即生效' : '设置已保存',
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/service/stop') {
          const service = await serviceController.stop();
          const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
          sendJson(res, 200, { ok: true, service, settings });
          return;
        }

        if (method === 'POST' && pathname === '/api/service/uninstall') {
          try {
            uninstallDoubaoLocalSkill({ homeDir: localSkillHomeDir, ownerConfigFilePath: resolvedConfigPath });
          } catch (skillErr) {
            logger.warn('全部卸载时移除豆包本机技能失败', { error: redactSensitive(skillErr?.message || String(skillErr)) });
          }
          const result =
            typeof serviceController.uninstallAll === 'function'
              ? await serviceController.uninstallAll({
                  tunnelManager,
                  excludePid: process.pid,
                  killSetupWeb: false,
                })
              : { ...(await serviceController.stop()), ok: true, autostartEnabled: false };
          const service = await getServiceStatusSafe();
          const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
          sendJson(res, 200, {
            ok: true,
            result,
            service: {
              ...service,
              running: false,
              autostartEnabled: false,
              autoStartOnBoot: false,
            },
            settings,
            message: result?.message || '已停止全部后台服务并清理开机自启，现在可以安全移动或删除文件夹',
          });
          if (shouldCloseSetupWebAfterUninstall()) {
            const timer = setTimeout(() => {
              void handle.close().catch((err) => {
                logger.warn('卸载后关闭配置页失败', { error: redactSensitive(err?.message || String(err)) });
              });
            }, 400);
            if (typeof timer.unref === 'function') timer.unref();
          }
          return;
        }

        if (method === 'POST' && pathname === '/api/service/restart') {
          const body = await readJsonBody(req);
          const restartAutostart = body.autoStartOnBoot ?? body.autostart;
          const restartOpts = {
            autostart: restartAutostart,
            autoStartOnBoot: restartAutostart,
            takeoverForeign: body.takeoverForeign !== false,
          };
          const service =
            typeof serviceController.restart === 'function'
              ? await serviceController.restart(restartOpts)
              : (await serviceController.stop(),
                await serviceController.startBackground(restartOpts));
          const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
          sendJson(res, 200, { ok: true, service, settings });
          return;
        }

        const isLocalSkillPath =
          pathname === '/api/doubao/local-skill' || pathname === '/api/install-doubao-local-skill';

        if (isLocalSkillPath && method === 'POST') {
          const tokenInfo = readMcpToken({ configFilePath: resolvedConfigPath, ensureGenerated: true });
          if (tokenInfo.token) {
            registerSensitiveSecrets([tokenInfo.token]);
          }
          let skill;
          try {
            skill = installDoubaoLocalSkill({
              homeDir: localSkillHomeDir,
              configFilePath: resolvedConfigPath,
              mcpPort: tokenInfo.mcpPort,
            });
          } catch (installErr) {
            if (installErr?.code === 'LOCAL_SKILL_CONFLICT') {
              sendJson(res, 409, { ok: false, error: 'local_skill_conflict', message: installErr.message });
              return;
            }
            throw installErr;
          }
          let restarted = false;
          let startedService = false;
          if (tokenInfo.generated) {
            const resRestart = await restartServiceIfRunning({});
            restarted = resRestart.restarted;
          }
          // 技能要靠本机后台服务转交；没在运行就顺手拉起。没配飞书机器人时，后台会自动只开豆包通道。
          const currentService = await getServiceStatusSafe();
          const feishuReady = Boolean(readRedactedSettings({ configFilePath: resolvedConfigPath })?.configured);
          if (!currentService?.running && typeof serviceController.startBackground === 'function') {
            try {
              // 只开豆包通道时也开机自启（与扫码建机器人的默认一致），重启电脑后点名照样能用；移除技能时会一并清掉。
              await serviceController.startBackground(
                feishuReady ? { takeoverForeign: false } : { takeoverForeign: false, autostart: true, autoStartOnBoot: true },
              );
              startedService = true;
            } catch (startErr) {
              logger.warn('装进豆包工作后拉起本机后台服务失败', {
                error: redactSensitive(startErr?.message || String(startErr)),
              });
            }
          }
          sendJson(res, 200, {
            ok: true,
            ...skill,
            doubaoLocalSkill: skill,
            restarted,
            startedService,
            message: '本机技能已装好，豆包工作在本地电脑模式下会自动加载。在豆包里点名 Codex、Claude 或 Antigravity 就能用。',
          });
          return;
        }

        if (isLocalSkillPath && method === 'DELETE') {
          const skill = uninstallDoubaoLocalSkill({ homeDir: localSkillHomeDir });
          // 只为豆包开的后台服务（没配飞书机器人）随技能一起停掉并清掉计划任务；配了飞书机器人的照常保留。
          let serviceCleaned = false;
          const feishuConfigured = Boolean(readRedactedSettings({ configFilePath: resolvedConfigPath })?.configured);
          if (!feishuConfigured && typeof serviceController.uninstallBotService === 'function') {
            try {
              await serviceController.uninstallBotService();
              serviceCleaned = true;
            } catch (cleanErr) {
              logger.warn('移除豆包技能后清理只开豆包通道的后台服务失败', {
                error: redactSensitive(cleanErr?.message || String(cleanErr)),
              });
            }
          }
          sendJson(res, 200, {
            ok: true,
            ...skill,
            doubaoLocalSkill: {
              installed: false,
              skillDirs: [],
              mode: skill.mode,
            },
            serviceCleaned,
            message: serviceCleaned
              ? '本机技能已移除，只为豆包开的后台服务和计划任务也已一并清理。'
              : '本机技能已移除。',
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/doubao/skill.zip') {
          const zipBuffer = resolveSkillZipBuffer();
          if (!zipBuffer) {
            sendJson(res, 404, { ok: false, error: '未找到豆包工作技能安装包，请先执行打包' });
            return;
          }
          res.writeHead(
            200,
            buildSecurityHeaders({
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="feishu-local-harness-skill.zip"',
              'Content-Length': zipBuffer.length,
            }),
          );
          res.end(zipBuffer);
          return;
        }

        if (method === 'POST' && pathname === '/api/doubao/tunnel-start') {
          const settings = readRedactedSettings({ configFilePath: resolvedConfigPath });
          const tokenInfo = readMcpToken({ configFilePath: resolvedConfigPath, ensureGenerated: true });
          if (tokenInfo.token) {
            registerSensitiveSecrets([tokenInfo.token]);
          }
          if (tokenInfo.generated) {
            await restartServiceIfRunning({});
          }
          const currentService = await getServiceStatusSafe();
          const mcpHealthOk = await probeMcpHealth(settings.mcpPort);
          if (!mcpHealthOk) {
            logger.warn('开启远程通道前本机 MCP 健康检查未通过', {
              mcpPort: settings.mcpPort,
              serviceRunning: Boolean(currentService?.running),
            });
            sendJson(res, 400, {
              ok: false,
              code: 'assistant_not_running',
              error: '请先点『恢复运行』让飞书助手在线，再开启远程通道',
            });
            return;
          }
          const tunnel = await tunnelManager.start({ port: settings.mcpPort });
          const doubao = buildDoubaoConnection(tunnel, { ensureGenerated: true });
          sendJson(res, 200, { ok: true, tunnel: decorateTunnelWithDoubao(tunnel, doubao), doubao });
          return;
        }

        if (method === 'POST' && pathname === '/api/doubao/tunnel-stop') {
          const tunnel = await tunnelManager.stop();
          const doubao = buildDoubaoConnection(tunnel, { ensureGenerated: false });
          sendJson(res, 200, { ok: true, tunnel: decorateTunnelWithDoubao(tunnel, doubao), doubao });
          return;
        }

        if (method === 'POST' && pathname === '/api/doubao/mcp-token') {
          const tokenInfo = readMcpToken({ configFilePath: resolvedConfigPath, ensureGenerated: true });
          if (tokenInfo.token) {
            registerSensitiveSecrets([tokenInfo.token]);
          }
          let restarted = false;
          let service = null;
          if (tokenInfo.generated) {
            const resRestart = await restartServiceIfRunning({});
            restarted = resRestart.restarted;
            service = resRestart.service;
          }
          const tunnelStatus = await getTunnelStatusSafe();
          const doubao = buildDoubaoConnection(tunnelStatus, { ensureGenerated: false });
          sendJson(res, 200, {
            ok: true,
            token: tokenInfo.token,
            generated: tokenInfo.generated,
            restarted,
            service,
            mcpPort: tokenInfo.mcpPort,
            ...doubao,
            doubao,
          });
          return;
        }

        sendJson(res, 404, { ok: false, error: '接口不存在' });
      } catch (err) {
        const statusCode = Number(err?.statusCode) || 400;
        const safeErr = redactSensitive(String(err?.message || '处理请求时发生异常'));
        logger.error('配置中心接口异常', { pathname, error: safeErr });
        sendJson(res, statusCode, { ok: false, error: safeErr });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: '页面不存在' });
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      logger.error('未捕获的 HTTP 处理异常', { error: redactSensitive(err?.message || String(err)) });
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: '服务内部异常' });
      } else {
        res.end();
      }
    });
  });

  function buildSetupUrl(extraQuery = {}) {
    const url = new URL(`http://${bindHost}:${actualPort}/setup`);
    url.searchParams.set('token', bootToken);
    if (defaultAppId && !(extraQuery && extraQuery.appId)) {
      url.searchParams.set('appId', defaultAppId);
    }
    if (extraQuery && typeof extraQuery === 'object') {
      for (const [key, val] of Object.entries(extraQuery)) {
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          url.searchParams.set(key, String(val).trim());
        }
      }
    }
    return url.toString();
  }

  const handle = {
    server,
    canIdleSleep,
    getActiveQrSessionCount,
    getBootToken() {
      return bootToken;
    },
    getSetupUrl(extraQuery = {}) {
      return buildSetupUrl(extraQuery);
    },
    getAddress() {
      return {
        host: bindHost,
        port: actualPort,
        url: `http://${bindHost}:${actualPort}`,
        setupUrl: buildSetupUrl(),
      };
    },
    async start() {
      if (started) {
        return {
          host: bindHost,
          port: actualPort,
          url: `http://${bindHost}:${actualPort}`,
          setupUrl: buildSetupUrl(),
          bootToken,
        };
      }
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            actualPort = addr.port;
          }
          started = true;
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(requestedPort, bindHost);
      });

      if (runtimeStateFile) {
        writeOnboardingRuntimeState(runtimeStateFile, {
          pid: process.pid,
          port: actualPort,
          setupUrl: buildSetupUrl(),
          startedAt: new Date().toISOString(),
        });
      }

      if (idleSleepMs > 0) {
        const checkInterval = Math.min(Math.max(50, Math.floor(idleSleepMs / 3)), 60_000);
        idleSleepTimer = setInterval(() => {
          if (!started) return;
          if (nowFn() - lastActivityAt < idleSleepMs) return;
          void canIdleSleep().then((gate) => {
            if (gate.allowed && started) {
              logger.info('配置中心长时间空闲且无活跃豆包隧道/扫码会话，执行休眠释放');
              void handle.close();
            }
          });
        }, checkInterval);
        if (typeof idleSleepTimer.unref === 'function') {
          idleSleepTimer.unref();
        }
      }

      logger.info('飞书助手本地配置中心已启动', { host: bindHost, port: actualPort });
      return {
        host: bindHost,
        port: actualPort,
        url: `http://${bindHost}:${actualPort}`,
        setupUrl: buildSetupUrl(),
        bootToken,
      };
    },
    async close() {
      if (!started) return;
      started = false;
      if (idleSleepTimer) {
        clearInterval(idleSleepTimer);
        idleSleepTimer = null;
      }
      if (runtimeStateFile) {
        removeOnboardingRuntimeState(runtimeStateFile, process.pid);
      }
      sessions.clear();
      qrSessionMeta.clear();
      activeQrByDomain.clear();
      inFlightQrByDomain.clear();
      invalidatedQrSessions.clear();
      completedQrSessions.clear();
      try {
        const st = await getTunnelStatusSafe();
        if (st && st.running) {
          await tunnelManager.stop();
        }
      } catch {
        // best-effort tunnel cleanup
      }
      await new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };

  return handle;
}
