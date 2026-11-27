/**
 * Copyright (c) 2026 Lark Technologies Pte. Ltd.
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * CardKit v1 streaming single-card state machine adapted from
 * larksuite/openclaw-lark (see LICENSE.openclaw-lark.txt in this directory).
 *
 * Lifecycle phases:
 *   idle -> creating -> streaming -> completed | aborted | terminated | creation_failed
 */

import { redactSensitive } from '../logger.mjs';
import {
  DEFAULT_LONG_CODE_LINE_THRESHOLD,
  DEFAULT_MAX_CHARS_PER_CARD,
  FEISHU_CARD_TABLE_LIMIT,
  buildChunkedFeishuCards,
  sanitizeStreamingMarkdown,
} from './markdown-card-chunker.mjs';

export const STREAMING_ELEMENT_ID = 'streaming_content';
export const TOOL_PANEL_ELEMENT_ID = 'tool_trace_panel';
export const MAX_VISIBLE_TOOL_TRACE_STEPS = 20;

const CLIENT_CARDKIT_DEGRADED = new WeakSet();

const MACHINE_EVENT_PREFIX_RE =
  /^\{\s*"(?:type|subtype|event|thread_id|session_id|turn_id|item|usage|total_cost_usd|duration_ms|is_error|modelUsage|response|result|status)"\s*:/;

const MACHINE_EVENT_KEYS = new Set([
  'type',
  'subtype',
  'event',
  'thread_id',
  'session_id',
  'turn_id',
  'item',
  'usage',
  'total_cost_usd',
  'duration_ms',
  'is_error',
  'modelUsage',
  'response',
  'result',
]);

function isMachineEventJsonLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return false;
  if (MACHINE_EVENT_PREFIX_RE.test(trimmed)) return true;
  if (trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const keys = Object.keys(parsed);
        if (keys.some((k) => MACHINE_EVENT_KEYS.has(k))) {
          return true;
        }
      }
    } catch {
      // Not complete valid JSON; keep if not matching known machine event prefixes.
    }
  }
  return false;
}

export function filterHumanReadableStreamDelta(rawDelta) {
  const text = String(rawDelta ?? '');
  if (!text) return '';

  const trimmedWhole = text.trim();
  if (trimmedWhole.startsWith('{') && trimmedWhole.endsWith('}')) {
    if (isMachineEventJsonLine(trimmedWhole)) {
      return '';
    }
  }

  const tokens = text.split(/(\r?\n)/);
  const kept = [];
  let droppedAny = false;
  for (let i = 0; i < tokens.length; i += 2) {
    const line = tokens[i] ?? '';
    const eol = tokens[i + 1] ?? '';
    if (isMachineEventJsonLine(line)) {
      droppedAny = true;
      continue;
    }
    kept.push(line + eol);
  }
  if (!droppedAny) return text;
  const result = kept.join('');
  return result.trim() ? result : '';
}

export function isClientCardKitDegraded(client) {
  if (!client || (typeof client !== 'object' && typeof client !== 'function')) return false;
  return CLIENT_CARDKIT_DEGRADED.has(client) || Boolean(client._cardKitDegraded);
}

export function markClientCardKitDegraded(client) {
  if (!client || (typeof client !== 'object' && typeof client !== 'function')) return;
  CLIENT_CARDKIT_DEGRADED.add(client);
  try {
    client._cardKitDegraded = true;
  } catch {
    // ignore non-extensible client objects
  }
}

export const CARD_PHASES = Object.freeze({
  idle: 'idle',
  creating: 'creating',
  streaming: 'streaming',
  completed: 'completed',
  aborted: 'aborted',
  terminated: 'terminated',
  creation_failed: 'creation_failed',
});

export const TERMINAL_PHASES = new Set([
  CARD_PHASES.completed,
  CARD_PHASES.aborted,
  CARD_PHASES.terminated,
  CARD_PHASES.creation_failed,
]);

export const PHASE_TRANSITIONS = Object.freeze({
  [CARD_PHASES.idle]: new Set([CARD_PHASES.creating, CARD_PHASES.aborted, CARD_PHASES.terminated]),
  [CARD_PHASES.creating]: new Set([
    CARD_PHASES.streaming,
    CARD_PHASES.creation_failed,
    CARD_PHASES.aborted,
    CARD_PHASES.terminated,
  ]),
  [CARD_PHASES.streaming]: new Set([
    CARD_PHASES.completed,
    CARD_PHASES.aborted,
    CARD_PHASES.terminated,
  ]),
  [CARD_PHASES.completed]: new Set(),
  [CARD_PHASES.aborted]: new Set(),
  [CARD_PHASES.terminated]: new Set(),
  [CARD_PHASES.creation_failed]: new Set(),
});

export const THROTTLE_DEFAULTS = Object.freeze({
  CARDKIT_MS: 120,
  PATCH_MS: 1500,
});

export const CARD_ERROR = Object.freeze({
  RATE_LIMITED: 230020,
  CARD_CONTENT_FAILED: 230099,
  PERMISSION_DENIED: 99991672,
  CARD_NOT_FOUND: 200740,
  CARD_EXPIRED: 200750,
  ELEMENT_LIMIT_SUB_ERROR: 11310,
});

export class CardKitApiError extends Error {
  constructor({ api, code, msg = '', context = '' }) {
    super(`cardkit ${api} FAILED: code=${code}, msg=${msg}${context ? `, ${context}` : ''}`);
    this.name = 'CardKitApiError';
    this.api = api;
    this.code = code;
    this.msg = msg;
  }
}

export function extractLarkApiCode(err) {
  if (!err || typeof err !== 'object') return undefined;
  const candidates = [
    err.code,
    err.response?.data?.code,
    err.data?.code,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string' && /^\d+$/.test(c.trim())) return Number(c.trim());
  }
  return undefined;
}

