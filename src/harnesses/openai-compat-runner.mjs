import { redactSensitive } from '../logger.mjs';
import { extractStructuredFromText } from './structured-output.mjs';
import { validateApiBaseUrl } from './custom-store.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const ANTHROPIC_API_VERSION = '2023-06-01';

const STREAM_UNSUPPORTED_RE =
  /(stream(?:ing)?\s+(?:is\s+)?not\s+supported|unsupported\s+(?:parameter|value)[^.\n]*stream|does\s+not\s+support\s+stream|invalid.*stream)/i;

const QUOTA_ERROR_RE =
  /(rate[_\s-]*limit|too\s+many\s+requests|insufficient[_\s-]*quota|quota\s+exceeded|balance\s+is\s+not\s+enough|余额不足|额度不足|次数已满|限流)/i;

const AUTH_ERROR_RE =
  /(invalid[_\s-]*api[_\s-]*key|incorrect\s+api\s+key|authentication[_\s-]*error|unauthorized|forbidden|permission\s+denied|密钥无效|鉴权失败|未授权)/i;

const PLAN_MODE_SYSTEM_INSTRUCTION = [
  '当前处于只读排查模式，严禁建议直接跳过审核修改文件。',
  '请严格只输出一个 JSON 对象，不要附加多余解释文字，必须包含以下字段：',
  '- summary: 一句话中文问题摘要',
  '- rootCause: 简明根因判断，引用相关文件或符号',
  '- fixPlan: 分步骤修复方案与验证思路',
  '- files: 预计需要修改的相对文件路径数组',
  '- risk: 风险等级，只能是 "low"、"medium" 或 "high"',
].join('\n');

function sanitizeSecretText(message, apiKey) {
  const secrets = [];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    const clean = apiKey.trim();
    secrets.push(clean);
    try {
      const encoded = encodeURIComponent(clean);
      if (encoded !== clean) secrets.push(encoded);
    } catch {
      // Ignore encoding errors.
    }
  }
  let out = redactSensitive(String(message || ''), secrets);
  for (const s of secrets) {
    if (s && out.includes(s)) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

function normalizeOpenAiEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

function normalizeOpenAiModelsEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) {
    return clean.replace(/\/chat\/completions$/i, '/models');
  }
  if (/\/models$/i.test(clean)) return clean;
  return `${clean}/models`;
}

function normalizeAnthropicEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/messages$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function createAbortContext(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;

  const onExternalAbort = () => {
    abortedByCaller = true;
    controller.abort(externalSignal?.reason || new Error('Aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      abortedByCaller = true;
      controller.abort(externalSignal.reason || new Error('Aborted'));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Timeout'));
  }, effectiveTimeout);

  const cleanup = () => {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isAbortedByCaller: () => abortedByCaller || Boolean(externalSignal?.aborted),
    cleanup,
  };
}

function extractApiErrorDetail(rawText, status, apiKey) {
  const text = String(rawText || '').trim();
  if (text) {
    try {
      const parsed = JSON.parse(text);
      const nested =
        parsed?.error?.message ||
        parsed?.message ||
        parsed?.detail ||
        (typeof parsed?.error === 'string' ? parsed.error : '');
      if (nested) {
        return sanitizeSecretText(String(nested).slice(0, 300), apiKey);
      }
    } catch {
      // Plain text body.
    }
    return sanitizeSecretText(text.slice(0, 300), apiKey);
  }
  return `服务端返回状态码 ${status}`;
}

function buildFriendlyHttpError(status, detail, apiKey) {
  const safeDetail = sanitizeSecretText(detail, apiKey);
  if (status === 401 || status === 403 || AUTH_ERROR_RE.test(safeDetail)) {
    return {
      authRequired: true,
      quotaExhausted: false,
      message: `接口密钥验证失败（HTTP ${status}）：${safeDetail}`,
    };
  }
  if (status === 429 || QUOTA_ERROR_RE.test(safeDetail)) {
    return {
      authRequired: false,
      quotaExhausted: true,
      message: `接口请求频率超限或余额不足（HTTP ${status}）：${safeDetail}`,
    };
  }
  return {
    authRequired: false,
    quotaExhausted: false,
    message: `接口请求失败（HTTP ${status}）：${safeDetail}`,
  };
}

function isHiddenOpenAiContentPart(part) {
  if (!part || typeof part !== 'object') return false;
  if (part.thought === true || part.is_thinking === true) return true;
  const type = String(part.type || '').trim().toLowerCase();
  return Boolean(type && (type.includes('thinking') || type.includes('reasoning') || type.includes('thought')));
}

function extractOpenAiJsonText(payload) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const msg = choice?.message || choice?.delta || null;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((part) => !isHiddenOpenAiContentPart(part))
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  if (typeof msg.reasoning_content === 'string') return msg.reasoning_content;
  return '';
}

