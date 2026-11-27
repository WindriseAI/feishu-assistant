import crypto from 'node:crypto';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.mjs';
import {
  createCustomHarnessStore,
  getApiProviderPreset,
  isLoopbackApiUrl,
  listApiProviderPresets,
  validateApiBaseUrl,
} from '../harnesses/custom-store.mjs';
import {
  askReadyAiForDiagnosis as defaultAskReadyAiForDiagnosis,
  cleanDoctorReplyText,
  runHarnessDiagnostics as defaultRunHarnessDiagnostics,
  sanitizeDiagnosticPayload,
} from '../harnesses/diagnostic-doctor.mjs';
import { probeApiProvider as defaultProbeApiProvider } from '../harnesses/openai-compat-runner.mjs';
import {
  discoverHarnesses as defaultDiscoverHarnesses,
  getHarnessDescriptor,
  SUPPORTED_HARNESSES,
} from '../harnesses/registry.mjs';
import { redactSensitive, registerSensitiveSecrets } from '../logger.mjs';

const MAX_BODY_BYTES = 64 * 1024;

export const HARNESS_ROUTE_PATHS = Object.freeze([
  '/api/harnesses/presets',
  '/api/harnesses/diagnose',
  '/api/harnesses/ask-why',
  '/api/harnesses/custom',
]);

const HARNESS_ROUTE_SET = new Set(HARNESS_ROUTE_PATHS);

export function canHandleHarnessRoute(pathname) {
  return HARNESS_ROUTE_SET.has(String(pathname || '').trim());
}

function timingSafeEqualStr(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isAllowedLocalOrigin(rawOrigin, expectedPort = null) {
  if (!rawOrigin || typeof rawOrigin !== 'string') return false;
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    if (expectedPort !== null && expectedPort !== undefined) {
      const originPort = parsed.port ? Number(parsed.port) : 80;
      return originPort === Number(expectedPort);
    }
    return true;
  } catch {
    return false;
  }
}

function isAllowedFetchSite(req) {
  const fetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (!fetchSite) return true;
  return fetchSite === 'same-origin';
}

function defaultSendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