export function extractSubCode(msg) {
  const match = /ErrCode:\s*(\d+)/.exec(String(msg || ''));
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isFinite(code) ? code : null;
}

export function parseCardApiError(err) {
  if (!err || typeof err !== 'object') return null;
  const code = extractLarkApiCode(err);
  const httpStatus = Number(err.status ?? err.statusCode ?? err.response?.status ?? 0) || null;
  let errMsg = '';
  if (typeof err.msg === 'string') {
    errMsg = err.msg;
  } else if (typeof err.response?.data?.msg === 'string') {
    errMsg = err.response.data.msg;
  } else if (typeof err.message === 'string') {
    errMsg = err.message;
  }

  if (code === undefined && !httpStatus && !errMsg) return null;
  return {
    code: code ?? null,
    httpStatus,
    subCode: extractSubCode(errMsg),
    errMsg,
  };
}

export function isCardRateLimitError(err) {
  const parsed = parseCardApiError(err);
  if (!parsed) return false;
  return (
    parsed.code === CARD_ERROR.RATE_LIMITED ||
    parsed.httpStatus === 429 ||
    /rate\s*limit|too\s*many\s*requests|frequency\s*limit|频控/i.test(parsed.errMsg)
  );
}

export function isCardTableLimitError(err) {
  const parsed = parseCardApiError(err);
  if (!parsed) return false;
  return (
    parsed.code === CARD_ERROR.CARD_CONTENT_FAILED &&
    parsed.subCode === CARD_ERROR.ELEMENT_LIMIT_SUB_ERROR &&
    /table number over limit/i.test(parsed.errMsg)
  );
}

export function isCardKitUnsupportedError(err) {
  const parsed = parseCardApiError(err);
  if (!parsed) return false;
  if (parsed.httpStatus === 404 || parsed.httpStatus === 403 || parsed.httpStatus === 501) {
    return true;
  }
  if (
    parsed.code === CARD_ERROR.PERMISSION_DENIED ||
    parsed.code === CARD_ERROR.CARD_NOT_FOUND ||
    parsed.code === CARD_ERROR.CARD_EXPIRED
  ) {
    return true;
  }
  return /cardkit.*not\s*(supported|found|available)|permission|no\s*scope|unsupported/i.test(
    parsed.errMsg,
  );
}

/**
 * Pure scheduling primitive adapted from larksuite/openclaw-lark FlushController.
 * Manages timer-based throttling, mutex-guarded flushing, and reflush-on-conflict.
 */
export class FlushController {
  constructor(doFlush, clock = {}) {
    this._doFlush = doFlush;
    this._now = typeof clock.now === 'function' ? clock.now : () => Date.now();
    this._setTimeout = typeof clock.setTimeout === 'function' ? clock.setTimeout : setTimeout;
    this._clearTimeout = typeof clock.clearTimeout === 'function' ? clock.clearTimeout : clearTimeout;

    this._flushInProgress = false;
    this._flushResolvers = [];
    this._needsReflush = false;
    this._pendingFlushTimer = null;
    this._lastUpdateTime = 0;
    this._isCompleted = false;
    this._ready = false;
    this._lastThrottleMs = THROTTLE_DEFAULTS.CARDKIT_MS;
  }

  cardMessageReady() {
    return this._ready;
  }

  setCardMessageReady(ready) {
    this._ready = Boolean(ready);
    if (this._ready && this._lastUpdateTime === 0) {
      this._lastUpdateTime = 0;
    }
  }

  complete() {
    this._isCompleted = true;
    this.cancelPendingFlush();
  }

  cancelPendingFlush() {
    if (this._pendingFlushTimer != null) {
      this._clearTimeout(this._pendingFlushTimer);
      this._pendingFlushTimer = null;
    }
  }

  waitForFlush() {
    if (!this._flushInProgress) return Promise.resolve();
    return new Promise((resolve) => this._flushResolvers.push(resolve));
  }

  async flush() {
    if (!this._ready || this._isCompleted) return;
    if (this._flushInProgress) {
      this._needsReflush = true;
      return;
    }

    this._flushInProgress = true;
    this._needsReflush = false;
    this._lastUpdateTime = this._now();

    try {
      await this._doFlush();
      this._lastUpdateTime = this._now();
    } finally {
      this._flushInProgress = false;
      const resolvers = this._flushResolvers;
      this._flushResolvers = [];
      for (const resolve of resolvers) resolve();

      if (this._needsReflush && !this._isCompleted && this._pendingFlushTimer == null) {
        this._needsReflush = false;
        const delay = Math.max(0, this._lastThrottleMs);
        this._pendingFlushTimer = this._setTimeout(() => {
          this._pendingFlushTimer = null;
          void this.flush();
        }, delay);
      }
    }
  }

  async throttledUpdate(throttleMs) {
    if (!this._ready || this._isCompleted) return;
    this._lastThrottleMs = Math.max(0, Number(throttleMs) || 0);

    const now = this._now();
    const elapsed = this._lastUpdateTime === 0 ? Infinity : now - this._lastUpdateTime;

    if (elapsed >= this._lastThrottleMs) {
      this.cancelPendingFlush();
      await this.flush();
    } else if (this._pendingFlushTimer == null) {
      const delay = Math.max(1, this._lastThrottleMs - elapsed);
      this._pendingFlushTimer = this._setTimeout(() => {
        this._pendingFlushTimer = null;
        void this.flush();
      }, delay);
    }
  }
}

