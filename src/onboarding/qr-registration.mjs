import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { redactSensitive } from '../logger.mjs';

const PERMISSIONS_MANIFEST_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../ops/feishu-permissions.json',
);

// 飞书「一键创建智能体应用」默认模板已带的应用权限（官方文档《一键创建飞书智能体应用》附录原文）。
// 默认模板同时已用长连接订阅 im.message.receive_v1 与卡片回调 card.action.trigger，这里不重复申请。
// 二维码容量有限（本地编码器上限 367 字节），所以 addons 只带模板里没有的那几项。
export const ONECLICK_TEMPLATE_TENANT_SCOPES = Object.freeze([
  'contact:contact.base:readonly', 'im:chat:create', 'im:chat:read', 'im:chat:update',
  'im:message.group_at_msg:readonly', 'im:message.p2p_msg:readonly', 'im:message.pins:read',
  'im:message.pins:write_only', 'im:message.reactions:read', 'im:message.reactions:write_only',
  'im:message:readonly', 'im:message:send_as_bot', 'im:message:send_multi_users', 'im:message:send_sys_msg',
  'im:message:update', 'im:resource', 'im:message.group_at_msg.include_bot:readonly',
  'application:bot.basic_info:read', 'application:application:self_manage', 'cardkit:card:write',
  'cardkit:card:read', 'application:bot.menu:write', 'im:chat.members:bot_access',
  'drive:drive.metadata:readonly', 'docs:document.comment:create', 'docs:document.comment:delete',
  'docs:document.comment:read', 'docs:document.comment:update', 'docs:document.comment:write_only',
  'docx:document:readonly', 'docx:document:write_only', 'wiki:node:read', 'docx:document.block:convert',
  'application:app_slash_command:read', 'application:app_slash_command:write',
]);
const REQUIRED_EVENTS = Object.freeze([]);
const QR_SAFE_URL_BYTES = 360;
const REQUIRED_CALLBACKS = Object.freeze([]);

/** 本项目需要、但默认模板没带的应用权限。 */
export function listAddonTenantScopes(required = loadRequiredTenantScopes()) {
  const template = new Set(ONECLICK_TEMPLATE_TENANT_SCOPES);
  return required.filter((s) => !template.has(s));
}

/** 读出本项目需要的应用权限清单（与 ops/feishu-permissions.json 同一份来源）。 */
export function loadRequiredTenantScopes(manifestPath = PERMISSIONS_MANIFEST_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const list = Array.isArray(parsed?.scopes?.tenant) ? parsed.scopes.tenant : [];
    return Array.from(new Set(list.map((s) => String(s || '').trim()).filter(Boolean)));
  } catch {
    return [];
  }
}

/**
 * 一键创建链接上的 addons 参数：在飞书默认「智能体应用」模板上增量申请本项目要用的权限、事件与回调，
 * 用户在确认页点确认后一并生效。编码方式与官方 SDK（@larksuiteoapi/node-sdk registerApp）一致：
 * JSON → gzip → base64 → URL 安全字符 → 去掉补位等号。
 */
