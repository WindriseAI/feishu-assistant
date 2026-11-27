import os from 'node:os';
import { HARNESS_LABELS, MODE_LABELS, PERMISSION_LABELS, PRODUCT_NAME, getHarnessLabel } from './harnesses/labels.mjs';
import { getEffortShortLabel, normalizeEffort } from './harnesses/model-catalog.mjs';

/**
 * 飞书互动卡片（Card JSON 2.0）视觉体系。
 *
 * 一套卡片，一种语气。整套卡片只用下面这几块积木拼出来，别处不再手搓结构：
 *
 *   卡头    标题说「这是什么」，副标题说「现在是什么情况」，右侧小标签说「状态」。
 *           标题永远短；状态不塞进标题，交给标签上色。
 *   概览板  浅灰底的一块「名片」，左列灰色小字是名目，右列是值，左右对齐，
 *           手机窄屏也不会挤成一团。每张卡最多一块，放在最上面，一眼看清现状。
 *   小节    灰色小字小节名 + 紧贴着的控件。小节之间靠留白分组，不靠分割线。
 *   按钮格  等宽两列铺满，窄屏依旧两列，按钮字永远不被截成省略号。
 *           一张卡最多一个实心主按钮，其余描边；危险动作用红色并二次确认。
 *   列表行  整行可点的圆角条（代码目录、历史对话）；正在用的那一行染浅蓝。
 *   下拉    「从很多里挑一个」一律用下拉（AI、模型、更多目录），几十个也不截断。
 *   折叠栏  低频信息与原始报错收进去，默认收起。
 *   脚注    最底部一行灰色小字，只放「顺便知道一下」。
 *
 * 卡头颜色语义（全项目统一，见 TONE）：
 *   蓝 控制面板   浅蓝 正在进行   靛蓝 历史与记忆   绿 完成
 *   橙 等你拍板或需要留意   红 失败   灰 已停下或已归档   青 运行状况
 *
 * 文案规矩：先说结论；零长短破折号；零工程黑话；名字一律从 labels.mjs 取。
 */

const BUG_STATUS_LABELS = Object.freeze({
  queued: '排队等查看',
  analyzing: '正在查原因',
  planned: '方案已出',
  reported: '等你确认',
  approved: '已批准，等待修改',
  fixing: '正在独立副本里修改',
  fixed: '已改好，等你验收',
  rejected: '已搁置',
  failed: '上次没改成，可重新批准',
});

/** 状态短名对应的字色：只有需要你留意的才上色，其余保持安静。 */
const BUG_STATUS_COLORS = Object.freeze({
  planned: 'orange',
  reported: 'orange',
  failed: 'red',
  fixed: 'green',
  fixing: 'blue',
  approved: 'blue',
});

const RISK_LABELS = Object.freeze({
  low: '低风险',
  medium: '中风险',
  high: '高风险',
});

/** 这些状态的问题还在等人拍板：卡片上给「批准修改 / 先不改」。 */
export const PENDING_BUG_STATUSES = Object.freeze(['planned', 'reported', 'failed']);
/** 已搁置的问题可以撤回，重新回到待确认。 */
export const REOPENABLE_BUG_STATUSES = Object.freeze(['rejected']);

const CARD_SAFE_MAX_BYTES = 28 * 1024;
const MAX_ACTION_VALUE_BYTES = 960;

/** 卡头颜色语义：同一种情况处处同一个颜色。 */
export const TONE = Object.freeze({
  control: 'blue',
  live: 'wathet',
  memory: 'indigo',
  done: 'green',
  attention: 'orange',
  danger: 'red',
  idle: 'grey',
  health: 'turquoise',
});

function truncate(text, maxLen = 600) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxLen) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

