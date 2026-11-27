import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ACCESS_MODES, normalizeAccessMode } from './access-modes.mjs';

export { ACCESS_MODES, normalizeAccessMode };

export const ACCESS_MODE_LABELS = Object.freeze({
  solo: '仅我自己用',
  group_collab: '群里同事可用',
  org_open: '同事私聊也可用',
});

export const ACCESS_MODE_DESCRIPTIONS = Object.freeze({
  solo: '私聊和群聊都只回负责人，最省额度',
  group_collab: '私聊仅回负责人；群聊允许同事艾特提问、报问题、调当前群模型，改代码和高危设置仅限负责人',
  org_open:
    '群聊和同事私聊都可日常问答和报问题，但同事私聊与群聊一律隐藏本机目录路径、禁止改全局默认与本地文件，改代码审批仅限负责人',
});

const STATE_FILENAME = 'owner-state.json';
const STATE_VERSION = 1;
const DEFAULT_REBIND_TTL_MS = 10 * 60 * 1000;
const MAX_REBIND_ATTEMPTS = 5;
const REBIND_CODE_RE = /^\d{4}$/;
const FORBIDDEN_ID_CHARS_RE = /[\0\r\n]/;

const SOLO_DM_REPLY_TEXT =
  '当前助手已设为仅负责人本人使用。如果你就是这个助手的负责人，请在电脑上的飞书助手控制页点「更换负责人账号」获取 4 位配对码发给我。';

const GROUP_COLLAB_DM_REPLY_TEXT =
  '负责人已将私聊设为仅本人使用，有事请在项目群里艾特我提问。如果你是这个助手的负责人想换绑账号，请在电脑控制页点「更换负责人账号」。';

function normalizeIdList(input) {
  if (!input) return [];
  const rawItems = Array.isArray(input) ? input : String(input).split(',');
  const seen = new Set();
  const result = [];
  for (const item of rawItems) {
    const cleaned = String(item ?? '').trim();
    if (!cleaned || FORBIDDEN_ID_CHARS_RE.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

function maskOwnerOpenId(ownerOpenId) {
  if (!ownerOpenId) return '';
  return `${ownerOpenId.slice(0, 5)}...${ownerOpenId.slice(-4)}`;
}

function safeEqualFourDigitCode(candidate, expected) {
  const a = Buffer.from(String(candidate ?? ''), 'utf8');
  const b = Buffer.from(String(expected ?? ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function atomicWriteJson(targetPath, payload) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.owner-state-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const content = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 3) {
          const waitUntil = Date.now() + 25 * (attempt + 1);
          while (Date.now() < waitUntil) {
            // brief spin wait for transient Windows file handle lock
          }
          continue;
        }
        throw err;
      }
    }
    if (lastErr) {
      throw lastErr;
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function readJsonFileWithRetry(targetPath) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const raw = fs.readFileSync(targetPath, 'utf8');
      return { exists: true, parsed: JSON.parse(raw) };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, parsed: null };
      }
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 2) {
        const waitUntil = Date.now() + 20 * (attempt + 1);
        while (Date.now() < waitUntil) {
          // brief spin wait
        }
        continue;
      }
      return { exists: true, parsed: null, corrupted: true };
    }
  }
  return { exists: false, parsed: null };
}

function normalizePendingRebind(rawRebind, nowMs) {
  if (!rawRebind || typeof rawRebind !== 'object') {
    return { pendingRebind: null, mutated: rawRebind !== null && rawRebind !== undefined };
  }
  const code = String(rawRebind.code ?? '').trim();
  const createdAt = String(rawRebind.createdAt ?? '').trim();
  const expiresAt = String(rawRebind.expiresAt ?? '').trim();
  const attemptsNum = Number(rawRebind.attempts);
  const attempts = Number.isInteger(attemptsNum) && attemptsNum >= 0 ? attemptsNum : 0;
  const expiresMs = Date.parse(expiresAt);

  if (
    !REBIND_CODE_RE.test(code) ||
    !Number.isFinite(expiresMs) ||
    nowMs >= expiresMs ||
    attempts >= MAX_REBIND_ATTEMPTS
  ) {
    return { pendingRebind: null, mutated: true };
  }

  return {
    pendingRebind: {
      code,
      createdAt: createdAt || new Date(nowMs).toISOString(),
      expiresAt,
      attempts,
    },
    mutated: false,
  };
}

