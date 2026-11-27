import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import { downloadAttachments, extractMessageAttachments } from './attachments.mjs';
import { applyFeishuNoProxyEnv } from './infra/network-proxy.mjs';
import { redactSensitive } from './logger.mjs';

export function parsePostContent(parsed) {
  const block =
    parsed?.zh_cn ||
    parsed?.en_us ||
    parsed?.ja_jp ||
    (parsed && Array.isArray(parsed.content) ? parsed : null) ||
    Object.values(parsed || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.content));

  if (!block) return { text: '', imageKeys: [], atMentions: [] };

  const lines = [];
  const imageKeys = [];
  const atMentions = [];
  if (block.title) lines.push(String(block.title).trim());

  for (const row of block.content || []) {
    if (!Array.isArray(row)) continue;
    const parts = [];
    for (const node of row) {
      if (!node || typeof node !== 'object') continue;
      if (node.tag === 'text' && node.text) {
        parts.push(node.text);
      } else if (node.tag === 'a' && node.text) {
        parts.push(node.href ? `${node.text} (${node.href})` : node.text);
      } else if (node.tag === 'img' && node.image_key) {
        imageKeys.push(node.image_key);
      } else if (node.tag === 'at') {
        atMentions.push({
          key: String(node.key || '').trim(),
          userId: String(node.user_id || '').trim(),
          openId: String(node.open_id || '').trim(),
          name: String(node.user_name || '').trim(),
        });
      }
    }
    const line = parts.join('').trim();
    if (line) lines.push(line);
  }

  return {
    text: lines.join('\n').trim(),
    imageKeys,
    atMentions,
  };
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeBotIdentity(botIdentity) {
  if (!botIdentity) {
    return { openId: '', userId: '', unionId: '', name: '' };
  }
  if (typeof botIdentity === 'string') {
    return { openId: botIdentity.trim(), userId: '', unionId: '', name: '' };
  }
  return {
    openId: String(botIdentity.openId || botIdentity.open_id || '').trim(),
    userId: String(botIdentity.userId || botIdentity.user_id || '').trim(),
    unionId: String(botIdentity.unionId || botIdentity.union_id || '').trim(),
    name: String(botIdentity.name || botIdentity.app_name || '').trim(),
  };
}

function isMentionMatchingBot(mention, identity) {
  if (!mention || typeof mention !== 'object') return false;
  if (mention.key === '@_all' || mention.userId === 'all' || mention.id?.open_id === 'all') {
    return false;
  }
  const mOpenId = String(mention.id?.open_id || mention.openId || mention.open_id || '').trim();
  const mUserId = String(mention.id?.user_id || mention.userId || mention.user_id || '').trim();
  const mUnionId = String(mention.id?.union_id || mention.unionId || mention.union_id || '').trim();
  const mName = String(mention.name || mention.user_name || '').trim();

  if (identity.openId && (mOpenId === identity.openId || mUserId === identity.openId)) return true;
  if (identity.userId && mUserId === identity.userId) return true;
  if (identity.unionId && mUnionId === identity.unionId) return true;
  if (!identity.openId && !identity.userId && !identity.unionId && identity.name && mName === identity.name) {
    return true;
  }
  return false;
}

export function isBotMentioned(mentions = [], botIdentity = '', postAtMentions = []) {
  const identity = normalizeBotIdentity(botIdentity);
  const combined = [
    ...(Array.isArray(mentions) ? mentions : []),
    ...(Array.isArray(postAtMentions) ? postAtMentions : []),
  ].filter((m) => m && m.key !== '@_all' && m.userId !== 'all' && m.id?.open_id !== 'all');

  if (combined.length === 0) return false;
  if (!identity.openId && !identity.userId && !identity.unionId && !identity.name) {
    return false;
  }
  return combined.some((m) => isMentionMatchingBot(m, identity));
}