/**
 * 回复卡的卡头：标题是「谁在回答」，右侧一个小标签交代此刻的状态。
 * 打字中挂浅蓝「回答中」；答完标签消失，卡头回归安静；没答完挂红「没答完」，被叫停挂灰「已停止」。
 * 状态的变化只发生在这枚小标签上，正文位置纹丝不动，不抖不跳。
 */
const REPLY_STATE_TAGS = Object.freeze({
  streaming: Object.freeze({ text: '回答中', color: 'blue' }),
  error: Object.freeze({ text: '没答完', color: 'red' }),
  aborted: Object.freeze({ text: '已停止', color: 'neutral' }),
});

export function buildReplyHeader({ title = '', template = 'blue', state = '' } = {}) {
  const header = {
    template,
    title: {
      tag: 'plain_text',
      content: String(title || '').slice(0, 180),
    },
  };
  const stateTag = REPLY_STATE_TAGS[state];
  if (stateTag) {
    header.text_tag_list = [
      { tag: 'text_tag', text: { tag: 'plain_text', content: stateTag.text }, color: stateTag.color },
    ];
  }
  return header;
}

const READ_LIKE_TOOL_RE = /^(read|view|open|cat|grep|search|glob|find|list|读取|查看|搜索)/i;

function clipTraceText(text, max) {
  const chars = Array.from(String(text || '').trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

function formatStepDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/**
 * 折叠栏标题只说一句结论：正在做什么，或一共做了几步。
 * 右侧箭头本身就说明可以展开，标题里不再重复「点击展开」。
 */
function summarizeToolTraceTitle(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) return '执行过程';

  const count = list.length;
  const running = list.find((s) => s.status === 'running');
  if (running) {
    const label = clipTraceText(running.detail ? `${running.name} ${running.detail}` : running.name, 36);
    return `正在执行 ${label}（第 ${count} 步）`;
  }

  const failed = list.filter((s) => s.status === 'error').length;
  const failedNote = failed > 0 ? ` · ${failed} 步没成功` : '';
  if (list.every((s) => READ_LIKE_TOOL_RE.test(s.name || ''))) {
    return `已读取/检索 ${count} 项${failedNote}`;
  }
  return `已完成 ${count} 个步骤${failedNote}`;
}

/**
 * 展开后的过程清单：一步一行，名字加粗，细节放进行内代码，
 * 只有「进行中 / 没成功 / 耗时」这类有信息量的尾注才出现。
 */
function formatToolTraceBody(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) return '还没有执行任何步骤。';

  const omitted = Math.max(0, list.length - MAX_VISIBLE_TOOL_TRACE_STEPS);
  const visible = omitted > 0 ? list.slice(-MAX_VISIBLE_TOOL_TRACE_STEPS) : list;
  const lines = [];
  if (omitted > 0) {
    lines.push(`已合并较早的 ${omitted} 个步骤，以下展示最近 ${visible.length} 步：`);
  }

  for (let idx = 0; idx < visible.length; idx += 1) {
    const step = visible[idx];
    const displayIndex = omitted + idx + 1;
    let line = `${displayIndex}. **${step.name || '步骤'}**`;
    if (step.detail) {
      line += ` \`${clipTraceText(step.detail, 120).replace(/`/g, "'")}\``;
    }
    const notes = [];
    if (step.status === 'running') notes.push('进行中');
    if (step.status === 'error') notes.push('没成功');
    const dur = formatStepDuration(step.durationMs);
    if (dur) notes.push(dur);
    lines.push(notes.length > 0 ? `${line} · ${notes.join(' · ')}` : line);
  }

  return lines.join('\n');
}

/**
 * Build the collapsed-by-default top tool trace panel (`expanded: false`).
 * Unneeded noise stays folded out of the way while the main answer streams cleanly.
 */
export function buildToolTraceCollapsiblePanel(steps = []) {
  return {
    tag: 'collapsible_panel',
    element_id: TOOL_PANEL_ELEMENT_ID,
    expanded: false,
    header: {
      title: {
        tag: 'plain_text',
        content: summarizeToolTraceTitle(steps),
        text_color: 'grey',
        text_size: 'notation',
      },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        color: 'grey',
        size: '16px 16px',
      },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: {
      color: 'grey-300',
      corner_radius: '8px',
    },
    vertical_spacing: '6px',
    padding: '10px 12px 10px 12px',
    elements: [
      {
        tag: 'markdown',
        content: formatToolTraceBody(steps),
        text_size: 'notation',
      },
    ],
  };
}

function assertCardKitOk(resp, api, context = '') {
  if (!resp || typeof resp !== 'object') return resp;
  const code = resp.code;
  if (typeof code === 'number' && code !== 0) {
    throw new CardKitApiError({
      api,
      code,
      msg: String(resp.msg || ''),
      context,
    });
  }
  return resp;
}

function getImMessageApi(client) {
  return client?.im?.v1?.message || client?.im?.message || null;
}

function hasCardKitApi(client) {
  if (!client || typeof client !== 'object') return false;
  const hasNative =
    typeof client.cardkit?.v1?.card?.create === 'function' &&
    typeof client.cardkit?.v1?.cardElement?.content === 'function';
  return hasNative || typeof client.request === 'function';
}

async function apiCreateCardEntity(client, cardJson) {
  const data = {
    type: 'card_json',
    data: JSON.stringify(cardJson),
  };

  let resp;
  if (typeof client?.cardkit?.v1?.card?.create === 'function') {
    resp = await client.cardkit.v1.card.create({ data });
  } else if (typeof client?.request === 'function') {
    resp = await client.request({
      method: 'POST',
      url: '/open-apis/cardkit/v1/cards',
      data,
    });
  } else {
    throw Object.assign(new Error('CardKit API is not available on client'), { status: 501 });
  }

  assertCardKitOk(resp, 'card.create');
  const cardId = resp?.data?.card_id ?? resp?.card_id ?? null;
  if (!cardId) {
    throw new CardKitApiError({
      api: 'card.create',
      code: -1,
      msg: 'Missing card_id in CardKit response',
    });
  }
  return String(cardId);
}

