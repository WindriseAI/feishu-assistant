import { ACCESS_MODE_OPTIONS, DEFAULT_ACCESS_MODE, normalizeAccessMode } from './auth/access-modes.mjs';
import { HARNESS_LABELS, MODE_LABELS, PERMISSION_LABELS, getHarnessLabel } from './harnesses/labels.mjs';
import {
  TONE,
  buildBugActionElements,
  buildButtonGrid,
  buildButtonRow,
  buildCallbackButton,
  buildCardV2,
  buildCollapsiblePanel,
  buildDigestCard,
  buildFactPanel,
  buildListRow,
  buildNoteElement,
  buildReopenBugButton,
  buildSection,
  buildSelect,
  cjkSpace,
  resolveAiName,
} from './cards.mjs';

const CARD_SAFE_MAX_BYTES = 28 * 1024;
const MAX_ACTION_VALUE_BYTES = 960;

/** 兼容旧导出：模型名唯一真源是 labels.mjs。 */
export const FRIENDLY_HARNESS_LABELS = HARNESS_LABELS;

/** 汇总卡与单条操作区统一由 cards.mjs 提供，这里只做转出，避免两份实现各说各话。 */
export { buildBugActionElements, buildReopenBugButton };
export const buildDigestCardWithReopen = buildDigestCard;

const EXACT_SHORTCUT_MAP = Object.freeze({
  设置: { command: 'config', shortcut: '设置' },
  配置: { command: 'config', shortcut: '配置' },
  换AI: { command: 'harness', shortcut: '换AI' },
  换模型: { command: 'harness', shortcut: '换模型' },
  切换AI: { command: 'harness', shortcut: '切换AI' },
  新话题: { command: 'new', shortcut: '新话题' },
  新对话: { command: 'new', shortcut: '新对话' },
  新会话: { command: 'new', shortcut: '新会话' },
  清空记忆: { command: 'new', shortcut: '清空记忆' },
  重置对话: { command: 'new', shortcut: '重置对话' },
  历史: { command: 'sessions', shortcut: '历史' },
  历史对话: { command: 'sessions', shortcut: '历史对话' },
  历史会话: { command: 'sessions', shortcut: '历史会话' },
  继续对话: { command: 'sessions', shortcut: '继续对话' },
  接力: { command: 'sessions', shortcut: '接力' },
  状态: { command: 'status', shortcut: '状态' },
  帮助: { command: 'help', shortcut: '帮助' },
  停止: { command: 'stop', shortcut: '停止' },
  停: { command: 'stop', shortcut: '停' },
  换目录: { command: 'repo', shortcut: '换目录' },
  切项目: { command: 'repo', shortcut: '切项目' },
  撤回: { command: 'undo', shortcut: '撤回' },
  用量: { command: 'quota', shortcut: '用量' },
  额度: { command: 'quota', shortcut: '额度' },
  自检: { command: 'diagnose', shortcut: '自检' },
  诊断: { command: 'diagnose', shortcut: '诊断' },
});

function truncate(text, maxLen = 400) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxLen) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

export function canonicalizeHarnessId(rawId) {
  const cleaned = String(rawId || '').trim().toLowerCase();
  if (!cleaned) return '';
  if (cleaned === 'doubao-ark') return 'ark-coding-plan';
  return cleaned;
}

export function getFriendlyHarnessLabel(harnessId, fallbackName = '') {
  const id = canonicalizeHarnessId(harnessId);
  const fallback = String(fallbackName || '').trim();
  if (!id && !fallback) return HARNESS_LABELS.agy;
  return getHarnessLabel(id, fallback ? resolveAiName(fallback) : '');
}

function stripLeadingMentions(text) {
  let out = String(text || '').replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ');
  // Strip leading @mention tokens only when followed by whitespace and remaining text
  let prev;
  do {
    prev = out;
    out = out.replace(/^\s*@[^\s]+\s+/, '');
  } while (out !== prev);
  return out.trim();
}

/**
 * 精确全词中文口令识别：
 * 仅当去除首尾空白及前置 @机器人 后的整句精确匹配固定口令词时返回指令对象，
 * 绝不误伤包含相同关键词的正常长句（如「帮我看看这个设置怎么配」）。
 */