export function encodeRegistrationAddons({
  tenantScopes = listAddonTenantScopes(),
  events = REQUIRED_EVENTS,
  callbacks = REQUIRED_CALLBACKS,
} = {}) {
  const addons = {};
  if (tenantScopes.length > 0) addons.scopes = { tenant: tenantScopes.slice() };
  if (events.length > 0) addons.events = { items: { tenant: events.slice() } };
  if (callbacks.length > 0) addons.callbacks = { items: callbacks.slice() };
  if (Object.keys(addons).length === 0) return '';
  return zlib
    .gzipSync(Buffer.from(JSON.stringify(addons), 'utf8'))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** 给飞书返回的授权链接（二维码和「直接用当前浏览器授权」用的同一个）拼上 addons。 */
export function appendRegistrationAddons(
  verificationUrl,
  encodedAddons = encodeRegistrationAddons(),
  { maxBytes = QR_SAFE_URL_BYTES } = {},
) {
  const raw = String(verificationUrl || '').trim();
  if (!raw || !encodedAddons) return raw;
  try {
    const url = new URL(raw);
    // 与官方 SDK registerApp 拼链接的方式保持一致（from / source / tp + addons），落地页按 SDK 来源识别 addons。
    if (!url.searchParams.has('from')) url.searchParams.set('from', 'sdk');
    if (!url.searchParams.has('source')) url.searchParams.set('source', 'node-sdk/feishu-harness-bot');
    if (!url.searchParams.has('tp')) url.searchParams.set('tp', 'sdk');
    url.searchParams.set('addons', encodedAddons);
    const next = url.toString();
    // 超过本地二维码容量就不带 addons，保证二维码一定出得来（缺的权限由页面引导负责人补开）。
    return Buffer.byteLength(next, 'utf8') <= maxBytes ? next : raw;
  } catch {
    return raw;
  }
}

export const RegistrationFlowState = Object.freeze({
  IDLE: 'idle',
  AWAITING_SCAN: 'awaiting_scan',
  AUTHORIZED: 'authorized',
  EXPIRED: 'expired',
  UNSUPPORTED: 'unsupported',
  ERROR: 'error',
});

const REGISTRATION_PATH = '/oauth/v1/app/registration';
const TENANT_TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal';

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const MAX_POLL_INTERVAL_SEC = 60;
const DEFAULT_EXPIRE_SEC = 600;
const MAX_STORED_SESSIONS = 50;

const DOMAIN_ENDPOINTS = Object.freeze({
  feishu: Object.freeze({
    domain: 'feishu',
    accountsBaseUrl: 'https://accounts.feishu.cn',
    openApiBaseUrl: 'https://open.feishu.cn',
    label: '飞书（国内版）',
  }),
  lark: Object.freeze({
    domain: 'lark',
    accountsBaseUrl: 'https://accounts.larksuite.com',
    openApiBaseUrl: 'https://open.larksuite.com',
    label: 'Lark（海外版）',
  }),
});

const UNSUPPORTED_ERROR_CODES = new Set([
  'unsupported_grant_type',
  'unsupported_auth_method',
  'unauthorized_client',
  'tenant_not_supported',
  'policy_not_allowed',
  'policy_restricted',
  'app_creation_disabled',
  'feature_not_enabled',
  'not_supported',
]);

const VERIFY_ERROR_MESSAGES = Object.freeze({
  10003: '应用编号格式看起来不对，请确认是从飞书开放平台应用基础信息页完整复制的。',
  10012: '应用状态异常或未启用，请先在飞书开放平台确认这个应用已经启用机器人能力。',
  10014: '应用编号或应用密钥不匹配，请检查有没有多复制空格、漏掉末尾字符，或者两个框贴反了。',
  20001: '应用编号或应用密钥填错了，请回到飞书开放平台重新核对并粘贴。',
  99991400: '验证请求太频繁了，等几秒再试一次就行。',
  99991401: '应用缺少基础鉴权权限，请确认在飞书开放平台里已启用机器人能力。',
  99991429: '飞书接口暂时限流，请等几秒钟后再试。',
  99991663: '找不到这个应用。请确认应用编号没填错，并且「飞书（国内版）/ Lark（海外版）」没有选反。',
  99991664: '应用密钥不正确，请回到飞书开放平台重新复制应用密钥（注意不要带空格）。',
  99991668: '应用信息校验未通过，请确认应用所属区域（国内飞书或海外 Lark）与当前选择一致。',
  99991672: '应用尚未获得访问权限，请在飞书开放平台检查应用是否已启用或发布。',
});

const MANUAL_FALLBACK_HINT =
  '你可以直接改用「粘贴密钥」方式：打开飞书开放平台，复制应用的应用编号和应用密钥贴进来，同样几秒就能完成绑定。';

const TERMINAL_STATES = new Set([
  RegistrationFlowState.AUTHORIZED,
  RegistrationFlowState.EXPIRED,
  RegistrationFlowState.UNSUPPORTED,
  RegistrationFlowState.ERROR,
]);

export function resolveFeishuEndpoints(domain = 'feishu') {
  const normalized = String(domain || 'feishu').trim().toLowerCase();
  if (normalized === 'lark' || normalized === 'larksuite') {
    return DOMAIN_ENDPOINTS.lark;
  }
  return DOMAIN_ENDPOINTS.feishu;
}

function parsePositiveSeconds(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.floor(num);
}

function maskAppId(appId) {
  const text = String(appId || '').trim();
  if (!text) return '';
  if (text.length <= 8) return `${text.slice(0, 2)}***`;
  return `${text.slice(0, 6)}***${text.slice(-3)}`;
}

function sanitizeText(input, secrets = []) {
  return redactSensitive(String(input || ''), secrets);
}

function safeLog(logger, level, message, meta = {}, secrets = []) {
  if (!logger || typeof logger[level] !== 'function') return;
  try {
    logger[level](sanitizeText(message, secrets), redactSensitive(meta, secrets));
  } catch {
    // Logging errors must never break onboarding flow.
  }
}

function isUnsupportedErrorCode(errorCode, description = '') {
  const code = String(errorCode || '').trim().toLowerCase();
  if (!code) return false;
  if (UNSUPPORTED_ERROR_CODES.has(code)) return true;
  if (code.includes('unsupported') || code.includes('not_supported') || code.includes('policy')) {
    return true;
  }
  const desc = String(description || '').toLowerCase();
  return (
    desc.includes('not support') ||
    desc.includes('unsupported') ||
    desc.includes('管理员') ||
    desc.includes('企业策略') ||
    desc.includes('未开启')
  );
}

function isTimeoutError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || err.cause?.code || '');
  return name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR' || code === 'ETIMEDOUT';
}