function extractAnthropicJsonText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.completion === 'string') return payload.completion;
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function safeInvokeStream(onStreamText, delta, accumulated) {
  if (typeof onStreamText !== 'function' || !delta) return;
  try {
    onStreamText(delta, accumulated);
  } catch {
    // Stream callback failure must not abort the main model response.
  }
}

async function consumeSseStream(response, { kind, signal, onStreamText, apiKey }) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const raw = await response.text();
    const parsed = JSON.parse(raw);
    const text = kind === 'anthropic-compatible' ? extractAnthropicJsonText(parsed) : extractOpenAiJsonText(parsed);
    safeInvokeStream(onStreamText, text, text);
    return { text, usage: parsed?.usage || null, streamed: false };
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let accumulated = '';
  let reasoningFallback = '';
  let usage = null;
  let streamError = '';

  const processEventBlock = (block) => {
    const lines = block.split(/\r?\n/);
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n').trim();
    if (!rawData || rawData === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }

    if (parsed?.error) {
      const msg = parsed.error?.message || (typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error));
      streamError = sanitizeSecretText(msg, apiKey);
      return;
    }

    if (kind === 'anthropic-compatible') {
      if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta' && typeof parsed.delta.text === 'string') {
        accumulated += parsed.delta.text;
        safeInvokeStream(onStreamText, parsed.delta.text, accumulated);
      } else if (parsed.type === 'message_delta' && parsed.usage) {
        usage = { ...(usage || {}), ...parsed.usage };
      } else if (parsed.type === 'message_start' && parsed.message?.usage) {
        usage = { ...(usage || {}), ...parsed.message.usage };
      }
      return;
    }

    if (parsed.usage) {
      usage = parsed.usage;
    }
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    const delta = choice?.delta || choice?.message;
    if (delta) {
      let chunk = '';
      if (typeof delta.content === 'string') {
        chunk = delta.content;
      } else if (Array.isArray(delta.content)) {
        chunk = delta.content
          .filter((part) => !isHiddenOpenAiContentPart(part))
          .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
          .join('');
      }
      if (chunk) {
        accumulated += chunk;
        safeInvokeStream(onStreamText, chunk, accumulated);
      } else if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        reasoningFallback += delta.reasoning_content;
      }
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel error.
        }
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || '';
      for (const block of parts) {
        processEventBlock(block);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const block of buffer.split(/\r?\n\r?\n/)) {
        processEventBlock(block);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release error.
    }
  }

  if (streamError && !accumulated) {
    throw new Error(streamError);
  }

  const finalText = accumulated || reasoningFallback;
  if (!accumulated && reasoningFallback) {
    safeInvokeStream(onStreamText, reasoningFallback, reasoningFallback);
  }
  return { text: finalText, usage, streamed: true };
}

function buildMessages({ prompt, systemPrompt, mode, history = [] }) {
  const normalizedMode = String(mode || 'chat').trim().toLowerCase();
  const sysParts = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    sysParts.push(systemPrompt.trim());
  }
  if (normalizedMode === 'plan') {
    sysParts.push(PLAN_MODE_SYSTEM_INSTRUCTION);
  }
  const effectiveSystem = sysParts.join('\n\n');

  const safeHistory = [];
  for (const item of Array.isArray(history) ? history : []) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : '';
    const content = typeof item.content === 'string' ? item.content : '';
    if (role && content) {
      safeHistory.push({ role, content });
    }
  }

  const userMessage = { role: 'user', content: String(prompt ?? '') };
  return {
    effectiveSystem,
    chatMessages: [...safeHistory, userMessage],
  };
}