async function apiStreamElementContent(client, { cardId, elementId, content, sequence }) {
  const data = { content, sequence };
  const path = { card_id: cardId, element_id: elementId };
  let resp;
  if (typeof client?.cardkit?.v1?.cardElement?.content === 'function') {
    resp = await client.cardkit.v1.cardElement.content({ path, data });
  } else if (typeof client?.request === 'function') {
    resp = await client.request({
      method: 'PUT',
      url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`,
      data,
    });
  } else {
    throw Object.assign(new Error('CardKit cardElement.content is not available'), { status: 501 });
  }
  assertCardKitOk(resp, 'cardElement.content', `seq=${sequence}`);
}

async function apiUpdateCardElement(client, { cardId, elementId, element, sequence }) {
  const data = {
    element: JSON.stringify(element),
    sequence,
  };
  const path = { card_id: cardId, element_id: elementId };
  let resp;
  if (typeof client?.cardkit?.v1?.cardElement?.update === 'function') {
    resp = await client.cardkit.v1.cardElement.update({ path, data });
  } else if (typeof client?.request === 'function') {
    resp = await client.request({
      method: 'PUT',
      url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}`,
      data,
    });
  } else {
    return false;
  }
  assertCardKitOk(resp, 'cardElement.update', `seq=${sequence}`);
  return true;
}

async function apiSetCardStreamingMode(client, { cardId, streamingMode, sequence }) {
  const data = {
    settings: JSON.stringify({
      config: {
        streaming_mode: Boolean(streamingMode),
      },
    }),
    sequence,
  };
  const path = { card_id: cardId };
  let resp;
  if (typeof client?.cardkit?.v1?.card?.settings === 'function') {
    resp = await client.cardkit.v1.card.settings({ path, data });
  } else if (typeof client?.request === 'function') {
    resp = await client.request({
      method: 'PATCH',
      url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`,
      data,
    });
  } else {
    throw Object.assign(new Error('CardKit card.settings is not available'), { status: 501 });
  }
  assertCardKitOk(resp, 'card.settings', `seq=${sequence}, streaming_mode=${streamingMode}`);
}

async function apiUpdateCardEntity(client, { cardId, card, sequence }) {
  const data = {
    card: {
      type: 'card_json',
      data: JSON.stringify(card),
    },
    sequence,
  };
  const path = { card_id: cardId };
  let resp;
  if (typeof client?.cardkit?.v1?.card?.update === 'function') {
    resp = await client.cardkit.v1.card.update({ path, data });
  } else if (typeof client?.request === 'function') {
    resp = await client.request({
      method: 'PUT',
      url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`,
      data,
    });
  } else {
    throw Object.assign(new Error('CardKit card.update is not available'), { status: 501 });
  }
  assertCardKitOk(resp, 'card.update', `seq=${sequence}`);
}

async function apiSendInteractiveMessage(client, { chatId, replyToMessageId, replyInThread, contentObj }) {
  const imMsg = getImMessageApi(client);
  const content = JSON.stringify(contentObj);
  let resp;

  if (replyToMessageId && typeof imMsg?.reply === 'function') {
    resp = await imMsg.reply({
      path: { message_id: replyToMessageId },
      data: {
        msg_type: 'interactive',
        content,
        ...(replyInThread ? { reply_in_thread: true } : {}),
      },
    });
  } else if (typeof imMsg?.create === 'function') {
    resp = await imMsg.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content,
      },
    });
  } else {
    throw new Error('Feishu IM message API (create/reply) is not available on client');
  }

  assertCardKitOk(resp, replyToMessageId ? 'im.message.reply' : 'im.message.create');
  const messageId = resp?.data?.message_id ?? resp?.message_id ?? '';
  if (!messageId) {
    throw new Error('Feishu IM send interactive card returned empty message_id');
  }
  return String(messageId);
}

async function apiPatchInteractiveMessage(client, { messageId, card }) {
  const imMsg = getImMessageApi(client);
  if (typeof imMsg?.patch !== 'function') {
    throw new Error('Feishu im.message.patch API is not available on client');
  }
  const resp = await imMsg.patch({
    path: { message_id: messageId },
    data: {
      content: JSON.stringify(card),
    },
  });
  assertCardKitOk(resp, 'im.message.patch');
}