function byteLength(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

/**
 * 中英混排留白：只在汉字与英文/数字相邻处补一个空格。
 * 拼 AI 名时模板里不写空格，交给它决定：「Antigravity 正在想」「Codex 正在想」。
 * 只用于我们自己的短文案，不要拿来处理用户内容或代码。
 */
export function cjkSpace(text) {
  return String(text ?? '')
    .replace(/([一-鿿])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([一-鿿])/g, '$1 $2');
}

function isPending(bug) {
  return PENDING_BUG_STATUSES.includes(bug?.status);
}

export function getStatusLabel(status) {
  return BUG_STATUS_LABELS[status] || status || '未知';
}

export function getRiskLabel(risk) {
  return RISK_LABELS[String(risk || '').toLowerCase()] || '中风险';
}

/**
 * 别名到标准 id 的识别表。外部传进来的 AI 名可能是注册表英文名
 * （如 `Antigravity CLI`、`OpenAI Codex CLI`），统一折回词典里的叫法。
 * 顺序有讲究：「豆包编程版」要排在「火山方舟」前面。
 */
const AI_ALIAS_PATTERNS = Object.freeze([
  [/antigravity|反重力|^agy\b/i, 'agy'],
  [/coding\s*plan|豆包编程|doubao-ark/i, 'ark-coding-plan'],
  [/\bark\s*cli\b|arkcli|火山方舟/i, 'arkcli'],
  [/qwen|千问/i, 'qwen'],
  [/kimi/i, 'kimi'],
  [/codex/i, 'codex'],
  [/claude/i, 'claude'],
  [/gemini/i, 'gemini'],
  [/opencode/i, 'opencode'],
  [/qoder/i, 'qoder'],
]);

/**
 * 把任意来源的 AI 名（id、注册表英文名、`名字 (\`id\`)` 拼接串）统一成词典叫法。
 * 认不出来时原样返回（去掉反引号），不编造名字。
 */
export function resolveAiName(raw, fallback = '') {
  const text = String(raw ?? '').trim();
  if (!text) return fallback ? resolveAiName(fallback) : getHarnessLabel('');
  const idInParens = /\(\s*`?([\w-]+)`?\s*\)\s*$/.exec(text);
  if (idInParens && HARNESS_LABELS[idInParens[1].toLowerCase()]) {
    return HARNESS_LABELS[idInParens[1].toLowerCase()];
  }
  const bare = text.replace(/`/g, '').trim();
  if (HARNESS_LABELS[bare.toLowerCase()]) return HARNESS_LABELS[bare.toLowerCase()];
  for (const [pattern, id] of AI_ALIAS_PATTERNS) {
    if (pattern.test(bare)) return HARNESS_LABELS[id];
  }
  return truncate(bare, 32);
}

/* ------------------------------------------------------------------ */
/* 积木                                                                */
/* ------------------------------------------------------------------ */

/** 卡头右侧的状态小标签。color 取飞书标签色：neutral、blue、green、orange、red、indigo 等。 */
export function buildHeaderTag(text, color = 'neutral') {
  return {
    tag: 'text_tag',
    text: { tag: 'plain_text', content: truncate(text, 12) },
    color,
  };
}

/**
 * 整张卡的外壳。
 * subtitle：一行「现在是什么情况」；tags：最多 3 个状态小标签（字符串或 { text, color }）；
 * summary：会话列表里的预览文字，不给就用标题。
 */
export function buildCardV2({ template, title, subtitle = '', tags = [], elements, summary = '' }) {
  const header = {
    template: template || TONE.control,
    title: {
      tag: 'plain_text',
      content: truncate(title, 180),
    },
  };
  const cleanSubtitle = truncate(subtitle, 120);
  if (cleanSubtitle) {
    header.subtitle = { tag: 'plain_text', content: cleanSubtitle };
  }
  const tagList = (Array.isArray(tags) ? tags : [])
    .filter(Boolean)
    .slice(0, 3)
    .map((t) => (typeof t === 'string' ? buildHeaderTag(t) : buildHeaderTag(t.text, t.color)));
  if (tagList.length > 0) header.text_tag_list = tagList;

  const previewText = truncate(summary || [title, cleanSubtitle].filter(Boolean).join(' · '), 60);
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      ...(previewText ? { summary: { content: previewText } } : {}),
    },
    header,
    body: {
      direction: 'vertical',
      vertical_spacing: '14px',
      elements,
    },
  };
}

/** 灰色小字注脚：用来放「顺便知道一下」的信息，不和正文抢注意力。 */
export function buildNoteElement(content) {
  return {
    tag: 'markdown',
    content,
    text_size: 'notation',
  };
}

/** 正文段落。 */
export function buildText(content, { size = 'normal' } = {}) {
  return { tag: 'markdown', content: String(content ?? ''), text_size: size };
}

/** 灰色小节名：贴在一组控件正上方，告诉人这一组是干什么的。 */
export function buildSectionLabel(text) {
  return {
    tag: 'markdown',
    content: `<font color='grey'>${text}</font>`,
    text_size: 'notation',
  };
}

/**
 * 竖向小组：把「小节名 + 控件」或一串列表行包成一团，组内间距比组间更紧，
 * 靠留白而不是分割线分组。
 */
export function buildStack(elements, { spacing = '8px', elementId = '' } = {}) {
  const items = (Array.isArray(elements) ? elements : []).filter(Boolean);
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '0px',
    ...(elementId ? { element_id: elementId } : {}),
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_spacing: spacing,
        elements: items,
      },
    ],
  };
}

/** 一个小节：灰色小节名 + 紧贴着的控件。 */
export function buildSection(label, elements, { spacing = '8px' } = {}) {
  return buildStack([label ? buildSectionLabel(label) : null, ...(elements || [])], { spacing });
}

/**
 * 概览板：浅灰底的一块名片，左列灰色名目、右列值，严格左右对齐。
 * rows 形如 [['回答的 AI', 'Antigravity'], ['工作方式', '日常聊天']]，值为空的行自动不画。
 */
export function buildFactPanel(rows, { background = 'grey-50', labelWidth = '76px' } = {}) {
  const visible = (Array.isArray(rows) ? rows : []).filter(
    (row) => Array.isArray(row) && row[0] && String(row[1] ?? '').trim(),
  );
  if (visible.length === 0) return null;
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '0px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        background_style: background,
        padding: '12px 14px 12px 14px',
        vertical_spacing: '8px',
        elements: visible.map(([label, value]) => ({
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '12px',
          columns: [
            {
              tag: 'column',
              width: labelWidth,
              vertical_align: 'top',
              elements: [{ tag: 'markdown', content: `<font color='grey'>${label}</font>` }],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              vertical_align: 'top',
              elements: [{ tag: 'markdown', content: String(value) }],
            },
          ],
        })),
      },
    ],
  };
}

/** 浅色提示条：一句需要特别留意的话，用浅底色托住，比正文醒目、比卡头安静。 */
export function buildCallout(content, { tone = 'orange' } = {}) {
  const background = { orange: 'orange-50', red: 'red-50', green: 'green-50', blue: 'blue-50' }[tone] || 'grey-50';
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '0px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        background_style: background,
        padding: '10px 14px 10px 14px',
        elements: [{ tag: 'markdown', content }],
      },
    ],
  };
}

/**
 * 默认收起的折叠栏。只放展示内容和普通回调按钮，绝不放 form
 * （飞书 Card 2.0 规定 form 只能直接位于 body.elements 根下）。
 */
export function buildCollapsiblePanel({ elementId, title, elements, expanded = false }) {
  return {
    tag: 'collapsible_panel',
    element_id: elementId,
    expanded: Boolean(expanded),
    padding: '10px 12px 10px 12px',
    vertical_spacing: '8px',
    header: {
      title: {
        tag: 'plain_text',
        content: truncate(title, 60),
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
    elements,
  };
}

function buildBoundedCsvIds(ids, baseObj, fieldName) {
  const kept = [];
  for (const rawId of ids || []) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const trialCsv = kept.length > 0 ? `${kept.join(',')},${id}` : id;
    const trial = { ...baseObj, [fieldName]: trialCsv };
    if (Buffer.byteLength(JSON.stringify(trial), 'utf8') > MAX_ACTION_VALUE_BYTES) break;
    kept.push(id);
  }
  return kept.join(',');
}

function makeBoundedCallbackValue(baseValue, { digestId = '', optionalDigestIds = null } = {}) {
  const candidate = { ...baseValue };
  if (digestId) {
    candidate.digestId = String(digestId).slice(0, 48);
    return candidate;
  }
  if (Array.isArray(optionalDigestIds) && optionalDigestIds.length > 0) {
    const csv = buildBoundedCsvIds(optionalDigestIds, candidate, 'digestBugIdsCsv');
    if (csv) {
      return { ...candidate, digestBugIdsCsv: csv };
    }
  }
  return candidate;
}

/**
 * 回调按钮。type：primary_filled 实心主按钮（一张卡最多一个）、default 描边、
 * text 纯文字、danger 红色。confirm 给了就先弹二次确认。
 */
export function buildCallbackButton({ elementId, label, type = 'default', value, width = '', size = '', confirm = null }) {
  const safeId = /^[a-zA-Z][a-zA-Z0-9_]{0,19}$/.test(String(elementId || ''))
    ? String(elementId)
    : `btn_${Math.random().toString(36).slice(2, 10)}`;
  const button = {
    tag: 'button',
    element_id: safeId,
    type,
    text: { tag: 'plain_text', content: truncate(label, 48) },
    behaviors: [
      {
        type: 'callback',
        value,
      },
    ],
  };
  if (width) button.width = width;
  if (size) button.size = size;
  if (confirm && typeof confirm === 'object') {
    button.confirm = {
      title: { tag: 'plain_text', content: truncate(confirm.title || '确认一下', 48) },
      text: { tag: 'plain_text', content: truncate(confirm.text || '确定继续吗？', 160) },
    };
  }
  return button;
}

/** 一行自然宽度的按钮：只有一两个轻量按钮时用。 */
export function buildButtonRow(buttons) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: buttons.map((button) => ({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [button],
    })),
  };
}

/**
 * 等宽按钮格：两列（或三列）铺满整行，窄屏依旧保持列数，按钮字不会被截断。
 * 按钮多于一行时自动折行；最后一行落单的按钮占满整行。
 */
export function buildButtonGrid(buttons, { columns = 2 } = {}) {
  const list = (Array.isArray(buttons) ? buttons : []).filter(Boolean);
  const perRow = Math.max(1, Math.min(3, Number(columns) || 2));
  const rows = [];
  for (let i = 0; i < list.length; i += perRow) {
    const slice = list.slice(i, i + perRow);
    rows.push({
      tag: 'column_set',
      flex_mode: slice.length === 3 ? 'trisect' : slice.length === 2 ? 'bisect' : 'none',
      horizontal_spacing: '8px',
      columns: slice.map((button) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [{ ...button, width: 'fill' }],
      })),
    });
  }
  return rows;
}

/**
 * 整行可点的列表行（代码目录、历史对话、谁可以用这个助手）。
 * selected 的那一行染浅蓝并在名字后标「正在用」，其余是浅灰描边。
 */
export function buildListRow({ elementId, title, meta = '', selected = false, selectedLabel = '正在用', value, hoverTips = '' }) {
  const heading = selected
    ? `**${title}**　<font color='blue'>✓ ${selectedLabel}</font>`
    : `**${title}**`;
  const elements = [{ tag: 'markdown', content: heading }];
  if (meta) {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${meta}</font>`, text_size: 'notation' });
  }
  const row = {
    tag: 'interactive_container',
    width: 'fill',
    height: 'auto',
    background_style: selected ? 'blue-50' : 'default',
    has_border: true,
    border_color: selected ? 'blue-300' : 'grey-300',
    corner_radius: '8px',
    padding: '10px 12px 10px 12px',
    vertical_spacing: '2px',
    behaviors: [{ type: 'callback', value }],
    elements,
  };
  if (elementId && /^[a-zA-Z][a-zA-Z0-9_]{0,19}$/.test(String(elementId))) row.element_id = String(elementId);
  if (hoverTips) row.hover_tips = { tag: 'plain_text', content: truncate(hoverTips, 40) };
  return row;
}