export function stripMentions(text, mentions = [], botIdentity = '') {
  const identity = normalizeBotIdentity(botIdentity);
  let out = String(text || '');
  for (const mention of mentions || []) {
    if (mention?.key) {
      out = out.split(mention.key).join(' ');
    }
    if (mention?.name && isMentionMatchingBot(mention, identity)) {
      out = out.replace(new RegExp(`@${escapeRegExp(mention.name)}(?:\\s|$)`, 'g'), ' ');
    }
  }
  if (identity.name) {
    out = out.replace(new RegExp(`@${escapeRegExp(identity.name)}(?:\\s|$)`, 'g'), ' ');
  }
  return out
    .replace(/@_user_\d+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/^ +| +$/gm, '')
    .trim();
}

export function extractIncomingMessage(data, botIdentity = '') {
  const message = data?.message || {};
  const sender = data?.sender || {};
  const msgType = message.message_type || '';
  const messageId = message.message_id || '';
  const chatId = message.chat_id || '';
  // 话题群（topic_group）也是群：同样要 @ 才响应、记忆按人 / 按话题分开、报 bug 转负责人。
  const rawChatType = String(message.chat_type || 'p2p');
  const chatType = rawChatType === 'topic_group' || rawChatType === 'topic' ? 'group' : rawChatType;
  const rootId = message.root_id || '';
  const parentId = message.parent_id || '';
  const threadId = message.thread_id || '';
  const senderOpenId = sender?.sender_id?.open_id || sender?.sender_id?.user_id || '';
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];

  let text = '';
  let postAtMentions = [];
  const attachments = extractMessageAttachments(message);
  let imageKeys = attachments.filter((att) => att.type === 'image').map((att) => att.key);

  try {
    const parsed = JSON.parse(message.content || '{}');
    if (msgType === 'text') {
      text = stripMentions(parsed.text || '', mentions, botIdentity);
    } else if (msgType === 'post') {
      const postRes = parsePostContent(parsed);
      postAtMentions = postRes.atMentions || [];
      text = stripMentions(postRes.text, mentions, botIdentity);
      if (imageKeys.length === 0 && postRes.imageKeys.length > 0) {
        imageKeys = postRes.imageKeys;
      }
    } else if (msgType === 'file' && parsed.file_name) {
      text = `附件文件：${String(parsed.file_name).trim()}`;
    }
  } catch {
    text = '';
  }

  const mentionedBot =
    chatType !== 'group' || isBotMentioned(mentions, botIdentity, postAtMentions);

  return {
    eventId: data?.event_id || data?.header?.event_id || '',
    messageId,
    chatId,
    chatType,
    rootId,
    parentId,
    threadId,
    msgType,
    senderOpenId,
    senderType: sender?.sender_type || '',
    text,
    imageKeys,
    attachments,
    mentions,
    postAtMentions,
    mentionedBot,
  };
}

function parseCardActionValueObject(rawValue) {
  if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    return rawValue;
  }
  if (typeof rawValue === 'string' && rawValue.trim()) {
    try {
      const parsed = JSON.parse(rawValue);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }
  return {};
}

export function extractCardAction(data) {
  const context = data?.context || {};
  const operator = data?.operator || {};
  const action = data?.action || {};

  const value = parseCardActionValueObject(action?.value);
  const selectedOption =
    typeof action?.option === 'string'
      ? action.option.trim()
      : action?.option != null
        ? String(action.option).trim()
        : Array.isArray(action?.options) && action.options[0] != null
          ? String(action.options[0]).trim()
          : '';
  const selectedOptions = Array.isArray(action?.options)
    ? action.options.map((item) => String(item ?? '').trim()).filter(Boolean)
    : selectedOption
      ? [selectedOption]
      : [];
  const name = typeof action?.name === 'string' ? action.name.trim() : '';
  const formValue =
    action?.form_value && typeof action.form_value === 'object' && !Array.isArray(action.form_value)
      ? action.form_value
      : null;

  return {
    eventId: data?.event_id || data?.header?.event_id || data?.token || '',
    token: data?.token || '',
    messageId: context.open_message_id || data?.open_message_id || '',
    chatId: context.open_chat_id || data?.open_chat_id || '',
    operatorOpenId: operator.open_id || operator.user_id || '',
    tag: action.tag || '',
    name,
    option: selectedOption,
    options: selectedOptions,
    ...(formValue ? { formValue } : {}),
    value,
  };
}