export class CardKitStreamingSession {
  constructor(options = {}) {
    if (!options.client) {
      throw new Error('createStreamingReplySession requires options.client');
    }
    if (!options.chatId && !options.replyToMessageId) {
      throw new Error('createStreamingReplySession requires chatId or replyToMessageId');
    }

    this.client = options.client;
    this.chatId = String(options.chatId || '');
    this.replyToMessageId = options.replyToMessageId ? String(options.replyToMessageId) : '';
    this.replyInThread = Boolean(options.replyInThread);
    this.title = String(options.title || '').trim();
    this.template = String(options.template || 'blue');
    this.logger = options.logger || { info() {}, warn() {}, error() {}, debug() {} };

    this.throttleMs = Math.max(0, Number.isFinite(options.throttleMs) ? options.throttleMs : THROTTLE_DEFAULTS.CARDKIT_MS);
    this.patchThrottleMs = Math.max(
      0,
      Number.isFinite(options.patchThrottleMs) ? options.patchThrottleMs : THROTTLE_DEFAULTS.PATCH_MS,
    );
    this.maxCharsPerCard = Math.max(
      200,
      Number.isFinite(options.maxCharsPerCard) ? options.maxCharsPerCard : DEFAULT_MAX_CHARS_PER_CARD,
    );
    this.tableLimit = Math.max(
      0,
      Number.isFinite(options.tableLimit) ? options.tableLimit : FEISHU_CARD_TABLE_LIMIT,
    );
    this.longCodeLineThreshold = Math.max(
      1,
      Number.isFinite(options.longCodeLineThreshold)
        ? options.longCodeLineThreshold
        : DEFAULT_LONG_CODE_LINE_THRESHOLD,
    );
    this.showToolTrace = options.showToolTrace !== false;
    this.enableCardKit = options.enableCardKit !== false;

    // Explicit state machine
    this._phase = CARD_PHASES.idle;
    this._terminalReason = null;
    this._createEpoch = 0;
    this._cardCreationPromise = null;

    // Transport state: 'cardkit' | 'im_patch' | 'final_only'
    this._transport = 'cardkit';
    this._cardKitCardId = null;
    this._originalCardKitCardId = null;
    this._cardKitSequence = 0;
    this._cardMessageId = null;
    this._continuationMessageIds = [];
    this._hasToolPanelInCard = false;
    this._rateLimited = false;

    // Accumulated content state (prevents duplicate re-appends and segment loss)
    this._accumulatedText = '';
    this._lastSnapshotText = '';
    this._needsSegmentBreak = false;
    this._lastFlushedText = '';
    this._lastFlushedToolSig = '';
    this._toolSteps = [];
    this._metrics = {
      cardCreates: 0,
      streamUpdates: 0,
      patchUpdates: 0,
      continuationCards: 0,
      fallbacksToPatch: 0,
      rateLimitHits: 0,
    };

    this._flush = new FlushController(() => this._performFlush(), options.clock);
  }

  get phase() {
    return this._phase;
  }

  get transport() {
    return this._transport;
  }

  get cardId() {
    return this._cardKitCardId || this._originalCardKitCardId;
  }

  get messageId() {
    return this._cardMessageId;
  }

  get sequence() {
    return this._cardKitSequence;
  }

  get isTerminal() {
    return TERMINAL_PHASES.has(this._phase);
  }

  get accumulatedText() {
    return this._accumulatedText;
  }

  getMetrics() {
    return {
      ...this._metrics,
      phase: this._phase,
      transport: this._transport,
      cardId: this.cardId,
      messageId: this._cardMessageId,
      continuationMessageIds: [...this._continuationMessageIds],
      sequence: this._cardKitSequence,
      toolStepCount: this._toolSteps.length,
      rateLimited: this._rateLimited,
    };
  }

  _transition(to, source, reason = null) {
    const from = this._phase;
    if (from === to) return false;
    const allowed = PHASE_TRANSITIONS[from];
    if (!allowed || !allowed.has(to)) {
      this.logger.warn('CardKitStreamingSession phase transition rejected', { from, to, source });
      return false;
    }
    this._phase = to;
    if (TERMINAL_PHASES.has(to)) {
      this._terminalReason = reason;
      this._createEpoch += 1;
      this._flush.complete();
    }
    return true;
  }

  _nextSequence() {
    this._cardKitSequence += 1;
    return this._cardKitSequence;
  }

  _buildInitialStreamingCard({ includeToolPanel, initialText = '' }) {
    const elements = [];
    if (includeToolPanel) {
      elements.push(buildToolTraceCollapsiblePanel(this._toolSteps));
    }
    elements.push({
      tag: 'markdown',
      element_id: STREAMING_ELEMENT_ID,
      content: initialText,
      text_align: 'left',
      text_size: 'normal_v2',
    });

    const card = {
      schema: '2.0',
      config: {
        update_multi: true,
        wide_screen_mode: true,
        streaming_mode: true,
        summary: { content: this.title ? `${this.title.slice(0, 40)}：正在回答…` : '正在回答…' },
        streaming_config: {
          print_frequency_ms: { default: 70, android: 70, ios: 70, pc: 70 },
          print_step: { default: 1, android: 1, ios: 1, pc: 1 },
          print_strategy: 'fast',
        },
      },
      body: {
        direction: 'vertical',
        vertical_spacing: 'medium',
        elements,
      },
    };

    if (this.title) {
      card.header = buildReplyHeader({ title: this.title, template: this.template, state: 'streaming' });
    }

    return redactSensitive(card);
  }

  _buildPatchStreamingCard(safeDisplayText) {
    const elements = [];
    if (this.showToolTrace && this._toolSteps.length > 0) {
      elements.push(buildToolTraceCollapsiblePanel(this._toolSteps));
    }
    elements.push({
      tag: 'markdown',
      element_id: STREAMING_ELEMENT_ID,
      content: safeDisplayText || '思考中…',
    });

    const card = {
      schema: '2.0',
      config: {
        update_multi: true,
        wide_screen_mode: true,
      },
      body: {
        direction: 'vertical',
        vertical_spacing: 'medium',
        elements,
      },
    };

    if (this.title) {
      card.header = buildReplyHeader({ title: this.title, template: this.template, state: 'streaming' });
    }

    return redactSensitive(card);
  }