function isNetworkFailure(err) {
  if (!err) return false;
  if (isTimeoutError(err)) return true;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (
    ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(
      code,
    )
  ) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econn') ||
    msg.includes('enotfound') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('socket')
  );
}

async function fetchJsonWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    const rawText = await response.text();
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }
    return {
      status: response.status,
      ok: response.ok,
      data,
      rawText,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function postRegistrationForm({ fetchImpl, domain, params, timeoutMs }) {
  const endpoints = resolveFeishuEndpoints(domain);
  const url = `${endpoints.accountsBaseUrl}${REGISTRATION_PATH}`;
  const body = new URLSearchParams(params).toString();
  return fetchJsonWithTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    },
    timeoutMs,
  );
}

function buildPublicSessionView(session, nowMs) {
  if (!session) return null;
  const remainingSec =
    session.expiresAt > 0 ? Math.max(0, Math.ceil((session.expiresAt - nowMs) / 1000)) : 0;

  return {
    sessionId: session.sessionId,
    state: session.state,
    domain: session.domain,
    verificationUrl: session.verificationUrl,
    qrUrl: session.qrUrl || session.verificationUrl,
    userCode: session.userCode,
    intervalSec: session.intervalSec,
    expiresAt: session.expiresAt,
    remainingSec,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    hasCredentials: Boolean(session.credentials && !session.credentialsConsumed),
    credentialsConsumed: Boolean(session.credentialsConsumed),
    openId: session.openId,
    appIdMasked: session.appIdMasked,
    errorCode: session.errorCode,
    message: session.message,
    fallbackHint: session.fallbackHint,
  };
}

