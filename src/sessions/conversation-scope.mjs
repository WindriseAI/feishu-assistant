/**
 * 对话记忆归属（只决定「记忆」放在哪一份，不管设置）。
 *
 * - 私聊：沿用会话编号本身，旧的私聊记忆与原生会话照常续接。
 * - 群聊主时间线：按「群 + 发言人」各记各的，同事之间互不串。
 * - 群聊话题里：按「群 + 话题」记，同一个话题里的人共享这一份。
 *
 * 群级设置（用哪个 AI、模型、工作方式、代码目录、是否允许改文件）仍按群的会话编号存，
 * 这里生成的复合键只用于对话记忆、原生会话续接与排队。
 */

export const MEMORY_KEY_SEPARATOR = '#';
const USER_TAG = 'u:';
const THREAD_TAG = 't:';

function clean(value) {
  return String(value ?? '').trim();
}

export function buildGroupUserMemoryKey(chatId, openId) {
  const cid = clean(chatId);
  const uid = clean(openId);
  if (!cid) return '';
  if (!uid) return cid;
  return `${cid}${MEMORY_KEY_SEPARATOR}${USER_TAG}${uid}`;
}

export function buildGroupThreadMemoryKey(chatId, threadId) {
  const cid = clean(chatId);
  const tid = clean(threadId);
  if (!cid) return '';
  if (!tid) return cid;
  return `${cid}${MEMORY_KEY_SEPARATOR}${THREAD_TAG}${tid}`;
}

/** 某个群全部记忆键的公共前缀（负责人「清全群」时按它批量清）。 */
export function getGroupMemoryKeyPrefix(chatId) {
  const cid = clean(chatId);
  return cid ? `${cid}${MEMORY_KEY_SEPARATOR}` : '';
}

/** 从记忆键还原出真实的飞书会话编号（发消息只能用它）。 */
export function chatIdFromMemoryKey(memoryKey) {
  const key = clean(memoryKey);
  const idx = key.indexOf(MEMORY_KEY_SEPARATOR);
  return idx >= 0 ? key.slice(0, idx) : key;
}

export function isScopedMemoryKey(memoryKey) {
  return clean(memoryKey).includes(MEMORY_KEY_SEPARATOR);
}

/**
 * 根据一条飞书消息算出它的记忆归属。
 * 返回 { memoryKey, kind, chatId, threadId }：
 *   kind = 'p2p' | 'group_user' | 'group_thread' | 'group_shared'（群消息拿不到发言人时兜底）
 */
export function resolveMemoryScope(msg = {}) {
  const chatId = clean(msg.chatId);
  const isGroup = msg.chatType === 'group';
  if (!isGroup) {
    return { memoryKey: chatId, kind: 'p2p', chatId, threadId: '' };
  }
  const threadId = clean(msg.threadId);
  if (threadId) {
    return {
      memoryKey: buildGroupThreadMemoryKey(chatId, threadId),
      kind: 'group_thread',
      chatId,
      threadId,
    };
  }
  const senderOpenId = clean(msg.senderOpenId);
  if (senderOpenId) {
    return {
      memoryKey: buildGroupUserMemoryKey(chatId, senderOpenId),
      kind: 'group_user',
      chatId,
      threadId: '',
    };
  }
  return { memoryKey: chatId, kind: 'group_shared', chatId, threadId: '' };
}