  async ensureCardCreated() {
    if (this.isTerminal) return false;
    if (this._cardMessageId) return true;
    if (this._cardCreationPromise) {
      await this._cardCreationPromise;
      return Boolean(this._cardMessageId) && !this.isTerminal;
    }

    const epoch = this._createEpoch;
    if (!this._transition(CARD_PHASES.creating, 'ensureCardCreated')) {
      return false;
    }

    this._cardCreationPromise = (async () => {
      const includeToolPanel = this.showToolTrace && this._toolSteps.length > 0;
      const canUseCardKit =
        this.enableCardKit && hasCardKitApi(this.client) && !isClientCardKitDegraded(this.client);

      if (canUseCardKit) {
        try {
          const initialCard = this._buildInitialStreamingCard({
            includeToolPanel,
            initialText: '',
          });
          const cardId = await apiCreateCardEntity(this.client, initialCard);
          if (epoch !== this._createEpoch) return;

          const messageId = await apiSendInteractiveMessage(this.client, {
            chatId: this.chatId,
            replyToMessageId: this.replyToMessageId,
            replyInThread: this.replyInThread,
            contentObj: {
              type: 'card',
              data: { card_id: cardId },
            },
          });
          if (epoch !== this._createEpoch) return;

          this._transport = 'cardkit';
          this._cardKitCardId = cardId;
          this._originalCardKitCardId = cardId;
          this._cardMessageId = messageId;
          this._hasToolPanelInCard = includeToolPanel;
          this._metrics.cardCreates += 1;
          this._flush.setCardMessageReady(true);
          this._transition(CARD_PHASES.streaming, 'ensureCardCreated.cardkit');
          return;
        } catch (err) {
          if (epoch !== this._createEpoch) return;
          if (isCardRateLimitError(err)) {
            this._rateLimited = true;
            this._metrics.rateLimitHits += 1;
          }
          const parsedErr = parseCardApiError(err);
          if (parsedErr?.code === CARD_ERROR.PERMISSION_DENIED || parsedErr?.httpStatus === 403) {
            markClientCardKitDegraded(this.client);
          }
          this._metrics.fallbacksToPatch += 1;
          this.logger.warn('CardKit 建卡失败，自动无感回退到 im.message.patch 节流刷卡', {
            error: redactSensitive(err?.message || String(err)),
            unsupported: isCardKitUnsupportedError(err),
            rateLimited: isCardRateLimitError(err),
          });
          this._cardKitCardId = null;
          this._originalCardKitCardId = null;
        }
      } else {
        this._metrics.fallbacksToPatch += 1;
      }

      // Seamless fallback: send a single regular Card 2.0 message and update via im.message.patch
      try {
        const preview = sanitizeStreamingMarkdown(redactSensitive(this._accumulatedText), {
          maxChars: this.maxCharsPerCard,
          tableLimit: this.tableLimit,
        });
        const fallbackCard = this._buildPatchStreamingCard(preview);
        const messageId = await apiSendInteractiveMessage(this.client, {
          chatId: this.chatId,
          replyToMessageId: this.replyToMessageId,
          replyInThread: this.replyInThread,
          contentObj: fallbackCard,
        });
        if (epoch !== this._createEpoch) return;

        this._transport = 'im_patch';
        this._cardMessageId = messageId;
        this._hasToolPanelInCard = this.showToolTrace && this._toolSteps.length > 0;
        this._lastFlushedText = preview;
        this._metrics.cardCreates += 1;
        this._flush.setCardMessageReady(true);
        this._transition(CARD_PHASES.streaming, 'ensureCardCreated.imPatchFallback');
      } catch (fallbackErr) {
        if (epoch !== this._createEpoch) return;
        this.logger.error('流式卡片与回退卡片均创建失败', {
          error: redactSensitive(fallbackErr?.message || String(fallbackErr)),
        });
        this._transition(CARD_PHASES.creation_failed, 'ensureCardCreated.failed', 'creation_failed');
      }
    })();

    try {
      await this._cardCreationPromise;
    } finally {
      this._cardCreationPromise = null;
    }

    return Boolean(this._cardMessageId) && !this.isTerminal;
  }

  /**
   * Append an incremental text delta (e.g. from stream-json partial token events).
   * Preserves paragraph boundaries across interleaved tool invocations.
   */
  async appendDelta(delta) {
    if (this.isTerminal) return;
    const chunk = String(delta ?? '');
    if (!chunk) return;

    if (this._needsSegmentBreak && this._accumulatedText) {
      if (!this._accumulatedText.endsWith('\n\n') && !chunk.startsWith('\n')) {
        this._accumulatedText += this._accumulatedText.endsWith('\n') ? '\n' : '\n\n';
      }
      this._needsSegmentBreak = false;
    }

    this._accumulatedText += chunk;
    await this._ensureAndScheduleUpdate();
  }

  /**
   * Safe compatibility entry for callers streaming raw CLI stdout chunks.
   * Filters out raw JSON/JSONL machine event lines and never throws uncaught errors.
   */
  async pushDelta(delta) {
    try {
      if (this.isTerminal) return;
      const filtered = filterHumanReadableStreamDelta(delta);
      if (!filtered) return;
      await this.appendDelta(filtered);
    } catch (err) {
      this.logger.warn('pushDelta 处理流式增量异常，已安全忽略', {
        error: redactSensitive(err?.message || String(err)),
      });
    }
  }

  /**
   * Push a cumulative partial snapshot from runners that emit full-so-far strings.
   * Deduplicates repeated prefixes so tool invocations never duplicate previous text.
   */
  async pushTextSnapshot(snapshot) {
    if (this.isTerminal) return;
    const incoming = String(snapshot ?? '');
    if (!incoming) return;

    if (incoming === this._lastSnapshotText) return;

    let delta = '';
    if (this._lastSnapshotText && incoming.startsWith(this._lastSnapshotText)) {
      delta = incoming.slice(this._lastSnapshotText.length);
    } else if (this._accumulatedText && incoming.startsWith(this._accumulatedText)) {
      delta = incoming.slice(this._accumulatedText.length);
    } else if (!this._accumulatedText) {
      delta = incoming;
    } else if (this._accumulatedText.endsWith(incoming)) {
      this._lastSnapshotText = incoming;
      return;
    } else {
      this._needsSegmentBreak = true;
      delta = incoming;
    }

    this._lastSnapshotText = incoming;
    if (delta) {
      await this.appendDelta(delta);
    }
  }