/**
 * 下拉单选：「从很多里挑一个」专用。options 为 [{ label, value }]，value 必须是非空字符串。
 * 回调值放卡片无关的固定部分，用户选中的那一项由飞书放在 action.option 里回传。
 */
export function buildSelect({ elementId, placeholder, options, value, initialOption = '' }) {
  const opts = (Array.isArray(options) ? options : [])
    .filter((opt) => opt && String(opt.value ?? '').trim() && String(opt.label ?? '').trim())
    .map((opt) => ({
      text: { tag: 'plain_text', content: truncate(opt.label, 60) },
      value: String(opt.value),
    }));
  const select = {
    tag: 'select_static',
    element_id: elementId,
    width: 'fill',
    placeholder: { tag: 'plain_text', content: truncate(placeholder || '请选择', 40) },
    options: opts,
    behaviors: [{ type: 'callback', value }],
  };
  const cleanInitial = String(initialOption ?? '').trim();
  if (cleanInitial && opts.some((opt) => opt.value === cleanInitial)) {
    select.initial_option = cleanInitial;
  }
  return select;
}

/* ------------------------------------------------------------------ */
/* 问题登记与改码审批                                                  */
/* ------------------------------------------------------------------ */

/**
 * 「撤回」按钮：把已搁置的问题重新放回待确认。
 * 搁置不是删除，按下去能收回。
 */
export function buildReopenBugButton({ bugId, index = 1, digestId = '', optionalDigestIds = null } = {}) {
  const safeBugId = String(bugId || '').trim();
  if (!safeBugId) {
    throw new Error('buildReopenBugButton 需要提供非空 bugId');
  }
  return buildCallbackButton({
    elementId: `btn_reopen_${index}`,
    label: '撤回',
    type: 'default',
    value: makeBoundedCallbackValue({ action: 'reopen_bug', bugId: safeBugId }, { digestId, optionalDigestIds }),
  });
}

/**
 * 汇总卡里单条问题下方的操作区：
 *   待确认 -> 「批准修改」实心主按钮 + 「先不改」描边按钮，等宽两列；
 *   已搁置 -> 轻量「撤回」；
 *   其他状态 -> 不放按钮，进展已经写在状态里。
 */
export function buildBugActionElements(bug, { index = 1, digestId = '', allDigestIds = [] } = {}) {
  if (isPending(bug)) {
    return buildButtonGrid([
      buildCallbackButton({
        elementId: `btn_ok_${index}`,
        label: '批准修改',
        type: 'primary_filled',
        value: makeBoundedCallbackValue(
          { action: 'approve_bug', bugId: bug.id },
          { digestId, optionalDigestIds: allDigestIds },
        ),
      }),
      buildCallbackButton({
        elementId: `btn_skip_${index}`,
        label: '先不改',
        type: 'default',
        value: makeBoundedCallbackValue(
          { action: 'reject_bug', bugId: bug.id },
          { digestId, optionalDigestIds: allDigestIds },
        ),
      }),
    ]);
  }

  if (REOPENABLE_BUG_STATUSES.includes(bug?.status)) {
    return [
      buildButtonRow([
        buildReopenBugButton({ bugId: bug.id, index, digestId, optionalDigestIds: allDigestIds }),
      ]),
    ];
  }

  return [];
}

/**
 * 群聊与卡片路径展示脱敏：
 * 群聊仅显示文件夹名，避免暴露电脑负责人系统用户名或盘符绝对路径；私聊缩写主目录为 ~。
 */
export function formatDisplayRepoPath(repoPath, { isGroup = false, homeDir = os.homedir() } = {}) {
  const raw = String(repoPath || '').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/[\\/]+$/, '') || raw;
  if (isGroup) {
    const segments = cleaned.split(/[\\/]/).filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : cleaned;
  }
  const cleanHome = String(homeDir || '').trim().replace(/[\\/]+$/, '');
  if (!cleanHome) return raw;
  const isWinPath = cleanHome.includes('\\') || /^[a-zA-Z]:/.test(cleanHome);
  const normalizedRaw = isWinPath ? raw.toLowerCase() : raw;
  const normalizedHome = isWinPath ? cleanHome.toLowerCase() : cleanHome;
  if (normalizedRaw === normalizedHome) {
    return '~';
  }
  if (
    normalizedRaw.startsWith(`${normalizedHome}/`) ||
    normalizedRaw.startsWith(`${normalizedHome}\\`)
  ) {
    return `~${raw.slice(cleanHome.length)}`;
  }
  return raw;
}