export function createQrRegistrationManager(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger = options.logger || null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const requestTimeoutMs = Math.max(1000, Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);

  const sessions = new Map();

  function pruneOldSessions() {
    if (sessions.size <= MAX_STORED_SESSIONS) return;
    const keys = Array.from(sessions.keys());
    const removeCount = sessions.size - MAX_STORED_SESSIONS;
    for (let i = 0; i < removeCount; i += 1) {
      sessions.delete(keys[i]);
    }
  }

  function createSessionRecord(domain) {
    const timestamp = now();
    const record = {
      sessionId: crypto.randomUUID(),
      state: RegistrationFlowState.IDLE,
      domain,
      domainSwitched: false,
      deviceCode: '',
      verificationUrl: '',
      userCode: '',
      intervalSec: DEFAULT_POLL_INTERVAL_SEC,
      expiresAt: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      credentials: null,
      credentialsConsumed: false,
      openId: '',
      appIdMasked: '',
      errorCode: '',
      message: '',
      fallbackHint: '',
    };
    sessions.set(record.sessionId, record);
    pruneOldSessions();
    return record;
  }

  function transitionSession(session, patch) {
    Object.assign(session, patch, { updatedAt: now() });
    return buildPublicSessionView(session, session.updatedAt);
  }

  async function startSession({ domain = 'feishu' } = {}) {
    const endpoints = resolveFeishuEndpoints(domain);
    const session = createSessionRecord(endpoints.domain);

    if (typeof fetchImpl !== 'function') {
      return transitionSession(session, {
        state: RegistrationFlowState.UNSUPPORTED,
        errorCode: 'fetch_unavailable',
        message: '当前运行环境不支持发起扫码授权请求，建议改用直接粘贴密钥连接。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    let initResp;
    try {
      initResp = await postRegistrationForm({
        fetchImpl,
        domain: session.domain,
        params: { action: 'init' },
        timeoutMs: requestTimeoutMs,
      });
    } catch (err) {
      safeLog(logger, 'warn', 'QR registration init failed', {
        domain: session.domain,
        reason: err?.message || String(err),
      });
      return transitionSession(session, {
        state: RegistrationFlowState.UNSUPPORTED,
        errorCode: isTimeoutError(err) ? 'network_timeout' : 'network_unreachable',
        message: isTimeoutError(err)
          ? '连接飞书扫码注册服务超时，当前网络环境可能无法直连扫码授权。'
          : '暂时连不上飞书扫码注册服务，可能是网络受限或代理挡住了请求。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    if (initResp.status === 404 || initResp.status === 405 || initResp.status === 501) {
      return transitionSession(session, {
        state: RegistrationFlowState.UNSUPPORTED,
        errorCode: `http_${initResp.status}`,
        message: '当前飞书环境暂未开放扫码自动建应用功能。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    const initData = initResp.data && typeof initResp.data === 'object' ? initResp.data : null;
    if (!initData) {
      return transitionSession(session, {
        state: RegistrationFlowState.UNSUPPORTED,
        errorCode: 'invalid_init_response',
        message: '飞书扫码注册接口返回了无法识别的数据，当前环境可能暂不支持扫码自动创建。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    if (initData.error) {
      const unsupported = isUnsupportedErrorCode(initData.error, initData.error_description);
      return transitionSession(session, {
        state: unsupported ? RegistrationFlowState.UNSUPPORTED : RegistrationFlowState.ERROR,
        errorCode: String(initData.error),
        message: unsupported
          ? '你所在的飞书组织或当前环境暂不支持扫码自动创建机器人。'
          : '启动飞书扫码注册失败，请稍后重试或改用粘贴密钥连接。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    const methods = Array.isArray(initData.supported_auth_methods)
      ? initData.supported_auth_methods.map((item) => String(item))
      : [];
    if (!methods.includes('client_secret')) {
      safeLog(logger, 'info', 'QR registration client_secret unsupported', {
        domain: session.domain,
        methods,
      });
      return transitionSession(session, {
        state: RegistrationFlowState.UNSUPPORTED,
        errorCode: 'client_secret_unsupported',
        message: '当前飞书环境暂不支持扫码自动创建机器人，请改用粘贴应用编号和密钥连接。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    let beginResp;
    try {
      beginResp = await postRegistrationForm({
        fetchImpl,
        domain: session.domain,
        params: {
          action: 'begin',
          archetype: 'PersonalAgent',
          auth_method: 'client_secret',
          request_user_info: 'open_id',
        },
        timeoutMs: requestTimeoutMs,
      });
    } catch (err) {
      safeLog(logger, 'warn', 'QR registration begin failed', {
        domain: session.domain,
        reason: err?.message || String(err),
      });
      return transitionSession(session, {
        state: RegistrationFlowState.UNSUPPORTED,
        errorCode: isTimeoutError(err) ? 'network_timeout' : 'network_unreachable',
        message: '获取飞书授权二维码失败，可能是当前网络暂时连不上飞书账号服务。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    const beginData = beginResp.data && typeof beginResp.data === 'object' ? beginResp.data : null;
    if (!beginData) {
      return transitionSession(session, {
        state: RegistrationFlowState.ERROR,
        errorCode: `http_${beginResp.status}`,
        message: '生成飞书授权二维码时接口返回异常，请稍后重试。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    if (beginData.error) {
      const unsupported = isUnsupportedErrorCode(beginData.error, beginData.error_description);
      return transitionSession(session, {
        state: unsupported ? RegistrationFlowState.UNSUPPORTED : RegistrationFlowState.ERROR,
        errorCode: String(beginData.error),
        message: unsupported
          ? '你所在的飞书组织暂不允许扫码自动创建机器人，请改用粘贴应用编号和密钥连接。'
          : '无法开启飞书扫码授权，请稍后重试或改用粘贴密钥连接。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    const deviceCode = String(beginData.device_code || '').trim();
    const rawVerificationUrl = String(beginData.verification_uri_complete || beginData.verification_uri || '').trim();
    // 浏览器按钮不受二维码容量限制，始终带全 addons；二维码放不下时才退回不带 addons 的短链接。
    const verificationUrl = appendRegistrationAddons(rawVerificationUrl, undefined, { maxBytes: Infinity });
    const qrUrl = appendRegistrationAddons(rawVerificationUrl);
    if (rawVerificationUrl && !qrUrl.includes('addons=')) {
      safeLog(logger, 'warn', 'QR registration addons dropped (url too long for QR or unparsable)', {
        domain: session.domain,
        urlBytes: Buffer.byteLength(rawVerificationUrl, 'utf8'),
      });
    }

    if (!deviceCode || !verificationUrl) {
      return transitionSession(session, {
        state: RegistrationFlowState.ERROR,
        errorCode: 'missing_begin_fields',
        message: '飞书返回的数据缺少授权链接，暂时无法展示二维码，请稍后重试。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    const intervalSec = Math.min(
      MAX_POLL_INTERVAL_SEC,
      parsePositiveSeconds(beginData.interval, DEFAULT_POLL_INTERVAL_SEC),
    );
    const expireSec = parsePositiveSeconds(
      beginData.expire_in ?? beginData.expires_in,
      DEFAULT_EXPIRE_SEC,
    );
    const startedAt = now();

    safeLog(logger, 'info', 'QR registration session started', {
      sessionId: session.sessionId,
      domain: session.domain,
      intervalSec,
      expireSec,
    });

    return transitionSession(session, {
      state: RegistrationFlowState.AWAITING_SCAN,
      deviceCode,
      verificationUrl,
      qrUrl,
      userCode: String(beginData.user_code || '').trim(),
      intervalSec,
      expiresAt: startedAt + expireSec * 1000,
      errorCode: '',
      message: '请用手机飞书扫描二维码，或直接点开授权链接确认创建机器人。',
      fallbackHint: '',
    });
  }

  async function pollSession(sessionId) {
    const session = sessions.get(String(sessionId || ''));
    if (!session) return null;

    const currentMs = now();
    if (TERMINAL_STATES.has(session.state)) {
      return buildPublicSessionView(session, currentMs);
    }

    if (session.state !== RegistrationFlowState.AWAITING_SCAN || !session.deviceCode) {
      return buildPublicSessionView(session, currentMs);
    }

    if (session.expiresAt > 0 && currentMs >= session.expiresAt) {
      session.deviceCode = '';
      return transitionSession(session, {
        state: RegistrationFlowState.EXPIRED,
        errorCode: 'expired_token',
        message: '这个二维码已经过期了，点一下重新生成就能继续扫码。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    const activeDeviceCode = session.deviceCode;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let pollResp;
      try {
        pollResp = await postRegistrationForm({
          fetchImpl,
          domain: session.domain,
          params: {
            action: 'poll',
            device_code: activeDeviceCode,
          },
          timeoutMs: requestTimeoutMs,
        });
      } catch (err) {
        safeLog(
          logger,
          'warn',
          'QR registration poll transient network error',
          { sessionId: session.sessionId, domain: session.domain, reason: err?.message || String(err) },
          [activeDeviceCode],
        );
        return transitionSession(session, {
          state: RegistrationFlowState.AWAITING_SCAN,
          errorCode: isTimeoutError(err) ? 'poll_timeout' : 'poll_network_retry',
          message: '网络稍微波动了一下，正在继续等待手机端确认授权……',
        });
      }

      const pollData = pollResp.data && typeof pollResp.data === 'object' ? pollResp.data : null;
      if (!pollData) {
        if (pollResp.status >= 500) {
          return transitionSession(session, {
            state: RegistrationFlowState.ERROR,
            errorCode: `http_${pollResp.status}`,
            message: '飞书服务器暂时繁忙，请稍后重新生成二维码再试。',
            fallbackHint: MANUAL_FALLBACK_HINT,
          });
        }
        return transitionSession(session, {
          state: RegistrationFlowState.ERROR,
          errorCode: 'invalid_poll_response',
          message: '飞书授权状态返回异常，请重新扫码或改用粘贴密钥连接。',
          fallbackHint: MANUAL_FALLBACK_HINT,
        });
      }

      const detectedBrand = String(pollData.user_info?.tenant_brand || '').trim().toLowerCase();
      if (
        !session.domainSwitched &&
        (detectedBrand === 'lark' || detectedBrand === 'feishu') &&
        detectedBrand !== session.domain
      ) {
        session.domain = detectedBrand;
        session.domainSwitched = true;
        safeLog(logger, 'info', 'QR registration switched tenant domain', {
          sessionId: session.sessionId,
          domain: session.domain,
        });
        if (!(pollData.client_id || pollData.app_id)) {
          continue;
        }
      }

      const appId = String(pollData.client_id || pollData.app_id || '').trim();
      const appSecret = String(pollData.client_secret || pollData.app_secret || '').trim();
      if (appId && appSecret) {
        const openId = String(pollData.user_info?.open_id || pollData.open_id || '').trim();
        session.deviceCode = '';
        session.credentials = {
          appId,
          appSecret,
          domain: session.domain,
          openId,
        };
        safeLog(
          logger,
          'info',
          'QR registration authorized',
          {
            sessionId: session.sessionId,
            domain: session.domain,
            appIdMasked: maskAppId(appId),
            hasOpenId: Boolean(openId),
          },
          [appSecret],
        );
        return transitionSession(session, {
          state: RegistrationFlowState.AUTHORIZED,
          openId,
          appIdMasked: maskAppId(appId),
          errorCode: '',
          message: '授权成功！你的个人飞书机器人已经自动创建好了。',
          fallbackHint: '',
        });
      }

      const errorCode = String(pollData.error || '').trim();
      if (!errorCode || errorCode === 'authorization_pending') {
        return transitionSession(session, {
          state: RegistrationFlowState.AWAITING_SCAN,
          errorCode: 'authorization_pending',
          message: '等待你在手机飞书或浏览器里确认授权……',
        });
      }

      if (errorCode === 'slow_down') {
        const nextInterval = Math.min(MAX_POLL_INTERVAL_SEC, session.intervalSec + 5);
        return transitionSession(session, {
          state: RegistrationFlowState.AWAITING_SCAN,
          intervalSec: nextInterval,
          errorCode: 'slow_down',
          message: '正在等待你在手机端确认，已自动放慢检查频率……',
        });
      }

      if (errorCode === 'expired_token') {
        session.deviceCode = '';
        return transitionSession(session, {
          state: RegistrationFlowState.EXPIRED,
          errorCode: 'expired_token',
          message: '二维码已过期，点一下重新生成新的二维码即可。',
          fallbackHint: MANUAL_FALLBACK_HINT,
        });
      }

      if (errorCode === 'access_denied') {
        session.deviceCode = '';
        return transitionSession(session, {
          state: RegistrationFlowState.ERROR,
          errorCode: 'access_denied',
          message: '你在飞书里取消了这次授权。如果想继续，点一下重新生成二维码就行。',
          fallbackHint: MANUAL_FALLBACK_HINT,
        });
      }

      if (isUnsupportedErrorCode(errorCode, pollData.error_description)) {
        session.deviceCode = '';
        return transitionSession(session, {
          state: RegistrationFlowState.UNSUPPORTED,
          errorCode,
          message: '当前飞书组织策略限制了扫码自动创建机器人，请改用粘贴应用编号和密钥绑定。',
          fallbackHint: MANUAL_FALLBACK_HINT,
        });
      }

      session.deviceCode = '';
      safeLog(
        logger,
        'warn',
        'QR registration poll returned error',
        {
          sessionId: session.sessionId,
          domain: session.domain,
          errorCode,
          description: sanitizeText(pollData.error_description || '', [activeDeviceCode]),
        },
        [activeDeviceCode],
      );
      return transitionSession(session, {
        state: RegistrationFlowState.ERROR,
        errorCode,
        message: '扫码授权遇到异常，请重新生成二维码再试，或改用粘贴密钥连接。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }

    return buildPublicSessionView(session, now());
  }

  function getPublicSession(sessionId) {
    const session = sessions.get(String(sessionId || ''));
    if (!session) return null;
    const currentMs = now();
    if (
      session.state === RegistrationFlowState.AWAITING_SCAN &&
      session.expiresAt > 0 &&
      currentMs >= session.expiresAt
    ) {
      session.deviceCode = '';
      return transitionSession(session, {
        state: RegistrationFlowState.EXPIRED,
        errorCode: 'expired_token',
        message: '二维码已过期，点一下重新生成新的二维码即可。',
        fallbackHint: MANUAL_FALLBACK_HINT,
      });
    }
    return buildPublicSessionView(session, currentMs);
  }

  function consumeAuthorizedCredentials(sessionId) {
    const session = sessions.get(String(sessionId || ''));
    if (!session) return null;
    if (session.state !== RegistrationFlowState.AUTHORIZED) return null;
    if (session.credentialsConsumed || !session.credentials) return null;

    const result = {
      appId: session.credentials.appId,
      appSecret: session.credentials.appSecret,
      domain: session.credentials.domain,
      openId: session.credentials.openId,
    };
    session.credentials = null;
    session.credentialsConsumed = true;
    session.updatedAt = now();
    return result;
  }

  return {
    startSession,
    pollSession,
    getPublicSession,
    consumeAuthorizedCredentials,
  };
}

export async function verifyFeishuCredentials({
  appId,
  appSecret,
  domain = 'feishu',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  logger = null,
} = {}) {
  const cleanAppId = String(appId || '').trim();
  const cleanAppSecret = String(appSecret || '').trim();
  const endpoints = resolveFeishuEndpoints(domain);
  const secrets = cleanAppSecret ? [cleanAppSecret] : [];

  if (!cleanAppId) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'missing_app_id',
      message: '请先粘贴飞书应用的应用编号（通常以 cli_ 开头）。',
    };
  }

  if (!cleanAppSecret) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'missing_app_secret',
      message: '请先粘贴飞书应用的应用密钥。',
    };
  }

  if (/\s/.test(cleanAppId) || /\s/.test(cleanAppSecret)) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'invalid_whitespace',
      message: '应用编号或应用密钥里包含多余的空格或换行，请重新完整复制后再粘贴。',
    };
  }

  if (cleanAppId === cleanAppSecret) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'duplicate_credentials',
      message: '应用编号和应用密钥填成了同一串内容，请分别复制对应的应用编号和密钥。',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'fetch_unavailable',
      message: '当前运行环境无法发起网络请求，暂时不能在线验证密钥。',
    };
  }

  const url = `${endpoints.openApiBaseUrl}${TENANT_TOKEN_PATH}`;
  const effectiveTimeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS);

  let resp;
  try {
    resp = await fetchJsonWithTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          app_id: cleanAppId,
          app_secret: cleanAppSecret,
        }),
      },
      effectiveTimeoutMs,
    );
  } catch (err) {
    safeLog(
      logger,
      'warn',
      'Feishu credential verification network error',
      { domain: endpoints.domain, appIdMasked: maskAppId(cleanAppId), reason: err?.message || String(err) },
      secrets,
    );
    if (isTimeoutError(err)) {
      return {
        ok: false,
        domain: endpoints.domain,
        code: 'network_timeout',
        message: '连接飞书验证服务器超时了，请检查当前网络或代理设置后再试。',
      };
    }
    if (isNetworkFailure(err)) {
      return {
        ok: false,
        domain: endpoints.domain,
        code: 'network_error',
        message: '暂时连不上飞书服务器，请确认电脑能正常联网，或检查是否被代理拦住了。',
      };
    }
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'request_failed',
      message: '验证密钥时请求失败，请检查网络后重试。',
    };
  }

  const data = resp.data && typeof resp.data === 'object' ? resp.data : null;
  if (data && data.code === 0 && typeof data.tenant_access_token === 'string' && data.tenant_access_token) {
    const tokenSecrets = [...secrets, data.tenant_access_token];
    let botEnabled = true;
    let botName = '';
    try {
      const botInfoUrl = `${endpoints.openApiBaseUrl}/open-apis/bot/v3/info`;
      const botResp = await fetchJsonWithTimeout(
        fetchImpl,
        botInfoUrl,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${data.tenant_access_token}`,
          },
        },
        Math.min(effectiveTimeoutMs, 6000),
      );
      const botData = botResp?.data && typeof botResp.data === 'object' ? botResp.data : null;
      if (botData) {
        const botCode = botData.code !== undefined ? Number(botData.code) : 0;
        const botObj = botData.bot !== undefined ? botData.bot : botData.data?.bot;
        const hasExplicitEmptyBot =
          (Object.prototype.hasOwnProperty.call(botData, 'bot') && !botData.bot) ||
          (botData.data && Object.prototype.hasOwnProperty.call(botData.data, 'bot') && !botData.data.bot);
        const isDisabledCode = [10012, 10002, 230002, 99991672].includes(botCode);
        const isDisabledMsg =
          botCode !== 0 && /bot|机器人|capability|启用|权限|not\s+found/i.test(String(botData.msg || ''));
        const isInactiveBot =
          botObj && typeof botObj === 'object' && Number(botObj.activate_status) === 0;
        if (isDisabledCode || isDisabledMsg || (botCode === 0 && (hasExplicitEmptyBot || isInactiveBot))) {
          botEnabled = false;
        } else if (botObj && typeof botObj === 'object' && typeof botObj.app_name === 'string') {
          botName = botObj.app_name.trim();
        }
      }
    } catch {
      // 次级机器人信息查询若因瞬时网络抖动失败，不阻断密钥本身的校验通过
    }

    if (!botEnabled) {
      safeLog(
        logger,
        'warn',
        'Feishu app bot capability not enabled',
        { domain: endpoints.domain, appIdMasked: maskAppId(cleanAppId) },
        tokenSecrets,
      );
      return {
        ok: false,
        domain: endpoints.domain,
        code: 'bot_not_enabled',
        message:
          '密钥校验通过，但这个飞书应用还没有开启机器人能力。请到飞书开放平台开启「机器人」能力、选好长连接接收事件并发布版本后再试。',
      };
    }

    safeLog(
      logger,
      'info',
      'Feishu credentials verified',
      { domain: endpoints.domain, appIdMasked: maskAppId(cleanAppId) },
      tokenSecrets,
    );
    return {
      ok: true,
      domain: endpoints.domain,
      appId: cleanAppId,
      botEnabled: true,
      ...(botName ? { botName } : {}),
      expireSeconds: parsePositiveSeconds(data.expire, 7200),
      message: `密钥验证通过，已经连上${endpoints.label}应用。`,
    };
  }

  const apiCode = data && data.code !== undefined ? Number(data.code) : null;
  if (apiCode !== null && VERIFY_ERROR_MESSAGES[apiCode]) {
    safeLog(
      logger,
      'info',
      'Feishu credentials rejected by API',
      { domain: endpoints.domain, appIdMasked: maskAppId(cleanAppId), apiCode },
      secrets,
    );
    return {
      ok: false,
      domain: endpoints.domain,
      code: String(apiCode),
      message: VERIFY_ERROR_MESSAGES[apiCode],
    };
  }

  if (resp.status === 429) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: 'rate_limited',
      message: '验证太频繁了，等几秒钟再点一次就行。',
    };
  }

  if (resp.status === 401 || resp.status === 403) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: `http_${resp.status}`,
      message: '飞书拒绝了这组应用编号和密钥，请重新核对应用编号和应用密钥是否填写正确。',
    };
  }

  if (resp.status >= 500) {
    return {
      ok: false,
      domain: endpoints.domain,
      code: `http_${resp.status}`,
      message: '飞书开放平台服务暂时繁忙，请稍后再试一次。',
    };
  }

  safeLog(
    logger,
    'warn',
    'Feishu credentials failed with unmapped response',
    {
      domain: endpoints.domain,
      appIdMasked: maskAppId(cleanAppId),
      status: resp.status,
      apiCode,
    },
    secrets,
  );
  return {
    ok: false,
    domain: endpoints.domain,
    code: apiCode !== null && Number.isFinite(apiCode) ? String(apiCode) : `http_${resp.status}`,
    message: '密钥验证没通过，请确认应用编号和应用密钥没贴错，且国内飞书 / 海外 Lark 区域没选反。',
  };
}

// 就绪检查只核对功能真正依赖、且没有等价替代的权限（例如有 im:chat:read 就不再要求 im:chat:readonly）。
export const READINESS_REQUIRED_SCOPES = Object.freeze([
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message:send_as_bot',
  'im:message:readonly',
  'im:resource',
  'cardkit:card:write',
  'docx:document:readonly',
  'wiki:node:read',
  'sheets:spreadsheet:readonly',
  'bitable:app:readonly',
  'speech_to_text:speech',
]);

const SCOPE_FRIENDLY_LABELS = Object.freeze({
  'sheets:spreadsheet:readonly': '读电子表格',
  'bitable:app:readonly': '读多维表格',
  'docx:document:readonly': '读云文档',
  'wiki:node:read': '读知识库',
  'speech_to_text:speech': '听懂语音',
  'im:message.p2p_msg:readonly': '收私聊消息',
  'im:message.group_at_msg:readonly': '收群里@它的消息',
  'im:message:send_as_bot': '发消息',
  'im:message:readonly': '读聊天记录',
  'im:resource': '收图片和文件',
  'cardkit:card:write': '发卡片',
});

/**
 * 机器人连上之后的就绪检查（只读）：应用实际开通了哪些权限、可用范围有多大。
 * 缺的权限给出直达开放平台开通页的链接（飞书报错里给的同款链接格式）；
 * 可用范围飞书不允许一键流程修改，只能告诉负责人去哪里改。
 * 返回 { ok, missingScopes:[{scope,label}], authUrl, visibleToAll, visibleUserCount, versionUrl }。
 */
export async function checkFeishuAppReadiness({
  appId,
  appSecret,
  domain = 'feishu',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  requiredScopes = READINESS_REQUIRED_SCOPES,
} = {}) {
  const cleanAppId = String(appId || '').trim();
  const cleanAppSecret = String(appSecret || '').trim();
  if (!cleanAppId || !cleanAppSecret || typeof fetchImpl !== 'function') {
    return { ok: false, code: 'not_configured' };
  }
  const endpoints = resolveFeishuEndpoints(domain);
  const base = endpoints.openApiBaseUrl;
  const consoleBase = endpoints.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  const effectiveTimeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS);
  try {
    const tokenResp = await fetchJsonWithTimeout(
      fetchImpl,
      `${base}${TENANT_TOKEN_PATH}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: cleanAppId, app_secret: cleanAppSecret }),
      },
      effectiveTimeoutMs,
    );
    const token = String(tokenResp?.data?.tenant_access_token || '');
    if (!token) {
      return { ok: false, code: 'token_failed' };
    }
    const authHeaders = { Authorization: `Bearer ${token}` };
    const [scopesResp, visResp] = await Promise.all([
      fetchJsonWithTimeout(fetchImpl, `${base}/open-apis/application/v6/scopes`, { method: 'GET', headers: authHeaders }, effectiveTimeoutMs),
      fetchJsonWithTimeout(
        fetchImpl,
        `${base}/open-apis/application/v2/app/visibility?app_id=${encodeURIComponent(cleanAppId)}`,
        { method: 'GET', headers: authHeaders },
        effectiveTimeoutMs,
      ),
    ]);
    const result = { ok: true, missingScopes: [], authUrl: '', visibleToAll: null, visibleUserCount: null };
    result.versionUrl = `${consoleBase}/app/${encodeURIComponent(cleanAppId)}/version`;
    if (Number(scopesResp?.data?.code) === 0 && Array.isArray(scopesResp?.data?.data?.scopes)) {
      const granted = new Set(
        scopesResp.data.data.scopes
          .filter((s) => Number(s?.grant_status) === 1)
          .map((s) => String(s?.scope_name || '').trim()),
      );
      const missing = requiredScopes.filter((s) => !granted.has(s));
      result.missingScopes = missing.map((scope) => ({ scope, label: SCOPE_FRIENDLY_LABELS[scope] || scope }));
      if (missing.length > 0) {
        result.authUrl = `${consoleBase}/app/${encodeURIComponent(cleanAppId)}/auth?q=${missing
          .map((s) => encodeURIComponent(s).replace(/%3A/gi, ':'))
          .join(',')}&op_from=openapi&token_type=tenant`;
      }
    } else {
      result.scopeCheck = 'unavailable';
    }
    if (Number(visResp?.data?.code) === 0 && visResp?.data?.data) {
      const vis = visResp.data.data;
      result.visibleToAll = Number(vis.is_visible_to_all) === 1 || vis.is_visible_to_all === true;
      const users = Array.isArray(vis.users) ? vis.users.length : 0;
      const depts = Array.isArray(vis.departments) ? vis.departments.length : 0;
      result.visibleUserCount = users;
      result.visibleDepartmentCount = depts;
      result.visibleOnlyFew = !result.visibleToAll && depts === 0 && users <= 1 && !vis.has_more_users;
    }
    return result;
  } catch (err) {
    return { ok: false, code: isTimeoutError(err) ? 'network_timeout' : 'network_error' };
  }
}