function invokePersistEnvSafely(onPersistEnv, patch) {
  if (typeof onPersistEnv !== 'function') return;
  try {
    const maybePromise = onPersistEnv(patch);
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch {
    // Non-fatal: owner-state.json remains the source of truth
  }
}

export function createOwnerAccessController(options = {}) {
  const {
    dataDir,
    initialOwnerOpenId = '',
    initialApproverIds = [],
    initialAccessMode = 'group_collab',
    onPersistEnv = null,
    nowFn = () => Date.now(),
  } = options;

  const resolvedDataDir = dataDir ? path.resolve(String(dataDir)) : '';
  const stateFilePath = resolvedDataDir ? path.join(resolvedDataDir, STATE_FILENAME) : '';

  const seedOwnerOpenIdRaw = String(initialOwnerOpenId ?? '').trim();
  const seedOwnerOpenId =
    seedOwnerOpenIdRaw && !FORBIDDEN_ID_CHARS_RE.test(seedOwnerOpenIdRaw) ? seedOwnerOpenIdRaw : '';
  const approverIds = normalizeIdList(initialApproverIds);
  const defaultAccessMode = normalizeAccessMode(initialAccessMode, 'group_collab');

  let memoryState = {
    version: STATE_VERSION,
    ownerOpenId: '',
    boundAt: '',
    boundVia: '',
    accessMode: defaultAccessMode,
    pendingRebind: null,
  };

  function buildDefaultRecord() {
    return {
      version: STATE_VERSION,
      ownerOpenId: '',
      boundAt: '',
      boundVia: '',
      accessMode: defaultAccessMode,
      pendingRebind: null,
    };
  }

  function writeRecord(record) {
    const nextRecord = {
      version: STATE_VERSION,
      ownerOpenId: String(record.ownerOpenId ?? '').trim(),
      boundAt: String(record.boundAt ?? '').trim(),
      boundVia: String(record.boundVia ?? '').trim(),
      accessMode: normalizeAccessMode(record.accessMode, defaultAccessMode),
      pendingRebind: record.pendingRebind
        ? {
            code: String(record.pendingRebind.code),
            createdAt: String(record.pendingRebind.createdAt),
            expiresAt: String(record.pendingRebind.expiresAt),
            attempts: Number(record.pendingRebind.attempts) || 0,
          }
        : null,
    };
    memoryState = nextRecord;
    if (stateFilePath) {
      atomicWriteJson(stateFilePath, nextRecord);
    }
    return nextRecord;
  }

  function initializeFromEnvSeedIfMissing() {
    const effectiveSeedOwner = seedOwnerOpenId || approverIds[0] || '';
    if (!effectiveSeedOwner) return;

    if (stateFilePath && fs.existsSync(stateFilePath)) {
      return;
    }

    const seededRecord = {
      version: STATE_VERSION,
      ownerOpenId: effectiveSeedOwner,
      boundAt: new Date(nowFn()).toISOString(),
      boundVia: 'env_seed',
      accessMode: defaultAccessMode,
      pendingRebind: null,
    };
    writeRecord(seededRecord);
  }

  initializeFromEnvSeedIfMissing();

  function readLiveRecord() {
    const nowMs = nowFn();

    if (!stateFilePath) {
      const { pendingRebind } = normalizePendingRebind(memoryState.pendingRebind, nowMs);
      memoryState = { ...memoryState, pendingRebind };
      return memoryState;
    }

    const { exists, parsed, corrupted } = readJsonFileWithRetry(stateFilePath);
    if (!exists) {
      return buildDefaultRecord();
    }
    if (corrupted || !parsed || typeof parsed !== 'object') {
      // Fail-closed on corrupted disk file
      return buildDefaultRecord();
    }

    const rawOwner = String(parsed.ownerOpenId ?? '').trim();
    const ownerOpenId = rawOwner && !FORBIDDEN_ID_CHARS_RE.test(rawOwner) ? rawOwner : '';
    const boundAt = String(parsed.boundAt ?? '').trim();
    const boundVia = String(parsed.boundVia ?? '').trim();
    const accessMode = normalizeAccessMode(parsed.accessMode, defaultAccessMode);
    const { pendingRebind, mutated } = normalizePendingRebind(parsed.pendingRebind, nowMs);

    const record = {
      version: STATE_VERSION,
      ownerOpenId,
      boundAt,
      boundVia,
      accessMode,
      pendingRebind,
    };

    if (mutated) {
      try {
        writeRecord(record);
      } catch {
        // Best-effort cleanup of expired rebind state
      }
    } else {
      memoryState = record;
    }

    return record;
  }

  function formatPublicState(record) {
    const ownerOpenId = record.ownerOpenId;
    return {
      ownerOpenId,
      maskedOwnerId: maskOwnerOpenId(ownerOpenId),
      isBound: Boolean(ownerOpenId) || approverIds.length > 0,
      boundAt: record.boundAt,
      boundVia: record.boundVia,
      accessMode: record.accessMode,
      approverIds: [...approverIds],
      pendingRebind: record.pendingRebind
        ? {
            active: true,
            code: record.pendingRebind.code,
            expiresAt: record.pendingRebind.expiresAt,
            attempts: record.pendingRebind.attempts,
          }
        : null,
    };
  }

  function checkIsOwner(record, openId) {
    const id = String(openId ?? '').trim();
    if (!id) return false;
    if (record.ownerOpenId) {
      return id === record.ownerOpenId;
    }
    if (approverIds.length > 0) {
      return approverIds.includes(id);
    }
    return false;
  }

  function checkIsCodeApprover(record, openId) {
    const id = String(openId ?? '').trim();
    if (!id) return false;
    if (record.ownerOpenId && id === record.ownerOpenId) {
      return true;
    }
    if (approverIds.length > 0 && approverIds.includes(id)) {
      return true;
    }
    return false;
  }

  function getState() {
    const record = readLiveRecord();
    return formatPublicState(record);
  }

  function isOwner(openId) {
    const record = readLiveRecord();
    return checkIsOwner(record, openId);
  }

  function isCodeApprover(openId) {
    const record = readLiveRecord();
    return checkIsCodeApprover(record, openId);
  }

  function bindOwner(openId, { via = 'first_dm' } = {}) {
    const cleanOpenId = String(openId ?? '').trim();
    if (!cleanOpenId || FORBIDDEN_ID_CHARS_RE.test(cleanOpenId)) {
      throw new Error('无效的负责人账号标识（openId 不能为空且不能包含换行符）');
    }
    const cleanVia = String(via || 'first_dm').trim() || 'first_dm';
    const current = readLiveRecord();
    const updated = writeRecord({
      ...current,
      ownerOpenId: cleanOpenId,
      boundAt: new Date(nowFn()).toISOString(),
      boundVia: cleanVia,
      pendingRebind: null,
    });
    invokePersistEnvSafely(onPersistEnv, { ownerOpenId: cleanOpenId });
    return formatPublicState(updated);
  }

  function clearOwner() {
    const current = readLiveRecord();
    const updated = writeRecord({
      ...current,
      ownerOpenId: '',
      boundAt: '',
      boundVia: '',
      pendingRebind: null,
    });
    invokePersistEnvSafely(onPersistEnv, { ownerOpenId: '' });
    return formatPublicState(updated);
  }

  function setAccessMode(mode) {
    const cleaned = String(mode ?? '').trim().toLowerCase();
    if (!ACCESS_MODES.includes(cleaned)) {
      throw new Error(`无效的使用权限档位：${String(mode)}（仅支持 ${ACCESS_MODES.join(' / ')}）`);
    }
    const current = readLiveRecord();
    const updated = writeRecord({
      ...current,
      accessMode: cleaned,
    });
    invokePersistEnvSafely(onPersistEnv, { feishuAccessMode: cleaned });
    return formatPublicState(updated);
  }

  function startRebindCode({ ttlMs = DEFAULT_REBIND_TTL_MS } = {}) {
    const safeTtlMs =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_REBIND_TTL_MS;
    const nowMs = nowFn();
    const code = String(crypto.randomInt(1000, 10000));
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + safeTtlMs).toISOString();
    const current = readLiveRecord();

    writeRecord({
      ...current,
      pendingRebind: {
        code,
        createdAt,
        expiresAt,
        attempts: 0,
      },
    });

    return { code, expiresAt };
  }

  function cancelRebindCode() {
    const current = readLiveRecord();
    const updated = writeRecord({
      ...current,
      pendingRebind: null,
    });
    return formatPublicState(updated);
  }

  function tryClaimOrVerifyP2P({ senderOpenId, text, chatType = 'p2p' } = {}) {
    const senderId = String(senderOpenId ?? '').trim();
    const normalizedChatType = String(chatType || 'p2p').trim().toLowerCase();
    const trimmedText = String(text ?? '').trim();

    if (normalizedChatType !== 'p2p' || !senderId || FORBIDDEN_ID_CHARS_RE.test(senderId)) {
      return { handled: false, autoClaimedFirstOwner: false };
    }

    const record = readLiveRecord();
    const state = formatPublicState(record);

    if (record.pendingRebind && REBIND_CODE_RE.test(trimmedText)) {
      if (safeEqualFourDigitCode(trimmedText, record.pendingRebind.code)) {
        bindOwner(senderId, { via: 'rebind_code' });
        return {
          handled: true,
          kind: 'rebind_success',
          ownerOpenId: senderId,
        };
      }

      const nextAttempts = (Number(record.pendingRebind.attempts) || 0) + 1;
      const expired = nextAttempts >= MAX_REBIND_ATTEMPTS;
      const remainingAttempts = Math.max(0, MAX_REBIND_ATTEMPTS - nextAttempts);

      writeRecord({
        ...record,
        pendingRebind: expired
          ? null
          : {
              ...record.pendingRebind,
              attempts: nextAttempts,
            },
      });

      return {
        handled: true,
        kind: 'rebind_failed',
        remainingAttempts,
        expired,
      };
    }

    if (!state.isBound && !record.pendingRebind) {
      bindOwner(senderId, { via: 'first_dm' });
      return {
        handled: false,
        autoClaimedFirstOwner: true,
        ownerOpenId: senderId,
      };
    }

    return { handled: false, autoClaimedFirstOwner: false };
  }

  function evaluateMessageAccess({ senderOpenId, chatType = 'p2p', text = '' } = {}) {
    const senderId = String(senderOpenId ?? '').trim();
    const normalizedChatType = String(chatType || 'p2p').trim().toLowerCase();
    const trimmedText = String(text ?? '').trim();

    const record = readLiveRecord();
    const state = formatPublicState(record);

    if (normalizedChatType === 'p2p' && senderId && record.pendingRebind && REBIND_CODE_RE.test(trimmedText)) {
      return { allowed: true, role: 'rebind_candidate' };
    }

    if (normalizedChatType === 'p2p' && senderId && !state.isBound && !record.pendingRebind) {
      return { allowed: true, role: 'first_owner_candidate' };
    }

    if (checkIsCodeApprover(record, senderId)) {
      return { allowed: true, role: 'owner' };
    }

    if (state.accessMode === 'solo') {
      return {
        allowed: false,
        reason: 'solo_owner_only',
        replyText: normalizedChatType === 'p2p' ? SOLO_DM_REPLY_TEXT : '',
      };
    }

    if (state.accessMode === 'group_collab') {
      if (normalizedChatType === 'group') {
        return { allowed: true, role: 'visitor' };
      }
      return {
        allowed: false,
        reason: 'dm_owner_only',
        replyText: GROUP_COLLAB_DM_REPLY_TEXT,
      };
    }

    return { allowed: true, role: 'visitor' };
  }

  function getConfigCardContext({ operatorOpenId, chatType = 'p2p' } = {}) {
    const record = readLiveRecord();
    const state = formatPublicState(record);
    const owner = checkIsCodeApprover(record, operatorOpenId);
    const isPrivateChat = String(chatType || 'p2p').trim().toLowerCase() === 'p2p';
    const isOwnerPrivate = owner && isPrivateChat;

    return {
      isOwner: owner,
      isAdmin: isOwnerPrivate,
      scope: isOwnerPrivate ? 'global' : 'chat',
      accessMode: state.accessMode,
      ownerBound: state.isBound,
    };
  }

  return {
    stateFilePath,
    getState,
    isOwner,
    isCodeApprover,
    bindOwner,
    clearOwner,
    setAccessMode,
    startRebindCode,
    cancelRebindCode,
    tryClaimOrVerifyP2P,
    evaluateMessageAccess,
    getConfigCardContext,
  };
}