const PERMISSION_DENIED_CODE = 99991672;

function extractFeishuErrorCode(obj) {
  if (!obj || typeof obj !== 'object') return undefined;
  const candidates = [obj.code, obj.response?.data?.code, obj.data?.code];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string' && /^\d+$/.test(c.trim())) return Number(c.trim());
  }
  return undefined;
}

function isFeishuPermissionDenied(errOrResp) {
  if (!errOrResp || typeof errOrResp !== 'object') return false;
  const code = extractFeishuErrorCode(errOrResp);
  if (code === PERMISSION_DENIED_CODE) return true;
  const status = Number(errOrResp.status ?? errOrResp.statusCode ?? errOrResp.response?.status ?? 0);
  if (status === 403) return true;
  const msg = String(
    errOrResp.msg || errOrResp.response?.data?.msg || errOrResp.message || '',
  );
  return /99991672|no\s+permission|access\s+denied|scope\s+missing|权限不足|无权限/i.test(msg);
}

function ensureDomesticFeishuNoProxy(feishuDomain = 'feishu') {
  if (String(feishuDomain || '').toLowerCase() === 'lark') return;
  applyFeishuNoProxyEnv(process.env);
}

export class FeishuBridge {
  constructor(config, options = {}) {
    this.config = config;
    this.logger = options.logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.store = options.store;
    this.onMessage = options.onMessage || (() => {});
    this.onCardAction = options.onCardAction || (() => ({}));
    this.onWsActivity = typeof options.onWsActivity === 'function' ? options.onWsActivity : null;

    ensureDomesticFeishuNoProxy(config.feishuDomain);

    const domain = config.feishuDomain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;
    const baseConfig = {
      appId: config.feishuAppId,
      appSecret: config.feishuAppSecret,
      domain,
    };
    this._wsClientOptions = {
      ...baseConfig,
      loggerLevel:
        config.logLevel === 'debug' ? Lark.LoggerLevel.debug : Lark.LoggerLevel.info,
    };
    this._wsClientFactory =
      typeof options.wsClientFactory === 'function'
        ? options.wsClientFactory
        : () => new Lark.WSClient(this._wsClientOptions);
    this._hasCustomWsClient = Boolean(options.wsClient) && typeof options.wsClientFactory !== 'function';

    this.client = options.client || new Lark.Client(baseConfig);
    this.wsClient = options.wsClient || this._wsClientFactory(this._wsClientOptions);

    this.botOpenId = '';
    this.botName = '';
    this._lastBotInfoAttemptAt = 0;
    this.connectionState = '未连接';
    this.attachmentsDir = path.join(config.dataDir, 'attachments');
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    this._started = false;
    this._eventDispatcher = null;
    this._reactionsDegraded = false;
    this._cardKitDegraded = false;
    this._sentBotMessageIds = new Set();
    this._shortCardDedupMap = new Map();
  }

  recordBotMessageId(messageId) {
    const clean = String(messageId || '').trim();
    if (!clean) return;
    if (this._sentBotMessageIds.has(clean)) {
      this._sentBotMessageIds.delete(clean);
    }
    this._sentBotMessageIds.add(clean);
    if (this._sentBotMessageIds.size > 500) {
      const oldest = this._sentBotMessageIds.values().next().value;
      if (oldest !== undefined) {
        this._sentBotMessageIds.delete(oldest);
      }
    }
  }

  _recordResponseMessageId(res) {
    const mid = String(res?.data?.message_id || res?.message_id || '').trim();
    if (mid) {
      this.recordBotMessageId(mid);
    }
    return res;
  }

  isBotMessageId(messageId) {
    const clean = String(messageId || '').trim();
    return Boolean(clean && this._sentBotMessageIds.has(clean));
  }

  _isShortWindowDuplicateCardAction(key, windowMs = 1500) {
    const now = Date.now();
    if (this._shortCardDedupMap.size > 200) {
      for (const [k, ts] of this._shortCardDedupMap.entries()) {
        if (now - ts >= windowMs) {
          this._shortCardDedupMap.delete(k);
        }
      }
    }
    const prev = this._shortCardDedupMap.get(key);
    if (prev !== undefined && now - prev < windowMs) {
      return true;
    }
    this._shortCardDedupMap.set(key, now);
    return false;
  }