/** 把文本里像文件路径的片段换成「某文件」，群里展示用。 */
export function scrubPathsForGroup(text) {
  const ext = '(?:m?js|cjs|ts|tsx|jsx|vue|py|java|go|rb|php|cs|css|scss|less|html|json|ya?ml|toml|sql|sh|ps1|bat|cmd|exe|dll|log|txt|ini|conf|cfg|md|docx?|xlsx?)';
  const scrubPart = (part) =>
    part
      .replace(/(?<![\w/:])[A-Za-z]:[\\/][^\s，。；、,;）)」]+/g, '（某目录）')
      .replace(/(?<![\w/:])(?:~|\/home|\/Users|\/opt|\/var|\/srv|\/data|\/root|\/mnt)\/[^\s，。；、,;）)」]+/g, '（某目录）')
      .replace(new RegExp(`(?<![\\w/:])(?:[\\w.@-]+[\\\\/])+[\\w.@-]+\\.${ext}\\b`, 'gi'), '（某文件）')
      .replace(/(?<![\w/:])(?:src|lib|app|apps|packages|test|tests|config|scripts|server|client|components|pages)[\\/][\w@-]+[\\/.][\w.@\\/-]+/g, '（某文件）')
      // 三段以上的相对路径（internal/payments/handler）；A/B、TCP/IP、and/or、read/write 不动
      .replace(/(?<![\w/:])[a-z][\w.-]*(?:\/[\w.-]+){2,}/g, '（某文件）')
      .replace(new RegExp(`(?<![\\w/.])[\\w-]+\\.${ext}\\b`, 'gi'), '（某文件）');
  // 网址原样保留，只遮网址以外的部分
  return String(text ?? '')
    .split(/(https?:\/\/[^\s，。；、）)」]+)/)
    .map((part, idx) => (idx % 2 === 1 ? part : scrubPart(part)))
    .join('');
}

function formatFiles(files, maxLen) {
  if (!Array.isArray(files) || files.length === 0) return '';
  return truncate(files.map((f) => `\`${f}\``).join('、'), maxLen);
}

function colorize(text, color) {
  return color ? `<font color='${color}'>${text}</font>` : text;
}

/** 单条问题的眉头：编号 · 风险 · 状态。只有高风险与需要你动手的状态上色。 */
/** 群里 / 同事能看到的那句描述：只用报告人原话并遮掉路径；AI 的分析摘要只给负责人看。 */
function bugHeadline(bug, max, isGroup) {
  if (isGroup) return truncate(scrubPathsForGroup(String(bug?.rawText || '')), max);
  return truncate(bug?.plan?.summary || bug?.rawText, max);
}

function renderBugEyebrow(bug, { showRisk = true } = {}) {
  const parts = [`**${bug.id}**`];
  if (showRisk && isPending(bug)) {
    const risk = getRiskLabel(bug.plan?.risk);
    parts.push(String(bug.plan?.risk || '').toLowerCase() === 'high' ? colorize(risk, 'red') : colorize(risk, 'grey'));
  }
  parts.push(colorize(getStatusLabel(bug.status), BUG_STATUS_COLORS[bug.status] || 'grey'));
  if (bug.reportCount > 1) parts.push(colorize(`被提到 ${bug.reportCount} 次`, 'grey'));
  return parts.join('　');
}

/**
 * 待拍板的问题：一块浅灰名片，眉头 + 一句话现象 + 原因/怎么改/涉及文件，下面紧跟两个等宽按钮。
 * 已拍过板的问题只留一行，把注意力让给还在等你决定的那几条。
 */
function renderBugBlock(bug, preset, { isGroup = false, index = 1, digestId = '', allDigestIds = [] } = {}) {
  const plan = bug.plan || {};
  const summary = bugHeadline(bug, preset.summaryMax, isGroup) || '暂无描述';

  if (!isPending(bug)) {
    return [
      buildStack(
        [
          { tag: 'markdown', content: `${renderBugEyebrow(bug)}\n${summary}` },
          ...buildBugActionElements(bug, { index, digestId, allDigestIds }),
        ],
        { spacing: '6px' },
      ),
    ];
  }

  const fixPlanText = Array.isArray(plan.fixPlan) ? plan.fixPlan.join('；') : plan.fixPlan;
  // 群里看到的版本不带涉及文件、代码目录这类内部信息。
  const displayRepo = isGroup ? '' : formatDisplayRepoPath(bug.repoPath, { isGroup });
  // 群里的版本连 AI 写的正文里的文件路径也遮掉。
  const scrub = (text) => (isGroup ? scrubPathsForGroup(text) : text);
  const facts = buildFactPanel(
    [
      ['原因', plan.rootCause ? truncate(scrub(plan.rootCause), preset.causeMax) : ''],
      ['怎么改', fixPlanText ? truncate(scrub(fixPlanText), preset.planMax) : ''],
      ['涉及文件', isGroup ? '' : formatFiles(plan.files, 300)],
      ['代码目录', displayRepo ? `\`${truncate(displayRepo, 160)}\`` : ''],
    ],
    { labelWidth: '64px' },
  );
  return [
    buildStack(
      [
        { tag: 'markdown', content: renderBugEyebrow(bug) },
        { tag: 'markdown', content: `**${summary}**` },
        facts,
        ...buildBugActionElements(bug, { index, digestId, allDigestIds }),
      ],
      { spacing: '8px' },
    ),
  ];
}

function buildApproveAllValue(visiblePendingIds, allDigestIds, digestId) {
  if (digestId) {
    return { action: 'approve_all', bugId: 'ALL', digestId: String(digestId).slice(0, 48) };
  }
  const base = { action: 'approve_all', bugId: 'ALL' };
  const bugIdsCsv = buildBoundedCsvIds(visiblePendingIds, base, 'bugIdsCsv');
  return makeBoundedCallbackValue(
    bugIdsCsv ? { ...base, bugIdsCsv } : base,
    { optionalDigestIds: allDigestIds },
  );
}

function renderDigestElements(list, pendingCount, preset, { digestId = '', aiName = '', isGroup = false, sourceNote = '' }) {
  // 等你拍板的排在前面，已处理过的垫后：注意力先给还要你决定的那几条。
  const ordered = [...list.filter(isPending), ...list.filter((bug) => !isPending(bug))];
  const visible = ordered.slice(0, preset.maxItems);
  const allDigestIds = visible.map((item) => item.id);

  const elements = [
    buildText(
      pendingCount > 0
        ? cjkSpace(`原因都查清了，还没动任何文件。点「批准修改」后，${aiName || '助手'}会在一份独立副本里改好，再请你验收。`)
        : '这一批都处理过了，下面是每条的最新进展。',
    ),
  ];
  if (sourceNote) {
    elements.push(buildNoteElement(truncate(sourceNote, 360)));
  }

  visible.forEach((bug, idx) => {
    if (idx > 0) elements.push({ tag: 'hr' });
    elements.push(...renderBugBlock(bug, preset, { isGroup, index: idx + 1, digestId, allDigestIds }));
  });

  if (list.length > visible.length) {
    elements.push(buildNoteElement(`还有 ${list.length - visible.length} 条没放下，发 /list 查看全部。`));
  }

  // 批量批准是重动作：只在真有两条以上待批时出现，放在最底部，用描边按钮，不和单条主按钮抢眼。
  const visiblePendingIds = visible.filter(isPending).map((b) => b.id);
  if (visiblePendingIds.length >= 2) {
    elements.push({ tag: 'hr' });
    elements.push(
      buildButtonRow([
        buildCallbackButton({
          elementId: 'btn_ok_all',
          label: `全部批准（${visiblePendingIds.length} 条）`,
          type: 'default',
          value: buildApproveAllValue(visiblePendingIds, allDigestIds, digestId),
          confirm: {
            title: `一次批准 ${visiblePendingIds.length} 条修改？`,
            text: '每条都会在独立副本里改，改好后逐条请你验收，原来的代码不受影响。',
          },
        }),
      ]),
    );
  }

  return elements;
}