  /**
   * Record or update a tool execution step inside the top collapsed trace panel.
   * Never creates a separate card.
   */
  async pushToolEvent(step) {
    if (this.isTerminal || !step) return;
    const normalized = {
      id: step.id ? String(step.id) : `tool_${this._toolSteps.length + 1}`,
      name: redactSensitive(String(step.name || 'tool').trim()),
      detail: step.detail ? redactSensitive(String(step.detail).trim()) : '',
      status: ['running', 'done', 'error'].includes(step.status) ? step.status : 'done',
      durationMs: Number.isFinite(step.durationMs) ? step.durationMs : undefined,
    };

    const existingIdx = this._toolSteps.findIndex((s) => s.id === normalized.id);
    if (existingIdx >= 0) {
      this._toolSteps[existingIdx] = { ...this._toolSteps[existingIdx], ...normalized };
    } else {
      this._toolSteps.push(normalized);
    }

    // Preserve separation between pre-tool prose and post-tool prose (cc-connect#2271 guard).
    if (this._accumulatedText.trim()) {
      this._needsSegmentBreak = true;
    }

    if (!this.showToolTrace) return;
    await this._ensureAndScheduleUpdate();
  }

  async _ensureAndScheduleUpdate() {
    const ready = await this.ensureCardCreated();
    if (!ready || this.isTerminal) return;
    if (this._transport === 'final_only') return;

    const interval = this._transport === 'cardkit' ? this.throttleMs : this.patchThrottleMs;
    await this._flush.throttledUpdate(interval);
  }

  _toolSignature() {
    return this._toolSteps.map((s) => `${s.id}:${s.status}:${s.detail}:${s.durationMs || 0}`).join('|');
  }

  async _performFlush() {
    if (this.isTerminal || !this._cardMessageId) return;
    if (this._transport === 'final_only') return;

    const redactedText = redactSensitive(this._accumulatedText);
    const safeDisplay = sanitizeStreamingMarkdown(redactedText, {
      maxChars: this.maxCharsPerCard,
      tableLimit: this.tableLimit,
    });
    const toolSig = this._toolSignature();
    const textChanged = safeDisplay !== this._lastFlushedText;
    const toolChanged = this.showToolTrace && this._toolSteps.length > 0 && toolSig !== this._lastFlushedToolSig;

    if (!textChanged && !toolChanged) return;

    if (this._transport === 'cardkit' && this._cardKitCardId) {
      try {
        if (toolChanged && this._hasToolPanelInCard) {
          const panel = redactSensitive(buildToolTraceCollapsiblePanel(this._toolSteps));
          const updated = await apiUpdateCardElement(this.client, {
            cardId: this._cardKitCardId,
            elementId: TOOL_PANEL_ELEMENT_ID,
            element: panel,
            sequence: this._nextSequence(),
          });
          if (updated) {
            this._lastFlushedToolSig = toolSig;
          }
        }

        if (textChanged && safeDisplay) {
          await apiStreamElementContent(this.client, {
            cardId: this._cardKitCardId,
            elementId: STREAMING_ELEMENT_ID,
            content: safeDisplay,
            sequence: this._nextSequence(),
          });
          this._lastFlushedText = safeDisplay;
          this._metrics.streamUpdates += 1;
        }
        return;
      } catch (err) {
        const rateLimited = isCardRateLimitError(err);
        const tableLimited = isCardTableLimitError(err);
        if (rateLimited) {
          this._rateLimited = true;
          this._metrics.rateLimitHits += 1;
        }

        this.logger.warn('CardKit 流式更新失败，触发降级保护', {
          error: redactSensitive(err?.message || String(err)),
          rateLimited,
          tableLimited,
          sequence: this._cardKitSequence,
        });

        // Disable high-frequency CardKit streaming immediately to preserve quota.
        this._cardKitCardId = null;

        if (tableLimited) {
          // Wait for finalize() which uses AST chunker to safely rewrite 4th+ tables.
          this._transport = 'final_only';
          return;
        }

        // Attempt seamless fallback to throttled im.message.patch on the same card.
        this._transport = 'im_patch';
        this._metrics.fallbacksToPatch += 1;

        if (rateLimited) {
          // Under rate limit, do not immediately hammer im.message.patch in the same tick;
          // subsequent throttled updates (at patchThrottleMs) or finalize() will land cleanly.
          return;
        }
      }
    }

    if (this._transport === 'im_patch') {
      try {
        const card = this._buildPatchStreamingCard(safeDisplay);
        await apiPatchInteractiveMessage(this.client, {
          messageId: this._cardMessageId,
          card,
        });
        this._lastFlushedText = safeDisplay;
        this._lastFlushedToolSig = toolSig;
        this._metrics.patchUpdates += 1;
      } catch (patchErr) {
        if (isCardRateLimitError(patchErr)) {
          this._rateLimited = true;
          this._metrics.rateLimitHits += 1;
        }
        // Circuit-break intermediate updates so final delivery never loses quota.
        this._transport = 'final_only';
        this.logger.warn('im.message.patch 中间帧更新失败，熔断中间帧并保留终态落卡', {
          error: redactSensitive(patchErr?.message || String(patchErr)),
        });
      }
    }
  }