  isReactionsDegraded() {
    return this._reactionsDegraded;
  }

  isCardKitDegraded() {
    return this._cardKitDegraded || Boolean(this.client?._cardKitDegraded);
  }

  _markCardKitDegraded() {
    this._cardKitDegraded = true;
    if (this.client && typeof this.client === 'object') {
      try {
        this.client._cardKitDegraded = true;
      } catch {
        // ignore non-extensible client objects
      }
    }
  }

  getConnectionState() {
    if (typeof this.wsClient?.getConnectionStatus === 'function') {
      try {
        const st = this.wsClient.getConnectionStatus();
        if (st?.state) return String(st.state);
      } catch {
        // fallback to tracked state
      }
    }
    return this.connectionState;
  }

  getBotIdentity() {
    return {
      openId: this.botOpenId,
      name: this.botName,
    };
  }

  async fetchBotInfo({ throwOnError = false } = {}) {
    this._lastBotInfoAttemptAt = Date.now();
    try {
      const res = await this.client.request({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
      });
      if (!res || typeof res !== 'object') {
        throw new Error('飞书机器人信息接口返回空响应');
      }
      if (typeof res.code === 'number' && res.code !== 0) {
        const apiErr = new Error(`获取飞书机器人信息失败 (code=${res.code}): ${res.msg || 'unknown'}`);
        apiErr.code = res.code;
        throw apiErr;
      }
      if (res.code === undefined && !res.bot && !res.data?.bot) {
        throw new Error('飞书机器人信息响应缺少有效数据');
      }
      this.botOpenId = res?.bot?.open_id || res?.data?.bot?.open_id || '';
      this.botName = res?.bot?.app_name || res?.data?.bot?.app_name || '';
      if (this.botOpenId || this.botName) {
        this.logger.info('已获取飞书机器人信息', {
          botOpenId: this.botOpenId,
          botName: this.botName,
        });
      }
      return true;
    } catch (err) {
      this.logger.warn('获取机器人 open_id 失败（不影响核心收发）', {
        error: redactSensitive(err?.message || String(err)),
      });
      if (throwOnError) {
        throw err;
      }
      return false;
    }
  }

  async start() {
    if (this._started) {
      this.logger.debug('飞书长连接已启动，跳过重复注册 EventDispatcher');
      return;
    }
    this._started = true;

    await this.fetchBotInfo();

    // Instantiate and register EventDispatcher strictly once; WSClient manages reconnects internally.
    this._eventDispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        this.onWsActivity?.();
        const msg = extractIncomingMessage(data, this.getBotIdentity());
        if (!msg.messageId || !msg.chatId) return;
        // Ignore messages sent by bots to prevent loops.
        if (msg.senderType === 'app') return;

        const eventDedupKey = msg.eventId ? `evt:${msg.eventId}` : '';
        const msgDedupKey = `msg:${msg.messageId}`;
        if (
          (eventDedupKey && this.store?.hasProcessedEvent(eventDedupKey)) ||
          this.store?.hasProcessedEvent(msgDedupKey)
        ) {
          this.logger.debug('跳过重复消息事件', {
            eventId: msg.eventId,
            messageId: msg.messageId,
          });
          return;
        }
        if (eventDedupKey) {
          this.store?.markEventProcessed(eventDedupKey);
        }
        this.store?.markEventProcessed(msgDedupKey);

        // Strictly return immediately (<3s Feishu WS timeout); process asynchronously.
        setImmediate(() => {
          void (async () => {
            if (
              msg.chatType === 'group' &&
              !this.botOpenId &&
              !this.botName &&
              Date.now() - this._lastBotInfoAttemptAt > 30_000
            ) {
              await this.fetchBotInfo();
            }
            const baseMsg =
              msg.chatType === 'group' && (this.botOpenId || this.botName)
                ? extractIncomingMessage(data, this.getBotIdentity())
                : msg;
            const repliedToBot =
              baseMsg.chatType === 'group' &&
              (this.isBotMessageId(baseMsg.parentId) || this.isBotMessageId(baseMsg.rootId));
            const resolvedMsg = repliedToBot ? { ...baseMsg, repliedToBot: true } : baseMsg;
            await this.onMessage(resolvedMsg);
          })().catch((err) => {
            this.logger.error('异步处理飞书消息失败', {
              messageId: msg.messageId,
              error: redactSensitive(err?.message || String(err)),
            });
          });
        });
      },