/**
 * 代码修改方案汇总卡。
 * options.activeHarnessId / activeHarnessName 可选：给了就在导语里点名由哪个 AI 来改。
 */
export function buildDigestCard(bugs, options = {}) {
  const list = Array.isArray(bugs) ? bugs : [];
  const digestId = String(options.digestId || '').trim();
  const aiName =
    options.activeHarnessId || options.activeHarnessName
      ? resolveAiName(options.activeHarnessName || options.activeHarnessId, options.activeHarnessId)
      : '';
  const pendingCount = list.filter(isPending).length;

  const presets = [
    { summaryMax: 240, causeMax: 360, planMax: 420, maxItems: 18 },
    { summaryMax: 160, causeMax: 220, planMax: 260, maxItems: 12 },
    { summaryMax: 120, causeMax: 140, planMax: 160, maxItems: 8 },
    { summaryMax: 80, causeMax: 100, planMax: 120, maxItems: 5 },
  ];

  const title = pendingCount > 0 ? `${pendingCount} 个修改方案等你确认` : '修改方案进展';
  const subtitleParts = [];
  if (options.slotLabel) subtitleParts.push(String(options.slotLabel));
  subtitleParts.push(pendingCount > 0 ? `本批共 ${list.length} 条` : `共 ${list.length} 条，都处理过了`);

  let card = null;
  for (const preset of presets) {
    card = buildCardV2({
      template: pendingCount > 0 ? TONE.attention : TONE.done,
      title,
      subtitle: subtitleParts.join(' · '),
      tags: pendingCount > 0 ? [{ text: '等你拍板', color: 'orange' }] : [{ text: '已处理', color: 'green' }],
      elements: renderDigestElements(list, pendingCount, preset, {
        digestId,
        aiName,
        isGroup: Boolean(options.isGroup),
        sourceNote: String(options.sourceNote || '').trim(),
      }),
    });
    if (byteLength(card) <= CARD_SAFE_MAX_BYTES) {
      break;
    }
  }

  return card;
}

const DECISION_COPY = Object.freeze({
  approved: '已批准。马上在独立副本里修改，改好会发卡片请你验收。',
  fixing: '正在独立副本里修改，原来的代码不受影响。',
  fixed: '已经改好，等你验收。',
  rejected: '已搁置，没有改动任何代码。改主意了就点「撤回」。',
});

const DECISION_TONE = Object.freeze({
  approved: TONE.control,
  fixing: TONE.live,
  fixed: TONE.done,
  rejected: TONE.idle,
});

export function buildBugDecisionCard(bug, message, { isGroup = false } = {}) {
  const status = bug?.status;
  const template = DECISION_TONE[status] || TONE.attention;
  const elements = [];
  const summary = bugHeadline(bug, 240, isGroup);
  if (summary) elements.push(buildCallout(`**${summary}**`, { tone: 'grey' }));
  elements.push(buildText(DECISION_COPY[status] || String(message || '').trim() || getStatusLabel(status)));
  if (REOPENABLE_BUG_STATUSES.includes(status) && bug?.id) {
    elements.push(buildButtonRow([buildReopenBugButton({ bugId: bug.id })]));
  }
  return buildCardV2({
    template,
    title: getStatusLabel(status),
    subtitle: bug?.id || '代码问题',
    elements,
  });
}

/**
 * 改码完成结果卡。
 * 成功：绿卡，一句话结论 + 名片（问题、改了哪些文件）+ AI 的说明；统计和副本位置收进折叠栏。
 * 失败：红卡，问题 + 卡在哪 + 下一步怎么办。
 */
export function buildFixResultCard(bug, options = {}) {
  const result = bug.fixResult || {};
  const ok = bug.status === 'fixed' && !result.error;
  const isGroup = Boolean(options.isGroup);
  const summary = bugHeadline(bug, 240, isGroup);
  const elements = [];
  const changedFiles = Array.isArray(result.changedFiles) ? result.changedFiles : [];

  if (ok) {
    elements.push(
      buildText(
        isGroup
          ? '改好了，原来的代码没有动，等负责人验收。'
          : result.branch
          ? `在独立副本 \`${result.branch}\` 里改好了，原来的代码没有动。看过没问题再合并。`
          : '这个目录不是 Git 仓库，改动直接写进了原文件，请尽快检查一遍。',
      ),
    );
    elements.push(
      buildFactPanel([
        ['问题', summary],
        [
          '改了',
          changedFiles.length === 0
            ? '没有发现文件改动'
            : isGroup
              ? `${changedFiles.length} 个文件`
              : changedFiles.slice(0, 20).map((f) => `\`${f}\``).join('\n'),
        ],
      ]),
    );
    // 群版不放 AI 的修复说明（常带文件路径和实现细节）。
    if (result.responseSummary && !isGroup) {
      elements.push(buildSection('AI 的说明', [buildText(truncate(result.responseSummary, 900))]));
    }
  } else {
    elements.push(
      buildFactPanel([
        ['问题', summary],
        ['卡在哪', isGroup ? '这次没改成，负责人会再看看' : truncate(result.error || '没有拿到具体原因', 700)],
      ]),
    );
    elements.push(buildNoteElement('可以补充说明后重新登记，或发 /list 看看其他问题的进展。'));
  }

  const detailLines = [];
  if (!ok && result.branch && !isGroup) detailLines.push(`**独立副本**：\`${result.branch}\``);
  if (result.worktreePath) {
    const displayWorktree = isGroup ? '' : formatDisplayRepoPath(result.worktreePath, { isGroup });
    if (displayWorktree) {
      detailLines.push(`**副本位置**：\`${truncate(displayWorktree, 200)}\``);
    }
  }
  if (ok && result.diffStat && !isGroup) detailLines.push(`**改动统计**：\n\`\`\`\n${truncate(result.diffStat, 800)}\n\`\`\``);
  if (detailLines.length > 0) {
    elements.push(
      buildCollapsiblePanel({
        elementId: 'fix_detail_panel',
        title: ok ? '改动统计与副本位置' : '副本位置',
        elements: [{ tag: 'markdown', content: detailLines.join('\n') }],
      }),
    );
  }

  return buildCardV2({
    template: ok ? TONE.done : TONE.danger,
    title: ok ? (isGroup ? '改好了，等负责人验收' : '改好了，等你验收') : '这次没改成',
    subtitle: bug.id,
    tags: ok
      ? [{ text: changedFiles.length > 0 ? `${changedFiles.length} 个文件` : '无改动', color: 'green' }]
      : [{ text: isGroup ? '负责人会再看看' : '需要你看一眼', color: 'red' }],
    elements,
  });
}

