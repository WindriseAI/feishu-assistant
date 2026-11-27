import {
  DEFAULT_PRIMARY_REPO_LIMIT,
  normalizeRepoPathForCompare,
  partitionReposForCard,
} from './repo-discovery.mjs';
import {
  parseAndFormatMobileDiff,
  renderMobileDiffMarkdown,
} from './diff-and-undo.mjs';
import { DEFAULT_PRIMARY_SESSION_LIMIT } from '../sessions/native-session-scanner.mjs';
import {
  TONE,
  buildButtonGrid,
  buildButtonRow,
  buildCallbackButton as buildBaseCallbackButton,
  buildCallout,
  buildCardV2,
  buildCollapsiblePanel,
  buildFactPanel,
  buildListRow,
  buildNoteElement,
  buildSection,
  buildSelect,
  buildText,
  resolveAiName,
} from '../cards.mjs';

const MAX_ACTION_VALUE_BYTES = 960;
/** 下拉里最多列多少个目录或对话：再多就没人会去翻了，只为防止撑爆卡片体积。 */
const MAX_SELECT_OPTIONS = 80;

function truncate(text, maxLen = 180) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxLen) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

function createElementIdGenerator() {
  const used = new Set();
  let seq = 0;
  return function nextId(prefix = 'el') {
    const clean = String(prefix || 'el')
      .replace(/[^a-zA-Z0-9_]/g, '_')
      .replace(/^[^a-zA-Z]+/, 'e')
      .slice(0, 12);
    let candidate = '';
    do {
      seq += 1;
      candidate = `${clean}_${seq}`.slice(0, 20);
    } while (used.has(candidate));
    used.add(candidate);
    return candidate;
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
    throw new Error(`飞书卡片按钮回调载荷超过 ${MAX_ACTION_VALUE_BYTES} 字节上限（当前 ${bytes} 字节）`);
  }
  return flat;
}

function buildCallbackButton({ value, ...rest }) {
  return buildBaseCallbackButton({ ...rest, value: sanitizeFlatScalarValue(value) });
}