  /**
   * Finalize the reply: flush pending work, close CardKit streaming_mode,
   * render final AST-chunked Card 2.0 (with collapsed long code blocks,
   * collapsed tool trace panel, and <= 3 tables per card), and send continuation
   * cards `(2/N)` only when content exceeds a single card's safe limit.
   */
  async finalize(finalText, options = {}) {
    if (this.isTerminal) {
      return this.getMetrics();
    }

    if (typeof finalText === 'string' && finalText.length > 0) {
      // Guard against losing earlier segments if caller only sends trailing text:
      // when caller explicitly passes complete text, prefer it; otherwise fall back to accumulated.
      this._accumulatedText = finalText;
    }

    const effectiveText = redactSensitive(this._accumulatedText.trim() || String(options.emptyFallback || '已完成。'));
    const terminalPhase = options.aborted ? CARD_PHASES.aborted : CARD_PHASES.completed;
    const reason = options.aborted ? 'abort' : options.error ? 'error' : 'normal';

    if (this._phase === CARD_PHASES.idle) {
      await this.ensureCardCreated();
    } else if (this._cardCreationPromise) {
      await this._cardCreationPromise;
    }

    this._transition(terminalPhase, 'finalize', reason);
    await this._flush.waitForFlush();

    const prefixElements =
      this.showToolTrace && this._toolSteps.length > 0
        ? [redactSensitive(buildToolTraceCollapsiblePanel(this._toolSteps))]
        : [];
    const suffixElements = Array.isArray(options?.suffixElements)
      ? options.suffixElements.map((el) => redactSensitive(el))
      : [];

    const chunked = buildChunkedFeishuCards(effectiveText, {
      title: options.title ?? this.title,
      template: options.template ?? (options.error ? 'red' : options.aborted ? 'grey' : this.template),
      maxChars: this.maxCharsPerCard,
      tableLimit: this.tableLimit,
      longCodeLineThreshold: this.longCodeLineThreshold,
      prefixElements,
      suffixElements,
    });

    const finalState = options.error ? 'error' : options.aborted ? 'aborted' : '';
    if (finalState) {
      for (const card of chunked.cards) {
        if (card?.header?.title?.content) {
          card.header = buildReplyHeader({
            title: card.header.title.content,
            template: card.header.template,
            state: finalState,
          });
        }
      }
    }

    const [firstCard, ...restCards] = chunked.cards;
    const safeFirstCard = redactSensitive(firstCard);

    // Deliver the primary card in-place (reusing the single streaming card)
    const effectiveCardKitId = this._cardKitCardId || this._originalCardKitCardId;
    if (this._cardMessageId) {
      let updatedPrimary = false;
      if (effectiveCardKitId) {
        try {
          await apiSetCardStreamingMode(this.client, {
            cardId: effectiveCardKitId,
            streamingMode: false,
            sequence: this._nextSequence(),
          });
        } catch (closeErr) {
          this.logger.warn('关闭 CardKit streaming_mode 失败，继续尝试终态落卡', {
            error: redactSensitive(closeErr?.message || String(closeErr)),
          });
        }

        try {
          await apiUpdateCardEntity(this.client, {
            cardId: effectiveCardKitId,
            card: safeFirstCard,
            sequence: this._nextSequence(),
          });
          updatedPrimary = true;
        } catch (updateErr) {
          this.logger.warn('CardKit 终态整卡更新失败，尝试 im.message.patch 兜底', {
            error: redactSensitive(updateErr?.message || String(updateErr)),
          });
        }
      }

      if (!updatedPrimary) {
        try {
          await apiPatchInteractiveMessage(this.client, {
            messageId: this._cardMessageId,
            card: safeFirstCard,
          });
          this._metrics.patchUpdates += 1;
          updatedPrimary = true;
        } catch (patchErr) {
          this.logger.error('终态卡片原地更新失败，兜底重发终态卡片', {
            error: redactSensitive(patchErr?.message || String(patchErr)),
          });
        }
      }

      if (!updatedPrimary) {
        const msgId = await apiSendInteractiveMessage(this.client, {
          chatId: this.chatId,
          replyToMessageId: this.replyToMessageId,
          replyInThread: this.replyInThread,
          contentObj: safeFirstCard,
        });
        this._cardMessageId = msgId;
        this._metrics.cardCreates += 1;
      }
    } else {
      // Card creation failed earlier or was never triggered; deliver final card directly.
      const msgId = await apiSendInteractiveMessage(this.client, {
        chatId: this.chatId,
        replyToMessageId: this.replyToMessageId,
        replyInThread: this.replyInThread,
        contentObj: safeFirstCard,
      });
      this._cardMessageId = msgId;
      this._metrics.cardCreates += 1;
    }

    // Send continuation cards (2/N .. N/N) strictly when content exceeded single-card budget.
    for (const extraCard of restCards) {
      const extraMsgId = await apiSendInteractiveMessage(this.client, {
        chatId: this.chatId,
        replyToMessageId: this.replyToMessageId,
        replyInThread: this.replyInThread,
        contentObj: redactSensitive(extraCard),
      });
      this._continuationMessageIds.push(extraMsgId);
      this._metrics.continuationCards += 1;
    }

    return {
      ...this.getMetrics(),
      totalChunks: chunked.totalChunks,
      convertedTables: chunked.convertedTables,
      collapsedCodeBlocks: chunked.collapsedCodeBlocks,
    };
  }

  async abort(reasonText = '已停止本次回答。') {
    if (this.isTerminal) return this.getMetrics();
    const content = this._accumulatedText.trim()
      ? `${this._accumulatedText.trim()}\n\n> ${reasonText}`
      : reasonText;
    return this.finalize(content, { aborted: true });
  }
}

export function createStreamingReplySession(options) {
  return new CardKitStreamingSession(options);
}

// Unified plugin contract export for zero-conflict integration into src/bot.mjs
export const commands = Object.freeze([]);
export const cardActions = Object.freeze([]);
export const hooks = Object.freeze({
  createStreamingReplySession,
});