/* ------------------------------------------------------------------ */
/* 日常对话                                                            */
/* ------------------------------------------------------------------ */

export function buildChatReplyCard(content, options = {}) {
  return buildCardV2({
    template: options.template || TONE.live,
    title: options.title || '回复',
    subtitle: options.subtitle || '',
    elements: [
      {
        tag: 'markdown',
        content: String(content || '').trim() || '这次没有返回文字内容，可以换个说法再问一次。',
      },
    ],
  });
}

function formatModelLine(activeModel, activeEffort) {
  const parts = [];
  if (activeModel) parts.push(truncate(activeModel, 80));
  const effort = normalizeEffort(activeEffort);
  if (effort) parts.push(getEffortShortLabel(effort));
  return parts.join(' · ');
}

/** 思考中进度卡：卡头说谁在想，正文一句进度，底部一个轻量「停止」。 */
export function buildWorkingProgressCard({
  runId = '',
  chatId = '',
  harnessLabel = '',
  activeModel = '',
  activeEffort = '',
  stageText = '',
  title = '',
} = {}) {
  const aiName = resolveAiName(harnessLabel, 'agy');
  const value = {
    action: 'cancel_active_run',
    ...(runId ? { runId: String(runId).slice(0, 48) } : {}),
    ...(chatId ? { chatId: String(chatId).slice(0, 64) } : {}),
  };

  const elements = [
    buildText(String(stageText || '').trim() || '想好之后，回答会直接出现在这张卡片里。'),
    buildButtonRow([
      buildCallbackButton({
        elementId: 'btn_stop_run',
        label: '停止本次任务',
        type: 'default',
        size: 'small',
        value,
      }),
    ]),
  ];

  return buildCardV2({
    template: TONE.live,
    title: title || cjkSpace(`${aiName}正在想…`),
    subtitle: formatModelLine(activeModel, activeEffort),
    tags: [{ text: '进行中', color: 'blue' }],
    elements,
  });
}