function formatRelativeTime(isoString, nowMs = Date.now()) {
  const ts = Date.parse(String(isoString || ''));
  if (!Number.isFinite(ts)) return '近期';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/** 卡片上只露出文件夹名和上一级，完整路径放悬停提示，手机上不会被一串盘符挤满。 */
function shortRepoLocation(repoPath) {
  const parts = String(repoPath || '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .filter(Boolean);
  if (parts.length <= 1) return parts[0] || '';
  return `…/${parts.slice(-2).join('/')}`;
}

function repoMeta(repo) {
  const parts = [];
  if (repo.branch) parts.push(`分支 ${truncate(repo.branch, 24)}`);
  const loc = shortRepoLocation(repo.path);
  if (loc) parts.push(truncate(loc, 40));
  return parts.join(' · ');
}

function renderRepoRows(repos, { activeRepoPath, chatId, nextId }) {
  const activeKey = normalizeRepoPathForCompare(activeRepoPath);
  return repos.map((repo) => {
    const isCurrent = Boolean(activeKey) && normalizeRepoPathForCompare(repo.path) === activeKey;
    return buildListRow({
      elementId: nextId('repo'),
      title: truncate(repo.name, 32),
      meta: repoMeta(repo),
      selected: isCurrent,
      hoverTips: truncate(repo.path, 40),
      value: sanitizeFlatScalarValue({
        action: 'switch_repo',
        repoId: repo.id,
        ...(chatId ? { chatId } : {}),
      }),
    });
  });
}

/**
 * 换代码目录卡（Card JSON 2.0，纯视图，归属 DP6）。
 */
export function buildRepoSelectorCard({
  repos = [],
  activeRepoPath = '',
  chatId = '',
  primaryLimit = DEFAULT_PRIMARY_REPO_LIMIT,
  statusNotice = '',
} = {}) {
  const nextId = createElementIdGenerator();
  const { primary, overflow, total } = partitionReposForCard(repos, { activeRepoPath, primaryLimit });
  const activeRepo = repos.find(
    (item) => normalizeRepoPathForCompare(item.path) === normalizeRepoPathForCompare(activeRepoPath),
  );

  const elements = [];

  if (statusNotice) {
    elements.push(buildCallout(`**${truncate(statusNotice, 160)}**`, { tone: 'green' }));
  }

  if (!activeRepo && !activeRepoPath) {
    elements.push(buildText('还没选代码目录，点下面任意一个就行。'));
  }

  if (primary.length === 0) {
    elements.push(buildText('常用位置里没找到代码仓库。发 /repo 加文件夹路径绑定一次，以后就能直接点选。'));
  } else {
    elements.push(
      buildSection('最近的代码目录', renderRepoRows(primary, { activeRepoPath, chatId, nextId }), { spacing: '6px' }),
    );
  }

  if (overflow.length > 0) {
    elements.push(
      buildSection(
        '其他目录',
        [
          buildSelect({
            elementId: nextId('sel_repo'),
            placeholder: `从另外 ${overflow.length} 个目录里挑`,
            options: overflow.slice(0, MAX_SELECT_OPTIONS).map((repo) => ({
              label: repo.branch ? `${truncate(repo.name, 28)} · ${truncate(repo.branch, 16)}` : truncate(repo.name, 40),
              value: String(repo.id),
            })),
            value: sanitizeFlatScalarValue({ action: 'switch_repo', ...(chatId ? { chatId } : {}) }),
          }),
        ],
        { spacing: '6px' },
      ),
    );
  }

  elements.push(
    buildButtonRow([
      buildCallbackButton({
        elementId: nextId('ref_rp'),
        label: '重新扫描',
        type: 'text',
        value: {
          action: 'refresh_repos',
          ...(chatId ? { chatId } : {}),
        },
      }),
    ]),
  );
  elements.push(buildNoteElement('换过去后旧目录里的对话会自动断开，不会串 · 也可以发 /repo 加文件夹路径'));

  let subtitle = '还没选';
  if (activeRepo) subtitle = `正在用 ${activeRepo.name}${activeRepo.branch ? ` · ${activeRepo.branch}` : ''}`;
  else if (activeRepoPath) subtitle = `正在用 ${shortRepoLocation(activeRepoPath)}`;

  return buildCardV2({
    template: TONE.control,
    title: '换代码目录',
    subtitle,
    tags: total > 0 ? [{ text: `找到 ${total} 个`, color: 'blue' }] : [],
    elements,
  });
}

/**
 * 代码改动预览与撤回卡（Card JSON 2.0，纯视图，归属 DP6）。
 */
export function buildDiffAndUndoCard({
  summary = null,
  rawDiff = '',
  branch = '',
  undoId = '',
  undoState = 'ready',
  undoMode = 'worktree',
  statusNotice = '',
  chatId = '',
  intent = 'diff',
} = {}) {
  const nextId = createElementIdGenerator();
  const parsed = summary || parseAndFormatMobileDiff(rawDiff);
  const isUndoIntent = intent === 'undo';
  const elements = [];
  const cid = chatId ? { chatId } : {};

  if (parsed.isEmpty) {
    elements.push(buildText('当前代码目录是干净的，没有还没保存的改动。'));
  } else {
    const cleanHeadline = String(parsed.headline || '').replace(/工作区/g, '当前目录');
    const adds = Number(parsed.totalAdditions) || 0;
    const dels = Number(parsed.totalDeletions) || 0;
    const files = Number(parsed.totalFiles) || 0;
    const stat =
      adds || dels
        ? `${files} 个文件　<font color='green'>+${adds}</font>　<font color='red'>-${dels}</font>`
        : cleanHeadline;
    elements.push(
      buildFactPanel([
        ['改动', stat],
        ['位置', branch ? `独立修改 \`${truncate(branch, 48)}\`` : '当前代码目录'],
      ]),
    );
  }

  if (statusNotice) {
    elements.push(buildText(truncate(statusNotice, 220)));
  }

  if (!parsed.isEmpty && undoState !== 'undone') {
    elements.push(
      buildCollapsiblePanel({
        elementId: nextId('diff_p'),
        title: `看改了哪些地方（${parsed.totalFiles} 个文件）`,
        expanded: false,
        elements: [{ tag: 'markdown', content: renderMobileDiffMarkdown(parsed) }],
      }),
    );
  }

  if (undoId && !parsed.isEmpty) {
    if (undoState === 'ready') {
      elements.push(
        buildButtonRow([
          buildCallbackButton({
            elementId: nextId('undo_req'),
            label: '撤回这次修改',
            type: 'default',
            value: { action: 'request_undo_diff', undoId, ...cid },
          }),
        ]),
      );
    } else if (undoState === 'pending_confirm') {
      elements.push(
        buildCallout(
          undoMode === 'worktree'
            ? '**再确认一次。** 会清理掉这次独立修改产生的临时副本，你自己没提交的改动不受影响。'
            : '**再确认一次。** 会把这次的改动反向还原；如果你之后又改过同一处，会自动停下，不会硬覆盖。',
          { tone: 'orange' },
        ),
      );
      elements.push(
        ...buildButtonGrid([
          buildCallbackButton({
            elementId: nextId('undo_ok'),
            label: '确认撤回',
            type: 'danger',
            value: { action: 'confirm_undo_diff', undoId, ...cid },
            confirm: {
              title: '撤回这次修改？',
              text: '只撤回这次 AI 做的改动，不碰你原来的提交记录，也不碰其他本地改动。',
            },
          }),
          buildCallbackButton({
            elementId: nextId('undo_no'),
            label: '先不撤回',
            type: 'default',
            value: { action: 'cancel_undo_diff', undoId, ...cid },
          }),
        ]),
      );
    } else if (undoState === 'undone') {
      elements.push(buildCallout('**已撤回。** 这次的临时改动都清理掉了，原来的代码没动。', { tone: 'grey' }));
    }
  }

  const template =
    undoState === 'undone'
      ? TONE.idle
      : undoState === 'pending_confirm'
        ? TONE.attention
        : parsed.isEmpty
          ? TONE.live
          : TONE.done;

  const title =
    undoState === 'undone'
      ? '这次修改已撤回'
      : undoState === 'pending_confirm'
        ? '确认撤回这次修改'
        : parsed.isEmpty && isUndoIntent
          ? '没有需要撤回的修改'
          : parsed.isEmpty
            ? '没有新的代码改动'
            : '这次的代码改动';

  const tags =
    undoState === 'undone'
      ? [{ text: '已撤回', color: 'neutral' }]
      : undoState === 'pending_confirm'
        ? [{ text: '等你确认', color: 'orange' }]
        : parsed.isEmpty
          ? []
          : [{ text: `${parsed.totalFiles} 个文件`, color: 'green' }];

  return buildCardV2({
    template,
    title,
    tags,
    elements,
  });
}

function sessionMeta(session, nowMs) {
  const parts = [resolveAiName(session.harnessLabel || session.harnessId)];
  if (session.repoName) parts.push(truncate(session.repoName, 18));
  parts.push(formatRelativeTime(session.updatedAt, nowMs));
  return parts.join(' · ');
}

/**
 * 接着电脑对话聊的历史卡（Card JSON 2.0，纯视图，归属 DP6）。
 */
export function buildSessionResumeCard({
  sessions = [],
  chatId = '',
  primaryLimit = DEFAULT_PRIMARY_SESSION_LIMIT,
  statusNotice = '',
  nowMs = Date.now(),
} = {}) {
  const nextId = createElementIdGenerator();
  const limit = Math.max(1, Number(primaryLimit) || DEFAULT_PRIMARY_SESSION_LIMIT);
  const primary = sessions.slice(0, limit);
  const overflow = sessions.slice(limit);
  const elements = [];
  const cid = chatId ? { chatId } : {};

  if (statusNotice) {
    elements.push(buildCallout(`**${truncate(statusNotice, 160)}**`, { tone: 'green' }));
  }

  if (primary.length === 0) {
    elements.push(buildText('电脑上最近没有打开过的 AI 对话。直接发消息就能开始新的。'));
  } else {
    elements.push(
      buildSection(
        '点一条，在手机上接着聊',
        primary.map((session) =>
          buildListRow({
            elementId: nextId('ses'),
            title: truncate(session.title, 40) || '没有标题的对话',
            meta: sessionMeta(session, nowMs),
            value: sanitizeFlatScalarValue({ action: 'resume_native_session', sessionRef: session.id, ...cid }),
          }),
        ),
        { spacing: '6px' },
      ),
    );
  }

  if (overflow.length > 0) {
    elements.push(
      buildSection(
        '更早的对话',
        [
          buildSelect({
            elementId: nextId('sel_ses'),
            placeholder: `从更早的 ${overflow.length} 条里挑`,
            options: overflow.slice(0, MAX_SELECT_OPTIONS).map((session) => ({
              label: `${truncate(session.title, 26) || '没有标题的对话'} · ${sessionMeta(session, nowMs)}`,
              value: String(session.id),
            })),
            value: sanitizeFlatScalarValue({ action: 'resume_native_session', ...cid }),
          }),
        ],
        { spacing: '6px' },
      ),
    );
  }

  if (primary.length > 0) {
    elements.push(buildNoteElement('接上后，前面聊过的内容会一起带过来，换 AI 也能接着用'));
  }

  return buildCardV2({
    template: TONE.memory,
    title: '接着电脑上的对话聊',
    subtitle: primary.length > 0 ? `最近 ${sessions.length} 条` : '暂时没有',
    elements,
  });
}

/**
 * 渐进披露：前文占用低于阈值（< 75%）时什么都不画；
 * 超过阈值才在回复卡底部加一行灰字提示和一个轻量按钮。
 */
export function buildCompactHintElements(budgetReport, { chatId = '', elementId = 'btn_compact_ctx' } = {}) {
  if (!budgetReport || !budgetReport.shouldSuggestCompact) {
    return [];
  }
  return [
    {
      tag: 'hr',
    },
    {
      tag: 'markdown',
      content: budgetReport.hintText,
      text_size: 'notation',
    },
    buildButtonRow([
      buildCallbackButton({
        elementId,
        label: budgetReport.isCritical ? '马上压缩前文' : '压缩前文省额度',
        type: budgetReport.isCritical ? 'primary_filled' : 'default',
        size: 'small',
        value: {
          action: 'compact_context',
          ...(chatId ? { chatId } : {}),
        },
      }),
    ]),
  ];
}

export function buildCompactResultCard(compactResult) {
  const ok = Boolean(compactResult?.ok);
  const compacted = Boolean(compactResult?.compacted);
  const elements = [buildText(compactResult?.message || (ok ? '前文已整理好' : '压缩没成功，稍后再试一次'))];

  if (compacted && compactResult.summaryPreview) {
    elements.push(
      buildSection('保留下来的要点', [buildText(truncate(compactResult.summaryPreview, 900))], { spacing: '6px' }),
    );
  }

  return buildCardV2({
    template: ok ? (compacted ? TONE.done : TONE.live) : TONE.danger,
    title: compacted ? '前文已压缩' : ok ? '前文还很精简，不用压缩' : '前文压缩没成功',
    elements,
  });
}