export function matchExactChineseShortcut(rawText) {
  if (typeof rawText !== 'string') return null;
  const cleaned = stripLeadingMentions(rawText);
  if (!cleaned || cleaned.length > 12) return null;

  // Allow optional whitespace between Chinese verb and "AI" (e.g. "换 AI") while staying exact
  const compact = cleaned.replace(/\s+/g, '');
  const normalizedKey = compact.replace(/ai$/i, 'AI');
  const matched = EXACT_SHORTCUT_MAP[normalizedKey];
  if (!matched) return null;

  return {
    command: matched.command,
    arg: '',
    shortcut: matched.shortcut,
  };
}

function sanitizeFlatScalarValue(rawValue) {
  const flat = {};
  for (const [key, val] of Object.entries(rawValue || {})) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      flat[key] = typeof val === 'string' ? val.trim() : val;
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(flat), 'utf8');
  if (bytes > MAX_ACTION_VALUE_BYTES) {
    throw new Error(`飞书卡片按钮回调载荷超过 ${MAX_ACTION_VALUE_BYTES} 字节上限`);
  }
  return flat;
}

function createElementIdGenerator() {
  const used = new Set();
  let seq = 0;
  return function nextId(prefix = 'btn') {
    const cleanPrefix = String(prefix || 'btn')
      .replace(/[^a-zA-Z0-9_]/g, '_')
      .replace(/^[^a-zA-Z]+/, 'b')
      .slice(0, 12);
    let candidate = '';
    do {
      seq += 1;
      candidate = `${cleanPrefix}_${seq}`.slice(0, 20);
    } while (used.has(candidate));
    used.add(candidate);
    return candidate;
  };
}

function scalarButton({ elementId, label, type = 'default', value, confirm = null }) {
  return buildCallbackButton({ elementId, label, type, value: sanitizeFlatScalarValue(value), confirm });
}