export function buildCancelledCard({ harnessLabel = '', reason = '' } = {}) {
  const aiName = resolveAiName(harnessLabel, 'agy');
  return buildCardV2({
    template: TONE.idle,
    title: '已停止本次任务',
    elements: [
      buildText(String(reason || '').trim() || cjkSpace(`已让${aiName}停下，可以直接发新的问题。`)),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* 欢迎、帮助、状态                                                    */
/* ------------------------------------------------------------------ */

const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六', '日'];

function formatReportSchedule(times, weekdays) {
  const timeText = String(times || '10:00,18:00')
    .split(/[,，\s]+/)
    .filter(Boolean)
    .join('、');
  const days = String(weekdays || '1,2,3,4,5')
    .split(/[,，\s]+/)
    .map((d) => Number(d))
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 7)
    .map((d) => (d === 7 ? 0 : d));
  const unique = [...new Set(days)].sort((a, b) => a - b);
  let dayText = '';
  if (unique.join(',') === '1,2,3,4,5') dayText = '工作日';
  else if (unique.length === 7) dayText = '每天';
  else if (unique.length > 0) dayText = `每周${unique.map((d) => WEEKDAY_NAMES[d]).join('、')}`;
  else dayText = '工作日';
  return `${dayText} ${timeText}`;
}

/** 口令清单：一行一个，口令加粗在左，用途灰字在右。 */
function renderCommandLines(pairs) {
  return pairs.map(([cmd, desc]) => `**${cmd}**　<font color='grey'>${desc}</font>`).join('\n');
}

const SHORTCUT_GROUPS = Object.freeze([
  Object.freeze({
    label: '聊天',
    items: Object.freeze([
      ['新对话', '清空记忆，重新开始'],
      ['历史', '找回电脑上的对话接着聊'],
      ['停止', '让正在回答的 AI 停下'],
    ]),
  }),
  Object.freeze({
    label: '换 AI 与设置',
    items: Object.freeze([
      ['设置', '打开控制面板'],
      ['换AI', '换回答用的 AI、模型和思考深度'],
      ['自检', '排查电脑上的 AI 为什么连不上'],
      ['用量', '看今天用了多少'],
    ]),
  }),
  Object.freeze({
    label: '代码',
    items: Object.freeze([
      ['换目录', '换要看或要改的代码文件夹'],
      ['撤回', '撤回 AI 刚才的代码改动'],
      ['状态', '看在线情况和手上的活'],
    ]),
  }),
]);

export function buildHelpCard(config = {}) {
  const defaultMode = config.defaultDmMode === 'bug' ? 'bug' : 'chat';
  const modeLine =
    defaultMode === 'chat'
      ? `现在是**${MODE_LABELS.chat}**。发报错或截图时，如果设好了代码目录，会先查原因、出方案，等你批准才改代码。`
      : `现在是**${MODE_LABELS.bug}**。直接发的消息会登记成问题并先查原因；只想聊天就在前面加 /ask。`;

  const advanced = [
    ['/bug 描述', '登记一个代码问题，可以带截图或文件'],
    ['/ask 问题', '直接问 AI，不登记问题'],
    ['/report', '马上发一张待确认方案汇总'],
    ['/bind', '以后的定时汇总都发到当前窗口'],
    ['/list', '看最近登记的问题和进展'],
    ['/repo 路径', '换当前聊天用的代码目录'],
    ['/mode chat 或 /mode bug', '换工作方式'],
    ['/mode edits 或 /mode readonly', '允许直接改文件，或恢复只读保护'],
    ['/resume', '额度恢复后，让暂停的排查继续'],
  ];

  return buildCardV2({
    template: TONE.control,
    title: `${PRODUCT_NAME}怎么用`,
    subtitle: '直接打字、发截图、语音或文件就能聊',
    elements: [
      buildText(`群里记得先 @ 我。${modeLine}`),
      ...SHORTCUT_GROUPS.map((group) =>
        buildSection(group.label, [{ tag: 'markdown', content: renderCommandLines(group.items) }], { spacing: '6px' }),
      ),
      buildCollapsiblePanel({
        elementId: 'help_more_panel',
        title: '更多斜杠口令：排查改码、代码目录、汇总推送',
        elements: [{ tag: 'markdown', content: renderCommandLines(advanced) }],
      }),
      buildNoteElement(`口令直接发就行，不用加斜杠 · 定时汇总：${formatReportSchedule(config.reportTimes, config.reportWeekdays)}`),
    ],
  });
}

/**
 * 新用户欢迎引导卡。
 * 先打招呼并点明正在用哪个 AI，再给负责人三个「第一步」按钮，最后是四个最常用的口令。
 * 只有负责人私聊才出现按钮：同事点了也会被拦，干脆不画。
 */
export function buildWelcomeCard({ activeHarnessLabel = '', autoClaimedFirstOwner = false, isOwnerP2P = false, chatId = '' } = {}) {
  const aiName = resolveAiName(activeHarnessLabel, 'agy');
  const elements = [];
  if (autoClaimedFirstOwner) {
    elements.push(
      buildCallout('**你已经是这个助手的负责人。** 只有你授权的人才能让我改代码或动电脑上的设置。', { tone: 'blue' }),
    );
  }
  elements.push(buildText('我已经连上你的电脑。直接发文字、截图、语音或文件就能开始，群里记得先 @ 我。'));

  if (isOwnerP2P) {
    const cid = chatId ? { chatId: String(chatId).slice(0, 64) } : {};
    elements.push(
      buildSection('先做这一步', [
        ...buildButtonGrid([
          buildCallbackButton({
            elementId: 'btn_start_repo',
            label: '选择代码目录',
            type: 'primary_filled',
            value: { action: 'open_repo_switcher', ...cid },
          }),
          buildCallbackButton({
            elementId: 'btn_start_sess',
            label: '接着电脑上的对话',
            type: 'default',
            value: { action: 'open_sessions_card', ...cid },
          }),
        ]),
        ...buildButtonGrid([
          buildCallbackButton({
            elementId: 'btn_start_diag',
            label: '检查电脑上的 AI',
            type: 'default',
            value: { action: 'diagnose_harnesses', ...cid },
          }),
        ]),
      ]),
    );
  }

  elements.push(
    buildSection(
      '常用口令，直接发就行',
      [
        {
          tag: 'markdown',
          content: renderCommandLines([
            ['设置', '换 AI、工作方式和谁可以用'],
            ['换AI', '挑电脑上已登录的 AI 和模型'],
            ['换目录', '指定要看或要改的代码文件夹'],
            ['新对话', '清空前文，另起话题'],
          ]),
        },
      ],
      { spacing: '6px' },
    ),
  );
  elements.push(buildNoteElement('随时发「帮助」查看完整说明'));

  return buildCardV2({
    template: TONE.control,
    title: autoClaimedFirstOwner ? '欢迎使用飞书助手' : `欢迎使用${PRODUCT_NAME}`,
    subtitle: cjkSpace(`正在用${aiName}`),
    tags: autoClaimedFirstOwner ? [{ text: '已绑定', color: 'green' }] : [{ text: '在线', color: 'green' }],
    elements,
  });
}

function describeConnection(state) {
  const raw = String(state || '').trim();
  if (!raw) return { text: '在线', tag: '在线', color: 'green' };
  if (/已连接|connected|^open$|ready|运行中/i.test(raw) && !/disconnected|未连接/i.test(raw)) {
    return { text: '在线', tag: '在线', color: 'green' };
  }
  if (/连接中|connecting|reconnect/i.test(raw)) return { text: '正在重新连接飞书', tag: '重连中', color: 'orange' };
  if (/未连接|已停止|disconnected|closed|stopped/i.test(raw)) {
    return { text: '和飞书断开了，稍后会自动重连', tag: '已断开', color: 'red' };
  }
  return { text: raw, tag: '在线', color: 'green' };
}

function describeReadyList(raw) {
  const names = String(raw || '')
    .split(/[、,，]/)
    .map((part) => part.trim())
    .filter((part) => part && part !== '暂无')
    .map((part) => resolveAiName(part));
  return [...new Set(names)];
}

const BUG_BUCKETS = Object.freeze([
  { keys: ['queued', 'analyzing'], label: '在查原因' },
  { keys: ['planned', 'reported'], label: '等你确认', color: 'orange' },
  { keys: ['approved', 'fixing'], label: '正在修改' },
  { keys: ['fixed'], label: '已改好', color: 'green' },
  { keys: ['rejected'], label: '已搁置' },
  { keys: ['failed'], label: '没改成', color: 'red' },
]);

/**
 * 当前状态卡。
 * 卡头标签一眼看在线与否；被暂停时最上面一条橙色提示说清原因和下一步；
 * 下面一块名片列现状，空的行不画。
 */
export function buildStatusCard(snapshot = {}) {
  const counts = snapshot.counts || {};
  const isGroup = Boolean(snapshot.isGroup);
  const connection = describeConnection(snapshot.connectionState);
  const elements = [];

  if (snapshot.quotaPaused) {
    const rawPauseReason = String(snapshot.quotaPauseReason || '').trim();
    const isDailyLimit = /今日.*上限|今日次数/.test(rawPauseReason);
    let pauseText;
    if (isDailyLimit) {
      pauseText = `**今日次数已满，已自动暂停。** ${truncate(rawPauseReason, 120)}。额度恢复后发 /resume 继续。`;
    } else if (rawPauseReason) {
      pauseText = `**当前模型限流或额度暂不可用。** ${truncate(rawPauseReason, 120)}。可发「换AI」切换备用 AI，或恢复后发 /resume 继续。`;
    } else {
      pauseText = '**已暂停自动排队。** 当前模型暂时不可用，可发「设置」换用其他 AI，或恢复后发 /resume 继续。';
    }
    elements.push(buildCallout(pauseText, { tone: 'orange' }));
  }

  let aiLine = '';
  if (snapshot.activeHarness) {
    const parts = [`**${resolveAiName(snapshot.activeHarness)}**`];
    const modelLine = formatModelLine(snapshot.activeModel, snapshot.activeEffort);
    if (modelLine) parts.push(`<font color='grey'>${modelLine}</font>`);
    aiLine = parts.join('　');
  }

  const readyNames = describeReadyList(snapshot.readyHarnesses);
  const modeLabel = snapshot.sessionMode === 'bug' ? MODE_LABELS.bug : MODE_LABELS.chat;
  const editLabel = snapshot.allowEdits ? PERMISSION_LABELS.edits : PERMISSION_LABELS.readonly;
  // 群里和同事私聊连文件夹名也不显示，只说有没有指定。
  const shownRepo = isGroup ? (String(snapshot.repoPath || '').trim() ? '已指定' : '') : formatDisplayRepoPath(snapshot.repoPath, { isGroup });

  let usageLine = '';
  if (snapshot.dailyUsage) {
    const limitPart = snapshot.maxDailyRuns > 0 ? ` / ${snapshot.maxDailyRuns}` : '';
    usageLine = `${snapshot.dailyUsage.runs ?? 0}${limitPart} 次`;
  }

  const queueLength = Number(snapshot.queueLength) || 0;
  const activeTask = String(snapshot.activeTask || '').trim();
  let workLine = '';
  if ((activeTask && activeTask !== '空闲') || queueLength > 0) {
    const doing = activeTask && activeTask !== '空闲' ? `正在处理：${truncate(activeTask, 80)}` : '马上开始';
    workLine = `${doing}${queueLength > 0 ? `，后面还排着 ${queueLength} 个` : ''}`;
  }

  const bugParts = BUG_BUCKETS.map(({ keys, label, color }) => {
    const n = keys.reduce((sum, key) => sum + (Number(counts[key]) || 0), 0);
    return n > 0 ? colorize(`${label} ${n} 条`, color) : '';
  }).filter(Boolean);

  let reportLine = '';
  const hasNextReport = snapshot.nextReportTime && snapshot.nextReportTime !== '未配置';
  if (hasNextReport || snapshot.reportChatId) {
    const where = snapshot.reportChatId ? '发到已绑定的窗口' : '还没选接收窗口，在想接收的窗口发 /bind';
    reportLine = `${hasNextReport ? `下次 ${snapshot.nextReportTime}，` : ''}${where}`;
  }

  elements.push(
    buildFactPanel([
      // 在线时卡头标签已经说了，这一行只在出状况时才出现。
      ['在线状态', connection.tag === '在线' ? '' : connection.text],
      ['正在用', aiLine],
      ['能用的 AI', readyNames.length > 0 ? `${readyNames.join('、')}　<font color='grey'>共 ${readyNames.length} 个</font>` : ''],
      ['工作方式', `${modeLabel} · ${editLabel}`],
      ['代码目录', shownRepo ? (isGroup ? shownRepo : `\`${truncate(shownRepo, 160)}\``) : '未指定（纯聊天不需要）'],
      ['今日对话', usageLine],
      ['手上的活', workLine],
      ['代码问题', bugParts.join(' · ')],
      ['定时汇总', reportLine],
      ['多维表格', snapshot.bitableEnabled ? '同步已启用' : ''],
    ]),
  );
  elements.push(buildNoteElement('发「设置」打开控制面板 · 发「换AI」换回答的 AI · 发「帮助」看说明'));

  return buildCardV2({
    template: snapshot.quotaPaused ? TONE.attention : TONE.health,
    title: '助手状态',
    subtitle: connection.tag === '在线' ? '一切正常' : connection.text,
    tags: [
      { text: connection.tag, color: connection.color },
      ...(snapshot.quotaPaused ? [{ text: '已暂停', color: 'orange' }] : []),
    ],
    elements,
  });
}

/**
 * 本机 AI 自检结果卡。
 * 先说结论（几款能用），再给 AI 写的建议，排查明细收进折叠栏，按钮全是这张卡上真实存在的动作。
 * readyLabels：已就绪的 AI 名单；findings：[{ label, message }]；
 * bindTargets：[{ label, value }] 可一键绑定的本机路径（value 为完整回调载荷）。
 */
export function buildDiagnosticCard({
  readyLabels = [],
  adviceText = '',
  findings = [],
  bindTargets = [],
  canOpenSelector = false,
  canRediagnose = false,
  targetQuery = '',
  advisorNote = '',
} = {}) {
  const ready = (Array.isArray(readyLabels) ? readyLabels : []).filter(Boolean);
  const elements = [];

  if (ready.length > 0) {
    elements.push(buildFactPanel([['已就绪', `${ready.join('、')}　<font color='grey'>共 ${ready.length} 款</font>`]], { labelWidth: '56px' }));
  }
  if (adviceText) elements.push(buildText(adviceText));

  const findingLines = (Array.isArray(findings) ? findings : [])
    .filter((f) => f && f.message)
    .slice(0, 8)
    .map((f) => `**${f.label}**　<font color='grey'>${f.message}</font>`);
  if (findingLines.length > 0) {
    elements.push(
      buildCollapsiblePanel({
        elementId: 'diag_detail_panel',
        title: `排查明细（${findingLines.length} 项）`,
        elements: [{ tag: 'markdown', content: findingLines.join('\n') }],
      }),
    );
  }

  const buttons = [];
  (Array.isArray(bindTargets) ? bindTargets : []).slice(0, 3).forEach((hit, idx) => {
    buttons.push(
      buildCallbackButton({
        elementId: `btn_bind_${idx + 1}`,
        label: cjkSpace(`启用${hit.label}`),
        type: idx === 0 ? 'primary_filled' : 'default',
        value: hit.value,
      }),
    );
  });
  if (canOpenSelector) {
    buttons.push(
      buildCallbackButton({
        elementId: 'btn_open_ai_list',
        label: '换回答的 AI',
        type: buttons.length === 0 ? 'primary_filled' : 'default',
        value: { action: 'open_harness_selector' },
      }),
    );
  }
  if (canRediagnose) {
    buttons.push(
      buildCallbackButton({
        elementId: 'btn_rediag',
        label: '重新检查',
        type: 'default',
        value: {
          action: 'diagnose_harnesses',
          ...(targetQuery ? { targetQuery: String(targetQuery).slice(0, 80) } : {}),
        },
      }),
    );
  }
  if (buttons.length > 0) elements.push(...buildButtonGrid(buttons));
  if (advisorNote) elements.push(buildNoteElement(advisorNote));

  const hasBind = bindTargets.length > 0;
  return buildCardV2({
    template: hasBind ? TONE.control : ready.length > 0 ? TONE.health : TONE.attention,
    title: '电脑上的 AI 检查结果',
    subtitle: ready.length > 0 ? `${ready.length} 款可以直接用` : '还没有能直接用的 AI',
    tags: hasBind
      ? [{ text: '找到可启用的', color: 'blue' }]
      : ready.length > 0
        ? [{ text: '正常', color: 'green' }]
        : [{ text: '需要处理', color: 'orange' }],
    elements: elements.length > 0 ? elements : [buildText('已完成本机 AI 自检。')],
  });
}

/** 最近登记的问题清单：一条两行，编号与状态在上，现象在下。 */
export function buildBugListCard(bugs = [], { isGroup = false } = {}) {
  const list = Array.isArray(bugs) ? bugs : [];
  const recent = list.slice(-15).reverse();
  const elements =
    recent.length === 0
      ? [buildText('还没有登记过代码问题。发 /bug 加一句描述就能登记。')]
      : [
          buildStack(
            recent.map((bug) => {
              // 群里和同事私聊只放报告人的原话（遮掉路径），AI 的分析摘要只给负责人看。
              const title = bugHeadline(bug, 70, isGroup) || '（没有描述）';
              const branchInfo =
                bug.fixResult?.branch && !isGroup
                  ? `\n<font color='grey'>独立副本 \`${bug.fixResult.branch}\`</font>`
                  : '';
              return {
                tag: 'markdown',
                content: `${renderBugEyebrow({ ...bug, reportCount: 0 }, { showRisk: false })}\n${title}${branchInfo}`,
              };
            }),
            { spacing: '12px' },
          ),
        ];
  elements.push(
    buildNoteElement(isGroup ? '发 /bug 加描述登记新问题，负责人看过后会回复' : '发 /bug 加描述登记新问题 · 发 /report 拉出待确认汇总'),
  );

  return buildCardV2({
    template: TONE.memory,
    title: '最近的代码问题',
    subtitle: list.length > recent.length ? `显示最近 ${recent.length} 条，共 ${list.length} 条` : `共 ${list.length} 条`,
    elements,
  });
}