/**
 * 执行一次 OpenAI 或 Anthropic 兼容接口对话任务。
 * 支持 SSE 流式增量回调、不支持流式时自动回退普通 JSON、Plan 模式结构化解析、AbortSignal 中断与全链路密钥脱敏。
 */
export async function runApiHarnessTask({
  provider = {},
  apiKey = '',
  prompt = '',
  systemPrompt = '',
  history = [],
  mode = 'chat',
  model = '',
  effort = '',
  maxTokens = 4096,
  stream = true,
  signal = null,
  onStreamText = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowLocalhost = true,
  allowPrivateNetwork = false,
  allowedPrivateHosts = [],
  fetchImpl = globalThis.fetch,
} = {}) {
  const startedAt = Date.now();
  const harnessId = String(provider?.id || 'custom-api').trim().toLowerCase();
  const kind = String(provider?.kind || 'openai-compatible').trim().toLowerCase();
  const normalizedMode = String(mode || 'chat').trim().toLowerCase();
  const resolvedModel = String(model || provider?.defaultModel || (Array.isArray(provider?.models) ? provider.models[0] : '') || '').trim();

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      aborted: false,
      harnessId,
      providerKind: kind,
      text: '',
      structured: null,
      nativeSessionId: '',
      resolvedModel,
      resolvedEffort: String(effort || ''),
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: '当前运行环境不支持原生网络请求（需要 Node 22 或更高版本）。',
    };
  }

  if (kind !== 'openai-compatible' && kind !== 'anthropic-compatible') {
    return {
      ok: false,
      aborted: false,
      harnessId,
      providerKind: kind,
      text: '',
      structured: null,
      nativeSessionId: '',
      resolvedModel,
      resolvedEffort: String(effort || ''),
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: '不支持的接口协议类型，请使用 OpenAI 或 Anthropic 兼容协议。',
    };
  }

  const urlCheck = validateApiBaseUrl(provider?.baseUrl || '', {
    allowLocalhost,
    allowPrivateNetwork,
    allowedPrivateHosts,
  });
  if (!urlCheck.ok) {
    return {
      ok: false,
      aborted: false,
      harnessId,
      providerKind: kind,
      text: '',
      structured: null,
      nativeSessionId: '',
      resolvedModel,
      resolvedEffort: String(effort || ''),
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: urlCheck.error,
    };
  }

  if (!resolvedModel) {
    return {
      ok: false,
      aborted: false,
      harnessId,
      providerKind: kind,
      text: '',
      structured: null,
      nativeSessionId: '',
      resolvedModel: '',
      resolvedEffort: String(effort || ''),
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: '请先指定要调用的模型名称。',
    };
  }

  if (signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      harnessId,
      providerKind: kind,
      text: '',
      structured: null,
      nativeSessionId: '',
      resolvedModel,
      resolvedEffort: String(effort || ''),
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: '任务已取消。',
    };
  }

  const endpoint =
    kind === 'anthropic-compatible'
      ? normalizeAnthropicEndpoint(urlCheck.normalizedUrl)
      : normalizeOpenAiEndpoint(urlCheck.normalizedUrl);

  const { effectiveSystem, chatMessages } = buildMessages({
    prompt,
    systemPrompt,
    mode: normalizedMode,
    history,
  });

  const cleanKey = String(apiKey || '').trim();
  const buildHeaders = (wantStream) => {
    const headers = {
      'Content-Type': 'application/json',
      Accept: wantStream ? 'text/event-stream, application/json' : 'application/json',
    };
    if (kind === 'anthropic-compatible') {
      headers['anthropic-version'] = ANTHROPIC_API_VERSION;
      if (cleanKey) headers['x-api-key'] = cleanKey;
    } else {
      if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;
      if (urlCheck.hostname.includes('openrouter.ai')) {
        headers['X-Title'] = 'feishu-ai-assistant';
      }
    }
    return headers;
  };

  const buildBody = (wantStream) => {
    if (kind === 'anthropic-compatible') {
      const payload = {
        model: resolvedModel,
        max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 4096,
        messages: chatMessages,
        stream: Boolean(wantStream),
      };
      if (effectiveSystem) {
        payload.system = effectiveSystem;
      }
      return payload;
    }

    const openAiMessages = effectiveSystem
      ? [{ role: 'system', content: effectiveSystem }, ...chatMessages]
      : chatMessages;
    const payload = {
      model: resolvedModel,
      messages: openAiMessages,
      stream: Boolean(wantStream),
    };
    if (Number.isFinite(maxTokens) && maxTokens > 0) {
      payload.max_tokens = Math.floor(maxTokens);
    }
    return payload;
  };

  const abortCtx = createAbortContext(signal, timeoutMs);
  const executeRequest = async (wantStream) => {
    return fetchImpl(endpoint, {
      method: 'POST',
      headers: buildHeaders(wantStream),
      body: JSON.stringify(buildBody(wantStream)),
      signal: abortCtx.signal,
      redirect: 'error',
    });
  };

  try {
    let wantStream = Boolean(stream && (typeof onStreamText === 'function' || stream === true));
    let fallbackToJson = false;
    let response = await executeRequest(wantStream);

    // 若服务端明确拒绝流式参数，自动回退普通 JSON 请求一次
    if (wantStream && !response.ok && (response.status === 400 || response.status === 406 || response.status === 422 || response.status === 501)) {
      const errText = await response.text().catch(() => '');
      if (STREAM_UNSUPPORTED_RE.test(errText)) {
        wantStream = false;
        fallbackToJson = true;
        response = await executeRequest(false);
      } else {
        const detail = extractApiErrorDetail(errText, response.status, cleanKey);
        const mapped = buildFriendlyHttpError(response.status, detail, cleanKey);
        return {
          ok: false,
          aborted: false,
          harnessId,
          providerKind: kind,
          text: '',
          structured: null,
          nativeSessionId: '',
          resolvedModel,
          resolvedEffort: String(effort || ''),
          quotaExhausted: mapped.quotaExhausted,
          authRequired: mapped.authRequired,
          durationMs: Date.now() - startedAt,
          error: mapped.message,
        };
      }
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const detail = extractApiErrorDetail(errText, response.status, cleanKey);
      const mapped = buildFriendlyHttpError(response.status, detail, cleanKey);
      return {
        ok: false,
        aborted: false,
        harnessId,
        providerKind: kind,
        text: '',
        structured: null,
        nativeSessionId: '',
        resolvedModel,
        resolvedEffort: String(effort || ''),
        quotaExhausted: mapped.quotaExhausted,
        authRequired: mapped.authRequired,
        durationMs: Date.now() - startedAt,
        error: mapped.message,
      };
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    let text = '';
    let usage = null;
    let streamed = false;

    if (wantStream && contentType.includes('text/event-stream')) {
      const res = await consumeSseStream(response, {
        kind,
        signal: abortCtx.signal,
        onStreamText,
        apiKey: cleanKey,
      });
      text = res.text;
      usage = res.usage;
      streamed = res.streamed;
    } else {
      const rawBody = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new Error(`服务端返回了无法解析的内容：${sanitizeSecretText(rawBody.slice(0, 160), cleanKey)}`);
      }
      text = kind === 'anthropic-compatible' ? extractAnthropicJsonText(parsed) : extractOpenAiJsonText(parsed);
      usage = parsed?.usage || null;
      if (wantStream) {
        fallbackToJson = true;
      }
      safeInvokeStream(onStreamText, text, text);
    }

    const structured = normalizedMode === 'plan' ? extractStructuredFromText(text) : null;
    return {
      ok: true,
      aborted: false,
      harnessId,
      providerKind: kind,
      text,
      structured,
      nativeSessionId: '',
      resolvedModel,
      resolvedEffort: String(effort || ''),
      quotaExhausted: false,
      authRequired: false,
      streamed,
      fallbackToJson,
      usage,
      durationMs: Date.now() - startedAt,
      error: '',
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (abortCtx.isAbortedByCaller()) {
      return {
        ok: false,
        aborted: true,
        harnessId,
        providerKind: kind,
        text: '',
        structured: null,
        nativeSessionId: '',
        resolvedModel,
        resolvedEffort: String(effort || ''),
        quotaExhausted: false,
        authRequired: false,
        durationMs,
        error: '任务已取消。',
      };
    }
    if (abortCtx.isTimedOut()) {
      return {
        ok: false,
        aborted: false,
        timedOut: true,
        harnessId,
        providerKind: kind,
        text: '',
        structured: null,
        nativeSessionId: '',
        resolvedModel,
        resolvedEffort: String(effort || ''),
        quotaExhausted: false,
        authRequired: false,
        durationMs,
        error: `接口请求超时（${Math.max(1, Math.round((timeoutMs || DEFAULT_TIMEOUT_MS) / 1000))} 秒），请检查网络或服务状态。`,
      };
    }
    const safeMsg = sanitizeSecretText(err?.message || String(err), cleanKey);
    return {
      ok: false,
      aborted: false,
      harnessId,
      providerKind: kind,
      text: '',
      structured: null,
      nativeSessionId: '',
      resolvedModel,
      resolvedEffort: String(effort || ''),
      quotaExhausted: QUOTA_ERROR_RE.test(safeMsg),
      authRequired: AUTH_ERROR_RE.test(safeMsg),
      durationMs,
      error: `连接接口失败：${safeMsg}`,
    };
  } finally {
    abortCtx.cleanup();
  }
}