async function defaultReadJsonBody(req) {
  if (req?.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body;
  }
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
        req.destroy?.();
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

function collectExtraSecrets(customStore, inlineSecret = '') {
  const secrets = [];
  if (inlineSecret) secrets.push(String(inlineSecret));
  const entries = customStore?.listCustomHarnesses?.({ includeDisabled: true }) || [];
  for (const item of entries) {
    const key = customStore?.getApiKey?.(item.id);
    if (key) secrets.push(key);
  }
  registerSensitiveSecrets(secrets);
  return secrets;
}

function buildProbeEnvWithOverrides(customStore, baseEnv = process.env) {
  const nextEnv = { ...baseEnv };
  const overrides = customStore?.getPathOverrides?.() || {};
  for (const [hid, binPath] of Object.entries(overrides)) {
    if (!binPath) continue;
    const desc = getHarnessDescriptor(hid);
    if (desc?.binEnvKey) {
      nextEnv[desc.binEnvKey] = binPath;
    }
  }
  const extraDirs = customStore?.getExtraScanDirs?.() || [];
  if (extraDirs.length > 0) {
    const delimiter = path.delimiter;
    const currentPath = nextEnv.PATH || nextEnv.Path || '';
    const joined = [currentPath, ...extraDirs].filter(Boolean).join(delimiter);
    nextEnv.PATH = joined;
    if ('Path' in nextEnv) {
      nextEnv.Path = joined;
    }
  }
  return nextEnv;
}

function inferHarnessIdFromPath(binPath, customStore = null) {
  const baseName = path
    .basename(String(binPath || '').trim())
    .replace(/\.(exe|cmd|bat|ps1|sh)$/i, '')
    .toLowerCase();
  if (!baseName) return '';
  for (const desc of SUPPORTED_HARNESSES) {
    const id = String(desc?.id || '').toLowerCase();
    const bin = String(desc?.bin || '').toLowerCase();
    if (baseName === id || (bin && baseName === bin)) {
      return id;
    }
  }
  if (baseName.startsWith('claude')) return 'claude';
  if (baseName.startsWith('codex')) return 'codex';
  if (baseName.startsWith('qwen')) return 'qwen';
  if (baseName.startsWith('kimi')) return 'kimi';
  if (baseName.startsWith('qoder')) return 'qoder';
  if (baseName.startsWith('opencode')) return 'opencode';
  if (baseName === 'agy' || baseName === 'antigravity') return 'agy';
  if (baseName.startsWith('ark')) return 'ark-coding-plan';

  const sanitized = baseName.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const prefix = sanitized && sanitized.length >= 2 ? `custom-${sanitized}`.slice(0, 48) : 'custom-cli';
  const existing = customStore?.getCustomHarness?.(prefix);
  if (!existing || existing.binPath === path.resolve(String(binPath || '').trim())) {
    return prefix;
  }
  return `${prefix.slice(0, 40)}-${crypto.randomBytes(2).toString('hex')}`;
}

/**
 * 独立后端路由辅助模块：供 web-server.mjs 一行挂载 4 个 AI 探测、排障与自定义接口路由。
 * 强制校验本机负责人会话、CSRF、Origin/Fetch-Site 与 SSRF 防护，且绝不回显任何明文密钥。
 */
export function createHarnessRoutesHandler(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
  const dataDir = path.resolve(options.dataDir || path.join(projectRoot, 'data'));
  const customStore = options.customStore || createCustomHarnessStore({ dataDir });
  const discoverHarnessesFn =
    typeof options.discoverHarnesses === 'function' ? options.discoverHarnesses : defaultDiscoverHarnesses;
  const runHarnessDiagnosticsFn =
    typeof options.runHarnessDiagnostics === 'function'
      ? options.runHarnessDiagnostics
      : defaultRunHarnessDiagnostics;
  const askReadyAiForDiagnosisFn =
    typeof options.askReadyAiForDiagnosis === 'function'
      ? options.askReadyAiForDiagnosis
      : defaultAskReadyAiForDiagnosis;
  const probeApiProviderFn =
    typeof options.probeApiProvider === 'function' ? options.probeApiProvider : defaultProbeApiProvider;
  const invokeReadyAiFn =
    typeof options.invokeReadyAiFn === 'function' ? options.invokeReadyAiFn : null;
  const onHarnessesChanged =
    typeof options.onHarnessesChanged === 'function' ? options.onHarnessesChanged : null;
  const ownerAccess = options.ownerAccess || null;
  const getSessionFn = typeof options.getSession === 'function' ? options.getSession : null;
  const validateRequestFn =
    typeof options.validateRequest === 'function' ? options.validateRequest : null;
  const getExpectedPort =
    typeof options.getPort === 'function'
      ? options.getPort
      : () => (options.port !== undefined ? Number(options.port) : null);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;

  function verifyOwnerSession(req, method) {
    if (validateRequestFn) {
      const customCheck = validateRequestFn(req, method);
      if (!customCheck || !customCheck.ok) {
        return {
          ok: false,
          statusCode: customCheck?.statusCode || (method === 'POST' ? 403 : 401),
          reason: customCheck?.reason || '未授权访问，请先从本机配置页打开',
        };
      }
      const sess = customCheck.session || null;
      if (sess && sess.isOwner === false) {
        return { ok: false, statusCode: 403, reason: '仅负责人可执行此操作' };
      }
      const opOpenId = String(req?.headers?.['x-operator-open-id'] || sess?.operatorOpenId || '').trim();
      if (ownerAccess && opOpenId && !ownerAccess.isOwner?.(opOpenId)) {
        return { ok: false, statusCode: 403, reason: '仅负责人可执行此操作' };
      }
      return { ok: true, session: sess };
    }

    const session = getSessionFn ? getSessionFn(req) : null;
    if (!session) {
      return { ok: false, statusCode: 401, reason: '未授权访问，请先通过配置页入口打开' };
    }
    if (session.isOwner === false) {
      return { ok: false, statusCode: 403, reason: '仅负责人可执行此操作' };
    }
    const opOpenId = String(req?.headers?.['x-operator-open-id'] || session?.operatorOpenId || '').trim();
    if (ownerAccess && opOpenId && !ownerAccess.isOwner?.(opOpenId)) {
      return { ok: false, statusCode: 403, reason: '仅负责人可执行此操作' };
    }
    if (!isAllowedFetchSite(req)) {
      return { ok: false, statusCode: 403, reason: '跨站或跨端口请求已被拦截' };
    }
    const expectedPort = getExpectedPort();
    const originHeader = req?.headers?.origin;
    if (method === 'POST' && !isAllowedLocalOrigin(originHeader, expectedPort)) {
      return { ok: false, statusCode: 403, reason: '来源校验未通过，仅允许本机配置页发起请求' };
    }
    if (originHeader && !isAllowedLocalOrigin(originHeader, expectedPort)) {
      return { ok: false, statusCode: 403, reason: '来源校验未通过，仅允许本机配置页发起请求' };
    }
    const csrfHeader = req?.headers?.['x-csrf-token'];
    if (typeof csrfHeader !== 'string' || !timingSafeEqualStr(csrfHeader.trim(), session.csrfToken)) {
      return { ok: false, statusCode: 403, reason: '安全校验令牌无效，请刷新配置页面后重试' };
    }
    return { ok: true, session };
  }

  function isCustomEntryReady(item) {
    if (!item || item.enabled === false) return false;
    if (item.kind === 'custom-cli') return Boolean(item.binPath);
    if (item.hasApiKey) return true;
    const preset = item.presetId ? getApiProviderPreset(item.presetId) : null;
    if (preset && preset.requiresApiKey === false) return true;
    return isLoopbackApiUrl(item.baseUrl);
  }

  async function discoverMergedHarnesses() {
    const scanned = await discoverHarnessesFn({
      env: buildProbeEnvWithOverrides(customStore),
      extraDirs: customStore.getExtraScanDirs?.() || [],
      refreshWindowsPath: true,
    }).catch(() => []);
    const list = Array.isArray(scanned) ? scanned.map((item) => ({ ...item })) : [];
    const customList = customStore.listCustomHarnesses?.() || [];
    for (const item of customList) {
      if (!item || item.enabled === false) continue;
      if (list.some((existing) => String(existing?.id || '').toLowerCase() === item.id)) continue;
      const isReady = isCustomEntryReady(item);
      list.push({
        id: item.id,
        name: item.label || item.id,
        label: item.label || item.id,
        vendor: item.presetId || 'custom',
        region: 'hybrid',
        installed: true,
        ready: isReady,
        binaryPath: item.binPath || '',
        models: Array.isArray(item.models) ? item.models.slice() : [],
        defaultModel: item.defaultModel || '',
        reason: isReady ? '已通过自定义配置接入' : '尚未配置可用凭据或程序路径',
        capabilities: { nativeResume: false, jsonSchema: false, planMode: true },
      });
    }
    if (onHarnessesChanged) {
      onHarnessesChanged(list);
    }
    return list;
  }

  async function runDiagnosticsPayload({ targetQuery = '', registryHarnesses = null } = {}) {
    const harnesses = Array.isArray(registryHarnesses)
      ? registryHarnesses
      : await discoverMergedHarnesses();
    const diag = await runHarnessDiagnosticsFn({
      targetQuery: String(targetQuery || '').trim(),
      registryHarnesses: harnesses,
      customStore,
    });
    const extraSecrets = collectExtraSecrets(customStore);
    return sanitizeDiagnosticPayload(diag, extraSecrets);
  }

  async function buildHarnessHelp({ harnesses = null, diagSummary = null } = {}) {
    const currentHarnesses = Array.isArray(harnesses)
      ? harnesses
      : await discoverMergedHarnesses();
    const diag = diagSummary || (await runDiagnosticsPayload({ registryHarnesses: currentHarnesses }).catch(() => ({})));
    const overrides = customStore.getPathOverrides?.() || {};
    const extraDirs = [...(customStore.getExtraScanDirs?.() || [])];
    const customList = customStore.listCustomHarnesses?.({ includeDisabled: true }) || [];

    const byId = new Map(
      currentHarnesses.map((h) => [String(h?.id || '').toLowerCase(), h]),
    );

    const bindings = Object.entries(overrides).map(([hid, binPath]) => {
      const id = String(hid || '').toLowerCase();
      const desc = getHarnessDescriptor(id);
      const matched = byId.get(id);
      return {
        id,
        label: matched?.label || matched?.name || desc?.name || id,
        path: String(binPath || ''),
        ready: Boolean(matched?.ready),
      };
    });

    const providers = [];
    for (const item of customList) {
      const id = String(item?.id || '').toLowerCase();
      const matched = byId.get(id);
      if (item.kind === 'custom-cli') {
        if (!bindings.some((b) => b.id === id)) {
          bindings.push({
            id,
            label: item.label || id,
            path: String(item.binPath || ''),
            ready: item.enabled !== false && (matched ? Boolean(matched.ready) : Boolean(item.binPath)),
            kind: 'custom-cli',
          });
        }
        continue;
      }
      providers.push({
        id,
        label: item.label || id,
        model: String(item.defaultModel || (Array.isArray(item.models) && item.models[0]) || ''),
        ready: item.enabled !== false && (matched ? Boolean(matched.ready) : isCustomEntryReady(item)),
      });
    }

    const findings = Array.isArray(diag?.findings) ? diag.findings : [];
    const found = findings
      .filter(
        (f) =>
          f &&
          f.category === 'found_in_unlisted_dir' &&
          f.discoveredBinPath &&
          !Object.prototype.hasOwnProperty.call(overrides, String(f.id || '').toLowerCase()),
      )
      .map((f) => ({
        id: String(f.id || '').toLowerCase(),
        label: f.label || f.id,
        path: String(f.discoveredBinPath || ''),
      }));

    const extraSecrets = collectExtraSecrets(customStore);
    return sanitizeDiagnosticPayload(
      {
        found,
        bindings,
        extraDirs,
        providers,
      },
      extraSecrets,
    );
  }

  async function handle(req, res, ctx = {}) {
    let parsedUrl = ctx.parsedUrl || null;
    if (!parsedUrl) {
      try {
        parsedUrl = new URL(req?.url || '/', 'http://127.0.0.1');
      } catch {
        return false;
      }
    }
    const pathname = String(ctx.pathname || parsedUrl.pathname || '').trim();
    if (!canHandleHarnessRoute(pathname)) {
      return false;
    }

    const sendJson = typeof ctx.sendJson === 'function' ? ctx.sendJson : defaultSendJson;
    const readJsonBody = typeof ctx.readJsonBody === 'function' ? ctx.readJsonBody : defaultReadJsonBody;
    const method = String(ctx.method || req?.method || 'GET').toUpperCase();

    if (method !== 'GET' && method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '不支持的请求方式' });
      return true;
    }

    const auth = verifyOwnerSession(req, method);
    if (!auth.ok) {
      sendJson(res, auth.statusCode, { ok: false, error: auth.reason });
      return true;
    }

    try {
      if (pathname === '/api/harnesses/presets') {
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            presets: listApiProviderPresets(),
            state: customStore.getPublicState(),
          });
          return true;
        }

        const body = await readJsonBody(req);
        const preset = body.presetId ? getApiProviderPreset(body.presetId) : null;
        if (body.presetId && !preset) {
          sendJson(res, 404, { ok: false, error: '未找到对应的平台预设' });
          return true;
        }
        const rawBaseUrl = String(body.baseUrl || preset?.baseUrl || '').trim();
        const kind = String(body.kind || preset?.kind || 'openai-compatible').trim().toLowerCase();
        if (body.probe === true || body.action === 'probe' || rawBaseUrl) {
          const urlCheck = validateApiBaseUrl(rawBaseUrl, {
            allowLocalhost: true,
            allowPrivateNetwork: Boolean(customStore.allowPrivateNetwork),
            allowedPrivateHosts: customStore.allowedPrivateHosts || [],
          });
          if (!urlCheck.ok) {
            sendJson(res, 400, { ok: false, code: urlCheck.code, error: urlCheck.error });
            return true;
          }
          if (body.probe === true || body.action === 'probe') {
            const inlineKey = String(body.apiKey || '').trim();
            const storedKey = !inlineKey && body.id ? customStore.getApiKey(body.id) : '';
            const effectiveKey = inlineKey || storedKey;
            const extraSecrets = collectExtraSecrets(customStore, effectiveKey);
            const probeResult = await probeApiProviderFn({
              baseUrl: urlCheck.normalizedUrl,
              kind,
              apiKey: effectiveKey,
              defaultModel: String(body.model || body.defaultModel || preset?.defaultModel || '').trim(),
              allowLocalhost: true,
              allowPrivateNetwork: Boolean(customStore.allowPrivateNetwork),
              allowedPrivateHosts: customStore.allowedPrivateHosts || [],
              fetchImpl,
            });
            sendJson(res, probeResult.ok ? 200 : 400, {
              ...sanitizeDiagnosticPayload(probeResult, extraSecrets),
              baseUrl: urlCheck.normalizedUrl,
            });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            preset,
            baseUrl: urlCheck.normalizedUrl,
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          presets: listApiProviderPresets(),
          ...(preset ? { preset } : {}),
        });
        return true;
      }

      if (pathname === '/api/harnesses/diagnose') {
        if (method === 'GET') {
          const query = parsedUrl.searchParams.get('query') || parsedUrl.searchParams.get('targetQuery') || '';
          const harnesses = await discoverMergedHarnesses();
          const diag = await runDiagnosticsPayload({ targetQuery: query, registryHarnesses: harnesses });
          const harnessHelp = await buildHarnessHelp({ harnesses, diagSummary: diag });
          sendJson(res, 200, { ok: true, ...diag, harnesses, harnessHelp });
          return true;
        }

        const body = await readJsonBody(req);
        if (body.action === 'bind_path' || (body.harnessId && (body.binPath || body.path))) {
          const bound = customStore.setPathOverride(body.harnessId, body.binPath || body.path);
          const harnesses = await discoverMergedHarnesses();
          const diag = await runDiagnosticsPayload({ targetQuery: body.targetQuery || body.query || '', registryHarnesses: harnesses });
          const harnessHelp = await buildHarnessHelp({ harnesses, diagSummary: diag });
          sendJson(res, 200, { ok: true, bound, ...diag, harnesses, harnessHelp });
          return true;
        }
        if (body.action === 'add_scan_dir' || body.extraScanDir || body.dir) {
          const dirs = customStore.addExtraScanDir(body.extraScanDir || body.dir);
          const harnesses = await discoverMergedHarnesses();
          const diag = await runDiagnosticsPayload({ targetQuery: body.targetQuery || body.query || '', registryHarnesses: harnesses });
          const harnessHelp = await buildHarnessHelp({ harnesses, diagSummary: diag });
          sendJson(res, 200, { ok: true, extraScanDirs: dirs, ...diag, harnesses, harnessHelp });
          return true;
        }
        const harnesses = await discoverMergedHarnesses();
        const diag = await runDiagnosticsPayload({ targetQuery: body.targetQuery || body.query || '', registryHarnesses: harnesses });
        const harnessHelp = await buildHarnessHelp({ harnesses, diagSummary: diag });
        sendJson(res, 200, { ok: true, ...diag, harnesses, harnessHelp });
        return true;
      }

      if (pathname === '/api/harnesses/ask-why') {
        const body = method === 'POST' ? await readJsonBody(req) : {};
        const nameInput =
          method === 'GET'
            ? parsedUrl.searchParams.get('name') ||
              parsedUrl.searchParams.get('question') ||
              parsedUrl.searchParams.get('userQuestion') ||
              ''
            : String(body.name || body.question || body.userQuestion || '').trim();
        const targetQuery =
          method === 'GET'
            ? parsedUrl.searchParams.get('targetQuery') ||
              parsedUrl.searchParams.get('query') ||
              nameInput
            : String(body.targetQuery || body.target || body.query || nameInput).trim();

        const effectiveQuestion = String(nameInput || targetQuery || '').trim();
        if (!effectiveQuestion) {
          sendJson(res, 400, { ok: false, error: '请先输入你想排查的工具名称或问题。' });
          return true;
        }

        const diagnosticSummary = await runDiagnosticsPayload({ targetQuery: targetQuery || effectiveQuestion });
        const extraSecrets = collectExtraSecrets(customStore);
        const adviceResult = await askReadyAiForDiagnosisFn({
          userQuestion: effectiveQuestion,
          targetQuery: targetQuery || effectiveQuestion,
          diagnosticSummary,
          invokeReadyAiFn,
          extraSecrets,
        });
        const cleanedAdvice = { ...(adviceResult && typeof adviceResult === 'object' ? adviceResult : {}) };
        for (const field of ['answer', 'advice', 'message']) {
          if (typeof cleanedAdvice[field] === 'string') {
            cleanedAdvice[field] = cleanDoctorReplyText(cleanedAdvice[field], { channel: 'web' });
          }
        }
        const answerText = String(
          cleanedAdvice.answer || cleanedAdvice.advice || cleanedAdvice.message || '',
        ).trim();
        sendJson(
          res,
          200,
          sanitizeDiagnosticPayload(
            {
              ...cleanedAdvice,
              ok: true,
              answer: answerText || '已完成本机工具排查。',
            },
            extraSecrets,
          ),
        );
        return true;
      }

      if (pathname === '/api/harnesses/custom') {
        if (method === 'GET') {
          const extraSecrets = collectExtraSecrets(customStore);
          const harnesses = await discoverMergedHarnesses();
          const harnessHelp = await buildHarnessHelp({ harnesses });
          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              { ok: true, ...customStore.getPublicState(), harnesses, harnessHelp },
              extraSecrets,
            ),
          );
          return true;
        }

        const body = await readJsonBody(req);
        const action = String(body.action || 'upsert').trim().toLowerCase();
        const extraSecrets = collectExtraSecrets(customStore, body.apiKey || '');

        if (action === 'bind' || action === 'set_path_override') {
          const rawPath = String(body.path || body.binPath || '').trim();
          const requestedId = String(body.harnessId || body.id || '').trim().toLowerCase();
          const targetId = requestedId || inferHarnessIdFromPath(rawPath, customStore);
          if (!targetId) {
            sendJson(res, 400, { ok: false, error: '请填写完整的程序路径。' });
            return true;
          }

          let entryInfo;
          const isBuiltinOrExplicitOverride = Boolean(getHarnessDescriptor(targetId)) || Boolean(requestedId && action === 'set_path_override');
          if (isBuiltinOrExplicitOverride) {
            const bound = customStore.setPathOverride(targetId, rawPath);
            entryInfo = {
              id: bound.harnessId,
              path: bound.binPath,
            };
          } else {
            const label = String(body.label || path.basename(rawPath, path.extname(rawPath)) || targetId).trim();
            const savedCli = customStore.upsertCustomHarness({
              id: targetId,
              label,
              kind: 'custom-cli',
              binPath: rawPath,
            });
            entryInfo = {
              id: savedCli.id,
              label: savedCli.label,
              path: savedCli.binPath,
            };
          }

          const harnesses = await discoverMergedHarnesses();
          const matched = harnesses.find((h) => String(h?.id || '').toLowerCase() === entryInfo.id);
          const desc = getHarnessDescriptor(entryInfo.id);
          const ready = matched ? Boolean(matched.ready) : !isBuiltinOrExplicitOverride;
          const label = matched?.label || matched?.name || entryInfo.label || desc?.name || entryInfo.id;
          const message = ready
            ? `已绑定并启用 ${label}`
            : String(matched?.reason || '程序路径已记住，还需要在电脑上完成一次登录认证');
          const harnessHelp = await buildHarnessHelp({ harnesses });

          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              {
                ok: true,
                message,
                bound: { harnessId: entryInfo.id, binPath: entryInfo.path },
                entry: {
                  id: entryInfo.id,
                  label,
                  path: entryInfo.path,
                  ready,
                  message,
                },
                harnesses,
                harnessHelp,
                state: customStore.getPublicState(),
              },
              extraSecrets,
            ),
          );
          return true;
        }

        if (action === 'add-dir' || action === 'add_scan_dir') {
          const dirInput = String(body.dir || body.extraScanDir || body.dirPath || '').trim();
          const extraScanDirs = customStore.addExtraScanDir(dirInput);
          const harnesses = await discoverMergedHarnesses();
          const harnessHelp = await buildHarnessHelp({ harnesses });
          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              {
                ok: true,
                message: '已加入扫描目录并重新扫描。',
                extraScanDirs,
                harnesses,
                harnessHelp,
                state: customStore.getPublicState(),
              },
              extraSecrets,
            ),
          );
          return true;
        }

        if (action === 'add-api') {
          const preset = body.presetId ? getApiProviderPreset(body.presetId) : null;
          if (body.presetId && !preset) {
            sendJson(res, 404, { ok: false, error: '未找到对应的模型平台预设' });
            return true;
          }
          const baseUrl = String(body.baseUrl || preset?.baseUrl || '').trim();
          const kind = String(body.kind || preset?.kind || 'openai-compatible').trim().toLowerCase();
          const defaultModel = String(body.model || body.defaultModel || preset?.defaultModel || '').trim();
          const apiKey = String(body.apiKey || '').trim();
          const keyOptional = Boolean(
            (preset && preset.requiresApiKey === false) || (!preset && isLoopbackApiUrl(baseUrl)),
          );
          if (!apiKey && !body.id && !keyOptional) {
            sendJson(res, 400, { ok: false, error: '请填写访问密钥。' });
            return true;
          }

          const urlCheck = validateApiBaseUrl(baseUrl, {
            allowLocalhost: true,
            allowPrivateNetwork: Boolean(customStore.allowPrivateNetwork),
            allowedPrivateHosts: customStore.allowedPrivateHosts || [],
          });
          if (!urlCheck.ok) {
            sendJson(res, 400, { ok: false, error: urlCheck.error });
            return true;
          }

          const effectiveKey = apiKey || (body.id ? customStore.getApiKey(body.id) : '');
          const probe = await probeApiProviderFn({
            baseUrl: urlCheck.normalizedUrl,
            kind,
            apiKey: effectiveKey,
            defaultModel,
            allowLocalhost: true,
            allowPrivateNetwork: Boolean(customStore.allowPrivateNetwork),
            allowedPrivateHosts: customStore.allowedPrivateHosts || [],
            fetchImpl,
          });
          if (!probe || probe.ok === false) {
            sendJson(
              res,
              400,
              sanitizeDiagnosticPayload(
                {
                  ok: false,
                  error: String(probe?.error || probe?.message || '连接探测失败，请检查地址、模型名和密钥。'),
                },
                extraSecrets,
              ),
            );
            return true;
          }

          const saved = customStore.upsertCustomHarness(
            {
              id: body.id,
              presetId: body.presetId || undefined,
              label: body.label || preset?.label || undefined,
              kind,
              baseUrl: urlCheck.normalizedUrl,
              defaultModel,
              models: defaultModel ? [defaultModel] : preset?.models,
            },
            { apiKey: effectiveKey },
          );
          const harnesses = await discoverMergedHarnesses();
          const harnessHelp = await buildHarnessHelp({ harnesses });
          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              {
                ok: true,
                message: `已验证并接入 ${saved.label}`,
                entry: {
                  ...saved,
                  ready: true,
                  message: probe.message || '连接正常',
                },
                probe,
                harnesses,
                harnessHelp,
                state: customStore.getPublicState(),
              },
              extraSecrets,
            ),
          );
          return true;
        }

        if (action === 'delete' || action === 'remove') {
          const removeKind = String(body.kind || body.targetType || '').trim().toLowerCase();
          let removed = false;
          if (removeKind === 'binding') {
            const targetId = body.id || body.harnessId;
            removed = customStore.removePathOverride(targetId) || customStore.removeCustomHarness(targetId);
          } else if (removeKind === 'dir') {
            removed = customStore.removeExtraScanDir(body.id || body.dir || body.extraScanDir || body.dirPath);
          } else {
            removed = customStore.removeCustomHarness(body.id);
          }
          if (!removed) {
            sendJson(res, 404, { ok: false, deleted: false, removed: false, error: '未找到要移除的配置项' });
            return true;
          }
          const harnesses = await discoverMergedHarnesses();
          const harnessHelp = await buildHarnessHelp({ harnesses });
          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              {
                ok: true,
                deleted: true,
                removed: true,
                message: '已移除配置。',
                harnesses,
                harnessHelp,
                state: customStore.getPublicState(),
              },
              extraSecrets,
            ),
          );
          return true;
        }

        if (action === 'remove_path_override') {
          const removed = customStore.removePathOverride(body.harnessId || body.id);
          const harnesses = await discoverMergedHarnesses();
          const harnessHelp = await buildHarnessHelp({ harnesses });
          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              { ok: true, removed, harnesses, harnessHelp, state: customStore.getPublicState() },
              extraSecrets,
            ),
          );
          return true;
        }

        if (action === 'remove_scan_dir') {
          const removed = customStore.removeExtraScanDir(body.extraScanDir || body.dirPath || body.dir);
          const harnesses = await discoverMergedHarnesses();
          const harnessHelp = await buildHarnessHelp({ harnesses });
          sendJson(
            res,
            200,
            sanitizeDiagnosticPayload(
              { ok: true, removed, harnesses, harnessHelp, state: customStore.getPublicState() },
              extraSecrets,
            ),
          );
          return true;
        }

        if (action === 'probe' || action === 'test') {
          const existing = body.id ? customStore.getCustomHarness(body.id) : null;
          const preset = body.presetId ? getApiProviderPreset(body.presetId) : null;
          const baseUrl = String(body.baseUrl || existing?.baseUrl || preset?.baseUrl || '').trim();
          const kind = String(body.kind || existing?.kind || preset?.kind || 'openai-compatible').trim().toLowerCase();
          const inlineKey = String(body.apiKey || '').trim();
          const storedKey = !inlineKey && body.id ? customStore.getApiKey(body.id) : '';
          const probeRes = await probeApiProviderFn({
            baseUrl,
            kind,
            apiKey: inlineKey || storedKey,
            defaultModel: String(body.model || body.defaultModel || existing?.defaultModel || preset?.defaultModel || '').trim(),
            allowLocalhost: true,
            allowPrivateNetwork: Boolean(customStore.allowPrivateNetwork),
            allowedPrivateHosts: customStore.allowedPrivateHosts || [],
            fetchImpl,
          });
          sendJson(res, probeRes.ok ? 200 : 400, sanitizeDiagnosticPayload(probeRes, extraSecrets));
          return true;
        }

        const entry = customStore.upsertCustomHarness(
          {
            ...body,
            ...(body.model !== undefined && body.defaultModel === undefined ? { defaultModel: body.model } : {}),
          },
          {
            ...(body.apiKey !== undefined ? { apiKey: body.apiKey } : {}),
            ...(body.clearApiKey ? { clearApiKey: true } : {}),
          },
        );
        let probe = null;
        if (body.testConnection === true && entry.kind !== 'custom-cli') {
          probe = await probeApiProviderFn({
            baseUrl: entry.baseUrl,
            kind: entry.kind,
            apiKey: customStore.getApiKey(entry.id),
            defaultModel: entry.defaultModel,
            allowLocalhost: true,
            allowPrivateNetwork: Boolean(customStore.allowPrivateNetwork),
            allowedPrivateHosts: customStore.allowedPrivateHosts || [],
            fetchImpl,
          });
        }
        const harnesses = await discoverMergedHarnesses();
        const harnessHelp = await buildHarnessHelp({ harnesses });
        sendJson(
          res,
          200,
          sanitizeDiagnosticPayload(
            {
              ok: true,
              message: `已保存 ${entry.label}`,
              entry: {
                ...entry,
                ready: entry.kind === 'custom-cli' ? Boolean(entry.binPath) : probe ? Boolean(probe.ok) : isCustomEntryReady(entry),
              },
              ...(probe ? { probe } : {}),
              harnesses,
              harnessHelp,
              state: customStore.getPublicState(),
            },
            extraSecrets,
          ),
        );
        return true;
      }

      return false;
    } catch (err) {
      const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      const extraSecrets = collectExtraSecrets(customStore);
      sendJson(res, statusCode, {
        ok: false,
        error: redactSensitive(err?.message || '请求处理失败', extraSecrets),
      });
      return true;
    }
  }

  return {
    customStore,
    canHandle: canHandleHarnessRoute,
    discoverMergedHarnesses,
    buildHarnessHelp,
    handle,
  };
}