      'card.action.trigger': async (data) => {
        this.onWsActivity?.();
        const act = extractCardAction(data);
        if (act.eventId) {
          const dedupKey = `card:${act.eventId}`;
          if (this.store?.hasProcessedEvent(dedupKey)) {
            this.logger.debug('跳过重复卡片回调', { dedupKey });
            return {
              toast: { type: 'info', content: '操作已处理，请勿重复点击' },
            };
          }
          this.store?.markEventProcessed(dedupKey);
        } else {
          const shortKey = `card_short:${act.messageId}:${act.operatorOpenId}:${act.tag}:${JSON.stringify({
            value: act.value,
            option: act.option || '',
            options: act.options || [],
          })}`;
          if (this._isShortWindowDuplicateCardAction(shortKey, 1500)) {
            this.logger.debug('跳过短窗口重复卡片连点', { shortKey });
            return {
              toast: { type: 'info', content: '操作已处理，请勿重复点击' },
            };
          }
        }

        try {
          // Handler must stay fast (<3s): synchronously update state + enqueue async work,
          // returning immediate toast & optional updated card.
          const resp = await this.onCardAction(act);
          return redactSensitive(resp || { toast: { type: 'info', content: '已收到操作' } });
        } catch (err) {
          this.logger.error('处理卡片回调失败', {
            messageId: act.messageId,
            error: redactSensitive(err?.message || String(err)),
          });
          return {
            toast: { type: 'error', content: '操作处理失败，请查看本机日志' },
          };
        }
      },
    });

    this.connectionState = '连接中';
    try {
      if (!this.wsClient) {
        this.wsClient = this._wsClientFactory(this._wsClientOptions);
      }
      await this.wsClient.start({ eventDispatcher: this._eventDispatcher });
      this.connectionState = '已连接';
      this.logger.info('飞书 WebSocket 长连接已启动');
    } catch (err) {
      this._started = false;
      this.connectionState = '未连接';
      this.logger.error('飞书 WebSocket 长连接启动失败，已回滚连接状态', {
        error: redactSensitive(err?.message || String(err)),
      });
      throw err;
    }
  }

  stop() {
    try {
      if (typeof this.wsClient?.close === 'function') {
        this.wsClient.close();
      }
    } catch (err) {
      this.logger.warn('关闭飞书长连接时出错', {
        error: redactSensitive(err?.message || String(err)),
      });
    } finally {
      this.connectionState = '已停止';
      this._started = false;
    }
  }

  async reconnect() {
    this.stop();
    ensureDomesticFeishuNoProxy(this.config?.feishuDomain);
    if (!this._hasCustomWsClient) {
      this.wsClient = this._wsClientFactory(this._wsClientOptions);
    }
    await this.start();
  }

  async downloadMessageAttachments(messageId, attachments = [], options = {}) {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return { saved: [], skipped: [], paths: [] };
    }
    const folderName = String(options.bugId || messageId || 'unknown')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 64) || 'unknown';
    const outputDir = path.join(this.attachmentsDir, folderName);

    const res = await downloadAttachments({
      client: this.client,
      messageId,
      attachments,
      outputDir,
      bugId: options.bugId || messageId,
      maxBytesPerFile: options.maxBytesPerFile,
      maxFiles: options.maxFiles,
      logger: this.logger,
    });
    return {
      saved: res.saved,
      skipped: res.skipped,
      paths: res.saved.map((item) => item.localPath),
    };
  }

  async downloadImages(messageId, imageKeys = []) {
    const attachments = (Array.isArray(imageKeys) ? imageKeys : [])
      .filter(Boolean)
      .map((key) => ({ key: String(key), type: 'image', fileName: `${key}.png` }));
    const res = await this.downloadMessageAttachments(messageId, attachments);
    return res.paths;
  }

  async addMessageReaction(messageId, emojiType = 'Typing') {
    if (!messageId || this._reactionsDegraded) return '';
    const reactionApi = this.client?.im?.v1?.messageReaction || this.client?.im?.messageReaction;
    if (typeof reactionApi?.create !== 'function') return '';
    try {
      const res = await reactionApi.create({
        path: { message_id: messageId },
        data: {
          reaction_type: {
            emoji_type: String(emojiType || 'Typing'),
          },
        },
      });
      if (typeof res?.code === 'number' && res.code !== 0) {
        if (isFeishuPermissionDenied(res)) {
          this._reactionsDegraded = true;
          this.logger.warn('飞书消息表情权限不足，后续将自动跳过表情回应', {
            code: res.code,
          });
        }
        return '';
      }
      return String(res?.data?.reaction_id || res?.reaction_id || '').trim();
    } catch (err) {
      if (isFeishuPermissionDenied(err)) {
        this._reactionsDegraded = true;
        this.logger.warn('飞书消息表情权限不足，后续将自动跳过表情回应', {
          code: extractFeishuErrorCode(err),
          error: redactSensitive(err?.message || String(err)),
        });
      } else {
        this.logger.debug('添加飞书消息表情回应失败（已静默降级）', {
          messageId,
          emojiType,
          error: redactSensitive(err?.message || String(err)),
        });
      }
      return '';
    }
  }

  async removeMessageReaction(messageId, reactionId) {
    if (!messageId || !reactionId || this._reactionsDegraded) return false;
    const reactionApi = this.client?.im?.v1?.messageReaction || this.client?.im?.messageReaction;
    if (typeof reactionApi?.delete !== 'function') return false;
    try {
      const res = await reactionApi.delete({
        path: {
          message_id: messageId,
          reaction_id: reactionId,
        },
      });
      if (typeof res?.code === 'number' && res.code !== 0) {
        if (isFeishuPermissionDenied(res)) {
          this._reactionsDegraded = true;
          this.logger.warn('飞书消息表情删除权限不足，后续将自动跳过表情操作', {
            code: res.code,
          });
        }
        return false;
      }
      return true;
    } catch (err) {
      if (isFeishuPermissionDenied(err)) {
        this._reactionsDegraded = true;
        this.logger.warn('飞书消息表情删除权限不足，后续将自动跳过表情操作', {
          code: extractFeishuErrorCode(err),
          error: redactSensitive(err?.message || String(err)),
        });
      } else {
        this.logger.debug('移除飞书消息表情回应失败（已静默降级）', {
          messageId,
          reactionId,
          error: redactSensitive(err?.message || String(err)),
        });
      }
      return false;
    }
  }

  async sendText(chatId, text) {
    const safeText = redactSensitive(String(text || ''));
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: safeText }),
      },
    });
    return this._recordResponseMessageId(res);
  }

  async replyText(messageId, text, options = {}) {
    const safeText = redactSensitive(String(text || ''));
    const replyInThread = Boolean(options?.replyInThread);
    const payload = {
      msg_type: 'text',
      content: JSON.stringify({ text: safeText }),
      ...(replyInThread ? { reply_in_thread: true } : {}),
    };
    try {
      const res = await this.client.im.v1.message.reply({
        path: { message_id: messageId },
        data: payload,
      });
      return this._recordResponseMessageId(res);
    } catch (err) {
      if (replyInThread) {
        try {
          const res = await this.client.im.v1.message.reply({
            path: { message_id: messageId },
            data: {
              msg_type: 'text',
              content: JSON.stringify({ text: safeText }),
            },
          });
          return this._recordResponseMessageId(res);
        } catch (fallbackErr) {
          this.logger.warn('回复消息失败', {
            messageId,
            error: redactSensitive(fallbackErr?.message || String(fallbackErr)),
          });
          return null;
        }
      }
      this.logger.warn('回复消息失败', {
        messageId,
        error: redactSensitive(err?.message || String(err)),
      });
      return null;
    }
  }

  async sendCard(chatId, card) {
    const safeCard = redactSensitive(card);
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(safeCard),
      },
    });
    return this._recordResponseMessageId(res);
  }

  /** 按用户 open_id 私聊发文字（群里报的问题把方案私发给负责人时用）。 */
  async sendTextToUser(openId, text) {
    const safeText = redactSensitive(String(text || ''));
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: String(openId || '').trim(),
        msg_type: 'text',
        content: JSON.stringify({ text: safeText }),
      },
    });
    return this._recordResponseMessageId(res);
  }

  /** 按用户 open_id 私聊发卡片。 */
  async sendCardToUser(openId, card) {
    const safeCard = redactSensitive(card);
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: String(openId || '').trim(),
        msg_type: 'interactive',
        content: JSON.stringify(safeCard),
      },
    });
    return this._recordResponseMessageId(res);
  }

  /** 通用开放接口请求（只读文档、读消息用），返回飞书原始 { code, msg, data }。 */
  async openApiRequest({ method = 'GET', url, params = undefined, data = undefined } = {}) {
    return this.client.request({ method, url, ...(params ? { params } : {}), ...(data ? { data } : {}) });
  }

  async replyCard(messageId, card, options = {}) {
    const safeCard = redactSensitive(card);
    const replyInThread = Boolean(options?.replyInThread);
    const payload = {
      msg_type: 'interactive',
      content: JSON.stringify(safeCard),
      ...(replyInThread ? { reply_in_thread: true } : {}),
    };
    try {
      const res = await this.client.im.v1.message.reply({
        path: { message_id: messageId },
        data: payload,
      });
      return this._recordResponseMessageId(res);
    } catch (err) {
      if (replyInThread) {
        const res = await this.client.im.v1.message.reply({
          path: { message_id: messageId },
          data: {
            msg_type: 'interactive',
            content: JSON.stringify(safeCard),
          },
        });
        return this._recordResponseMessageId(res);
      }
      throw err;
    }
  }

  async sendCardKitOrFallback(chatId, card, options = {}) {
    const safeCard = redactSensitive(card);
    const cardApi = this.client?.cardkit?.v1?.card;
    if (!this.isCardKitDegraded() && typeof cardApi?.create === 'function') {
      try {
        const created = await cardApi.create({
          data: {
            type: 'card_json',
            data: JSON.stringify(safeCard),
          },
        });
        if (typeof created?.code === 'number' && created.code !== 0) {
          if (isFeishuPermissionDenied(created)) {
            this._markCardKitDegraded();
            this.logger.warn('CardKit 权限不足，已缓存降级标志并改用普通卡片发送', {
              code: created.code,
            });
          } else {
            throw new Error(`cardkit create failed: code=${created.code}`);
          }
        } else {
          const cardId = String(created?.data?.card_id || created?.card_id || '').trim();
          if (cardId) {
            const contentObj = { type: 'card', data: { card_id: cardId } };
            if (options.replyToMessageId) {
              return await this.replyCard(options.replyToMessageId, contentObj, options);
            }
            return await this.sendCard(chatId, contentObj);
          }
        }
      } catch (err) {
        if (isFeishuPermissionDenied(err)) {
          this._markCardKitDegraded();
          this.logger.warn('CardKit 权限不足，已缓存降级标志并改用普通卡片发送', {
            code: extractFeishuErrorCode(err),
            error: redactSensitive(err?.message || String(err)),
          });
        } else {
          this.logger.warn('CardKit 发送失败，已自动降级为普通卡片发送', {
            error: redactSensitive(err?.message || String(err)),
          });
        }
      }
    }

    if (options.replyToMessageId) {
      try {
        return await this.replyCard(options.replyToMessageId, safeCard, options);
      } catch {
        return this.sendCard(chatId, safeCard);
      }
    }
    return this.sendCard(chatId, safeCard);
  }

  async updateCardMessage(messageId, card) {
    if (!messageId) return null;
    const safeCard = redactSensitive(card);
    const messageApi = this.client?.im?.v1?.message || this.client?.im?.message;
    if (typeof messageApi?.patch !== 'function') return null;
    return messageApi.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(safeCard),
      },
    });
  }

  async patchCard(messageId, card) {
    return this.updateCardMessage(messageId, card);
  }
}