/**
 * 快速探测接口连通性与密钥是否有效。
 * OpenAI 兼容接口优先轻量访问 /models，不支持时自动退回最小对话探活；Anthropic 接口发送最小消息探活。
 */
export async function probeApiProvider({
  baseUrl = '',
  kind = 'openai-compatible',
  apiKey = '',
  defaultModel = '',
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  allowLocalhost = true,
  allowPrivateNetwork = false,
  allowedPrivateHosts = [],
  signal = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const startedAt = Date.now();
  const normalizedKind = String(kind || 'openai-compatible').trim().toLowerCase();
  const cleanKey = String(apiKey || '').trim();

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      code: 'fetch_unavailable',
      authRequired: false,
      latencyMs: Date.now() - startedAt,
      availableModels: [],
      error: '当前运行环境不支持网络探测。',
    };
  }

  const urlCheck = validateApiBaseUrl(baseUrl, {
    allowLocalhost,
    allowPrivateNetwork,
    allowedPrivateHosts,
  });
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: urlCheck.code,
      authRequired: false,
      latencyMs: Date.now() - startedAt,
      availableModels: [],
      error: urlCheck.error,
    };
  }

  if (normalizedKind === 'openai-compatible') {
    const abortCtx = createAbortContext(signal, timeoutMs);
    const modelsUrl = normalizeOpenAiModelsEndpoint(urlCheck.normalizedUrl);
    try {
      const headers = { Accept: 'application/json' };
      if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;
      const res = await fetchImpl(modelsUrl, {
        method: 'GET',
        headers,
        signal: abortCtx.signal,
        redirect: 'error',
      });

      if (res.ok) {
        let availableModels = [];
        try {
          const body = await res.json();
          const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
          availableModels = list
            .map((item) => (typeof item === 'string' ? item : String(item?.id || item?.name || '').trim()))
            .filter(Boolean)
            .slice(0, 50);
        } catch {
          // Some compatible proxies return minimal 200 payload.
        }
        return {
          ok: true,
          code: 'ok',
          authRequired: false,
          latencyMs: Date.now() - startedAt,
          availableModels,
          message: availableModels.length > 0 ? `连接成功，已获取到 ${availableModels.length} 个可用模型。` : '连接成功，接口可用。',
          error: '',
        };
      }

      const errText = await res.text().catch(() => '');
      if (res.status === 401 || res.status === 403) {
        const detail = extractApiErrorDetail(errText, res.status, cleanKey);
        return {
          ok: false,
          code: 'auth_failed',
          authRequired: true,
          latencyMs: Date.now() - startedAt,
          availableModels: [],
          error: `接口密钥验证失败：${detail}`,
        };
      }

      // 部分兼容中转不实现 GET /models，若有默认模型则回退一次最小对话探活
      if ((res.status === 404 || res.status === 405 || res.status === 501) && defaultModel) {
        abortCtx.cleanup();
        const chatRes = await runApiHarnessTask({
          provider: { id: 'probe', kind: 'openai-compatible', baseUrl: urlCheck.normalizedUrl, defaultModel },
          apiKey: cleanKey,
          prompt: 'hi',
          model: defaultModel,
          maxTokens: 1,
          stream: false,
          timeoutMs,
          signal,
          allowLocalhost,
          allowPrivateNetwork,
          allowedPrivateHosts,
          fetchImpl,
        });
        return {
          ok: chatRes.ok,
          code: chatRes.ok ? 'ok' : chatRes.authRequired ? 'auth_failed' : 'probe_failed',
          authRequired: Boolean(chatRes.authRequired),
          latencyMs: Date.now() - startedAt,
          availableModels: defaultModel ? [defaultModel] : [],
          message: chatRes.ok ? '连接成功，模型响应正常。' : '',
          error: chatRes.ok ? '' : sanitizeSecretText(chatRes.error, cleanKey),
        };
      }

      const detail = extractApiErrorDetail(errText, res.status, cleanKey);
      return {
        ok: false,
        code: `http_${res.status}`,
        authRequired: AUTH_ERROR_RE.test(detail),
        latencyMs: Date.now() - startedAt,
        availableModels: [],
        error: `连接检查未通过（HTTP ${res.status}）：${detail}`,
      };
    } catch (err) {
      const safeMsg = sanitizeSecretText(err?.message || String(err), cleanKey);
      return {
        ok: false,
        code: abortCtx.isAbortedByCaller() ? 'aborted' : abortCtx.isTimedOut() ? 'timeout' : 'network_error',
        authRequired: false,
        latencyMs: Date.now() - startedAt,
        availableModels: [],
        error: abortCtx.isAbortedByCaller()
          ? '探测已取消。'
          : abortCtx.isTimedOut()
            ? '连接超时，请检查接口地址或网络状态。'
            : `无法连接到接口：${safeMsg}`,
      };
    } finally {
      abortCtx.cleanup();
    }
  }

  if (normalizedKind === 'anthropic-compatible') {
    const modelToProbe = String(defaultModel || 'claude-sonnet-4-20250514').trim();
    const res = await runApiHarnessTask({
      provider: { id: 'probe', kind: 'anthropic-compatible', baseUrl: urlCheck.normalizedUrl, defaultModel: modelToProbe },
      apiKey: cleanKey,
      prompt: 'hi',
      model: modelToProbe,
      maxTokens: 1,
      stream: false,
      timeoutMs,
      signal,
      allowLocalhost,
      allowPrivateNetwork,
      allowedPrivateHosts,
      fetchImpl,
    });
    return {
      ok: res.ok,
      code: res.ok ? 'ok' : res.authRequired ? 'auth_failed' : res.aborted ? 'aborted' : 'probe_failed',
      authRequired: Boolean(res.authRequired),
      latencyMs: Date.now() - startedAt,
      availableModels: res.ok ? [modelToProbe] : [],
      message: res.ok ? '连接成功，Anthropic 兼容接口可用。' : '',
      error: res.ok ? '' : sanitizeSecretText(res.error, cleanKey),
    };
  }

  return {
    ok: false,
    code: 'unsupported_kind',
    authRequired: false,
    latencyMs: Date.now() - startedAt,
    availableModels: [],
    error: '不支持的接口协议类型。',
  };
}
