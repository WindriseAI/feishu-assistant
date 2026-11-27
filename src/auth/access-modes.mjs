/**
 * 「谁可以用这个助手」三档共享领域真源（DP2）。
 * 飞书设置卡（src/config-card.mjs）、负责人权限控制器（src/auth/owner-access.mjs）与
 * 本机网页引导页（src/onboarding/ui-page.mjs）单向从此读取，避免跨层反向依赖。
 */
export const ACCESS_MODES = Object.freeze(['solo', 'group_collab', 'org_open']);

export const DEFAULT_ACCESS_MODE = 'group_collab';

export const ACCESS_MODE_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'solo',
    label: '仅我自己',
    desc: '私聊和群聊都只回你一个人，最省额度',
    hint: '私聊和群聊都只回你一个人，同事发消息不会消耗你的额度',
  }),
  Object.freeze({
    id: 'group_collab',
    label: '群里同事可用',
    desc: '私聊只回你；群里同事艾特它能提问和报问题，改不了代码',
    hint: '私聊只回你；群里同事艾特可提问报问题，改代码只认你',
  }),
  Object.freeze({
    id: 'org_open',
    label: '同事私聊也可用',
    desc: '同事在群里和私聊都能日常提问，看不到你电脑路径也改不了代码',
    hint: '同事在群里和私聊都能日常提问，看不到你的电脑路径，改代码只认你',
  }),
]);

export function normalizeAccessMode(raw, fallback = DEFAULT_ACCESS_MODE) {
  const safeFallback = ACCESS_MODES.includes(fallback) ? fallback : DEFAULT_ACCESS_MODE;
  if (raw === undefined || raw === null) return safeFallback;
  const cleaned = String(raw).trim().toLowerCase();
  return ACCESS_MODES.includes(cleaned) ? cleaned : safeFallback;
}