/** 电脑上已登录、能直接换过去的 AI（不含正在用的那个），按出现顺序，一个不截断。 */
function normalizeReadyHarnesses(harnesses, currentId) {
  const list = Array.isArray(harnesses) ? harnesses : [];
  const seen = new Set();
  const ready = [];

  for (const entry of list) {
    if (typeof entry === 'string') {
      const id = canonicalizeHarnessId(entry);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ready.push({ id, name: getFriendlyHarnessLabel(id) });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const id = canonicalizeHarnessId(entry.id || entry.harnessId);
    if (!id || seen.has(id)) continue;
    const status = String(entry.status || '').trim().toLowerCase();
    const isReady =
      status === 'ready' ||
      status === 'available' ||
      status === 'ok' ||
      entry.ready === true ||
      (!status && entry.installed !== false && (entry.loggedIn === true || entry.authenticated === true));
    if (!isReady) continue;
    seen.add(id);
    ready.push({
      id,
      name: getFriendlyHarnessLabel(id, entry.displayName || entry.label || entry.name),
    });
  }

  return ready.filter((item) => item.id !== currentId);
}

/**
 * 「谁可以用这个助手」三档，真源已下沉至 src/auth/access-modes.mjs（DP2），此处保留兼容转出。
 */
export { ACCESS_MODE_OPTIONS, DEFAULT_ACCESS_MODE, normalizeAccessMode };

const ACCESS_BUTTON_IDS = Object.freeze({
  solo: 'cfg_acc_solo',
  group_collab: 'cfg_acc_group',
  org_open: 'cfg_acc_org',
});

const VISITOR_HINTS = Object.freeze({
  group: '仅调整当前群聊用的 AI，代码修改与核心设置由负责人管理',
  dm: '仅调整你当前窗口用的 AI，不影响他人和全局设置',
  unbound: '尚未绑定负责人账号，请负责人在私聊发一句话或在电脑控制页完成认领',
});

/**
 * 三档使用范围画成一列可整行点按的选项：名字加粗，下面一行灰字说清后果，
 * 正在用的那一档染浅蓝打勾。说明就写在选项上，用不着再查文档。
 */
function buildAccessModeSection(accessMode) {
  const current = ACCESS_MODE_OPTIONS.find((opt) => opt.id === accessMode) || ACCESS_MODE_OPTIONS[1];
  const rows = ACCESS_MODE_OPTIONS.map((opt) =>
    buildListRow({
      elementId: ACCESS_BUTTON_IDS[opt.id],
      title: opt.label,
      meta: opt.desc,
      selected: opt.id === current.id,
      selectedLabel: '当前',
      value: sanitizeFlatScalarValue({ action: 'set_access_mode', accessMode: opt.id, from: 'config', scope: 'global' }),
    }),
  );
  return buildSection('谁可以用这个助手', rows, { spacing: '6px' });
}

/**
 * 飞书 Card JSON 2.0：「设置」控制面板卡。
 *
 * 从上到下：
 *   1. 卡头：「助手设置」，副标题说清改动影响谁，右侧标签亮在线状态；
 *   2. 概览板：回答的 AI、工作方式、改文件、记忆，四行一眼看清；
 *   3. 换个 AI：下拉列出电脑上全部已登录的 AI，几十个也不截断；
 *   4. 对话：换工作方式、开新对话；负责人私聊再加换代码目录、接着电脑上的对话；
 *   5. 谁可以用这个助手（只给负责人私聊）：三档整行点选；
 *   6. 折叠栏：代码目录、改文件权限、定时汇总（访客只给说明，不给开关）。
 *
 * 身份判定：只有确认是负责人本人且在私聊窗口时才是负责人视图。群聊一律按访客视图；
 * 调用方显式传 isAdmin: false 时，私聊也按访客视图，绝不露出代码目录与全局开关。
 * 不嵌套 form，单卡控制在 28KB 内。
 */
export function buildConfigCard(options = {}) {
  const online = options.online !== false && options.running !== false;
  const currentId = canonicalizeHarnessId(options.currentHarnessId || 'agy') || 'agy';
  const currentEntry = (Array.isArray(options.harnesses) ? options.harnesses : []).find(
    (entry) => entry && typeof entry === 'object' && canonicalizeHarnessId(entry.id || entry.harnessId) === currentId,
  );
  const activeLabel = getFriendlyHarnessLabel(
    currentId,
    options.currentHarnessName || currentEntry?.label || currentEntry?.displayName || currentEntry?.name,
  );
  const totalRounds = Math.max(0, Number(options.totalRounds || 0) || 0);
  const sessionMode = options.sessionMode === 'bug' ? 'bug' : 'chat';
  const allowEdits = Boolean(options.allowEdits);
  const isGroup = options.isGroup === true || options.chatType === 'group';
  // 老调用方不传 isAdmin 时私聊仍按负责人处理；一旦传了就严格按传入值，群聊永远不是负责人视图
  const isAdmin = isGroup ? false : options.isAdmin !== undefined ? Boolean(options.isAdmin) : true;
  const scope = options.scope === 'chat' || isGroup || !isAdmin ? 'chat' : 'global';
  const accessMode = normalizeAccessMode(options.accessMode);
  const ownerBound = options.ownerBound !== false;
  const visitorHint = isGroup ? VISITOR_HINTS.group : ownerBound ? VISITOR_HINTS.dm : VISITOR_HINTS.unbound;

  const switchable = normalizeReadyHarnesses(options.harnesses, currentId);
  // 只在极端长路径时收短路径；AI 名单永远完整列出。
  const presets = [{ maxRepoLen: 140 }, { maxRepoLen: 80 }, { maxRepoLen: 48 }];

  let card = null;
  for (const preset of presets) {
    const nextId = createElementIdGenerator();
    const elements = [];

    // 1. 概览板
    elements.push(
      buildFactPanel([
        ['回答的 AI', `**${activeLabel}**`],
        ['工作方式', MODE_LABELS[sessionMode]],
        ['改文件', allowEdits ? PERMISSION_LABELS.edits : PERMISSION_LABELS.readonly],
        ['记忆', totalRounds > 0 ? `记着前面 ${totalRounds} 轮，换 AI 也能接着聊` : '新话题，直接发消息就能开始'],
      ]),
    );

    // 2. 换个 AI
    const aiControls = [];
    if (switchable.length > 0) {
      aiControls.push(
        buildSelect({
          elementId: nextId('cfg_switch_ai'),
          placeholder: `换成别的 AI（${switchable.length} 个可选）`,
          options: switchable.map((alt) => ({ label: alt.name, value: alt.id })),
          value: sanitizeFlatScalarValue({ action: 'switch_harness', from: 'config', scope }),
        }),
      );
    } else {
      aiControls.push(buildNoteElement('电脑上暂时只有这一个 AI 能用，登录别的 AI 后点下面刷新。'));
    }
    aiControls.push(
      buildButtonRow([
        scalarButton({
          elementId: 'cfg_rescan',
          label: '刷新电脑上的 AI',
          type: 'text',
          value: { action: 'rescan_harnesses', from: 'config', scope },
        }),
      ]),
    );
    elements.push(buildSection('换个 AI 回答', aiControls, { spacing: '6px' }));

    // 3. 对话
    const nextMode = sessionMode === 'bug' ? 'chat' : 'bug';
    const sessionButtons = [
      scalarButton({
        elementId: 'cfg_mode_toggle',
        label: nextMode === 'bug' ? '切到排查改码' : '切回日常聊天',
        value: { action: 'toggle_mode', target: nextMode, from: 'config', scope },
      }),
      scalarButton({
        elementId: 'cfg_new_chat',
        label: '开新对话',
        value: { action: 'clear_context', from: 'config', scope },
        confirm:
          totalRounds > 0
            ? { title: '开一个新对话？', text: `前面 ${totalRounds} 轮记忆会清空，新的问题从头聊起。` }
            : null,
      }),
    ];
    if (isAdmin) {
      // 换目录与历史对话只有负责人在私聊里能用，别处画了也点不动，干脆不画。
      sessionButtons.push(
        scalarButton({
          elementId: 'cfg_repo_sw',
          label: '换代码目录',
          value: { action: 'open_repo_switcher', from: 'config', scope },
        }),
        scalarButton({
          elementId: 'cfg_sessions',
          label: '接着电脑上的对话',
          value: { action: 'open_sessions_card', from: 'config', scope },
        }),
      );
    }
    elements.push(buildSection('对话', buildButtonGrid(sessionButtons)));

    // 4. 谁可以用这个助手
    if (isAdmin) {
      elements.push(buildAccessModeSection(accessMode));
    }

    // 5. 折叠栏
    const panelElements = [];
    if (isAdmin) {
      const repoText = options.repoPath
        ? `\`${truncate(options.repoPath, preset.maxRepoLen)}\``
        : '未指定（纯聊天不需要）';
      const scheduleLabel = truncate(options.reportScheduleLabel || '工作日 10:00、18:00', 60);
      panelElements.push(
        buildFactPanel(
          [
            ['代码目录', repoText],
            ['改文件', allowEdits ? PERMISSION_LABELS.edits : PERMISSION_LABELS.readonly],
            ['定时汇总', `${scheduleLabel} · ${options.reportChatId ? '已选好接收窗口' : '还没选接收窗口'}`],
          ],
          { labelWidth: '64px' },
        ),
      );
      panelElements.push(
        ...buildButtonGrid([
          scalarButton({
            elementId: 'cfg_toggle_edits',
            label: allowEdits ? '恢复只读保护' : '允许直接改文件',
            value: {
              action: 'toggle_edits',
              target: allowEdits ? 'readonly' : 'edits',
              from: 'config',
              scope,
            },
            confirm: allowEdits
              ? null
              : {
                  title: '允许 AI 直接改原文件？',
                  text: '之后 AI 会直接写入代码目录里的文件。随时可以点「恢复只读保护」收回。',
                },
          }),
          scalarButton({
            elementId: 'cfg_bind_here',
            label: '汇总发到这里',
            value: { action: 'bind_report_chat', from: 'config', scope },
          }),
        ]),
      );
      panelElements.push(buildNoteElement('也可以发 /repo 加文件夹路径直接换目录'));
    } else {
      panelElements.push(
        buildFactPanel(
          [
            ['代码目录', '由负责人统一管理'],
            [
              '改文件',
              `${isGroup ? '群聊里' : '这个窗口里'}固定为${PERMISSION_LABELS.readonly}，只有负责人能在私聊里修改`,
            ],
          ],
          { labelWidth: '64px' },
        ),
      );
    }
    elements.push(
      buildCollapsiblePanel({
        elementId: 'cfg_more_panel',
        title: isAdmin ? '代码目录、改文件权限与定时汇总' : isGroup ? '群聊里的安全限制' : '这个窗口的安全限制',
        elements: panelElements,
      }),
    );

    elements.push(buildNoteElement(isAdmin ? '发「帮助」看全部口令' : visitorHint));

    card = buildCardV2({
      template: online ? TONE.control : TONE.attention,
      title: '助手设置',
      subtitle: isGroup ? '只影响本群' : isAdmin ? '你是负责人，改动对所有窗口生效' : '只影响你这个窗口',
      tags: [
        online ? { text: '在线', color: 'green' } : { text: '已暂停', color: 'orange' },
        ...(isGroup ? [{ text: '本群', color: 'neutral' }] : []),
      ],
      summary: cjkSpace(`助手设置 · 正在用${activeLabel}`),
      elements,
    });

    if (Buffer.byteLength(JSON.stringify(card), 'utf8') <= CARD_SAFE_MAX_BYTES) {
      break;
    }
  }

  return card;
}
