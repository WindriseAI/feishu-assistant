import fs from 'node:fs';
import path from 'node:path';
import {
  assertSafeCliToken,
  canonicalizeHarnessId,
  formatSelectionSummary,
  isModelCompatibleWithHarness,
  isValidEffortInput,
  normalizeEffort,
  resolveModelExecutionSpec,
} from './harnesses/model-catalog.mjs';

export const DEFAULT_HARNESS_ID = 'agy';
export const DEFAULT_MAX_RECENT_ROUNDS = 8;
export const MAX_ROLLING_SUMMARY_CHARS = 1500;
export const DEFAULT_MAX_TURN_TEXT_CHARS = 8000;
export const DEFAULT_MAX_HANDOFF_CHARS = 24000;

const MAX_PENDING_PROMPTS = 100;
const MAX_MESSAGE_MEMORY_KEYS = 1000;
const MAX_SPEAKER_LABEL_CHARS = 24;
const PENDING_PROMPT_TTL_MS = 24 * 60 * 60 * 1000;

const HARNESS_DISPLAY_NAMES = Object.freeze({
  agy: 'Antigravity (agy)',
  codex: 'Codex CLI',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  copilot: 'GitHub Copilot CLI',
  cursor: 'Cursor Agent',
  arkcli: '火山方舟 Ark CLI (豆包)',
  'ark-coding-plan': '豆包 · 火山方舟 Coding Plan',
  opencode: 'OpenCode',
  qwen: 'Qwen Code (千问)',
  kimi: 'Kimi CLI',
  qoder: 'Qoder CLI',
  omp: 'OMP / Oh-My-Pi CLI',
  custom: 'Custom CLI Harness',
  deepseek: 'DeepSeek CLI',
  glm: 'GLM Code (智谱)',
  minimax: 'MiniMax CLI',
  doubao: '豆包 / Trae CLI',
  trae: 'Trae CLI',
  aider: 'Aider',
  cline: 'Cline CLI',
});

const DECISION_RE =
  /(?:决定|确定|采用|改为|改用|统一(?:使用|采用|改用)?|方案(?:定为|采用)?|结论|已修复|已完成|已切(?:换)?|保留|同意|暂不|不修改|优先使用|decided|agreed|resolved|fixed|switched to|will use|chosen)/i;

const OPEN_QUESTION_RE =
  /(?:[?？]$|待确认|待办|未解决|尚未|还没|下一步|后续(?:需要|再)?|风险|报错|失败|异常|超时|额度|配额|阻塞|需要确认|是否需要|能否|要不要|todo\b|fixme\b|pending\b|blocked\b|unresolved\b)/i;

const GOAL_RE =
  /(?:实现|修复|排查|支持|新增|优化|重构|接入|排查|检查|分析|帮我|需要|想要|目标|请|解决|迁移|升级|设计|fix\b|add\b|implement\b|support\b|investigate\b|refactor\b|build\b)/i;

const FILE_PATH_RE =
  /(?:(?:[A-Za-z]:[\\/])|(?:(?:\.{1,2}|~)\/))?(?:[A-Za-z0-9_@.-]+[\\/])+[A-Za-z0-9_@.-]+\.[A-Za-z0-9]{1,10}\b|\b(?:package\.json|tsconfig\.json|README\.md|Dockerfile|Makefile|\.env\.example)\b/g;

export function normalizeHarnessId(harnessId, fallback = '') {
  const cleaned = String(harnessId || '')
    .trim()
    .toLowerCase();
  return cleaned || fallback;
}

export function normalizePathForCompare(inputPath) {
  const raw = String(inputPath || '').trim();
  if (!raw) return '';

  let normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  // Preserve root slash or drive root (e.g. "/" or "C:/")
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  // Windows drive paths are case-insensitive
  if (/^[a-zA-Z]:\//.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

function getHarnessDisplayName(harnessId) {
  const id = normalizeHarnessId(harnessId);
  if (!id) return '未知引擎';
  return HARNESS_DISPLAY_NAMES[id] || id;
}

function truncateText(text, maxChars) {
  const str = String(text || '').trim();
  if (!maxChars || str.length <= maxChars) return str;
  return `${str.slice(0, Math.max(1, maxChars - 1))}…`;
}

function cleanSingleLine(text, maxChars = 120) {
  const compact = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [代码块] ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateText(compact, maxChars);
}

function splitSentences(text) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/(?:\r?\n|[。！？!?；;])+/)
    .map((part) => part.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((part) => part.length >= 4);
}

function extractFilePaths(text) {
  const str = String(text || '');
  if (!str) return [];
  const matches = [];
  const seen = new Set();
  for (const match of str.matchAll(FILE_PATH_RE)) {
    const token = match[0].replace(/^[`'"]+|[`'",.:;)]+$/g, '');
    if (!token) continue;
    // Skip URLs or protocol-like fragments
    const idx = match.index ?? 0;
    const prefix = str.slice(Math.max(0, idx - 10), idx).toLowerCase();
    if (prefix.includes('http://') || prefix.includes('https://') || prefix.includes('://')) {
      continue;
    }
    const normalized = token.replace(/\\/g, '/');
    if (!seen.has(normalized)) {
      seen.add(normalized);
      matches.push(normalized);
    }
  }
  return matches;
}

function pushUniqueBounded(list, item, maxItems) {
  const text = String(item || '').trim();
  if (!text) return;
  const key = text.toLowerCase();
  const existingIdx = list.findIndex((entry) => String(entry).toLowerCase() === key);
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1);
  }
  list.push(text);
  while (list.length > maxItems) {
    list.shift();
  }
}

function createEmptySummaryState() {
  return {
    goals: [],
    decisions: [],
    files: [],
    openQuestions: [],
    archivedRounds: 0,
  };
}

function normalizeSummaryState(raw) {
  const base = createEmptySummaryState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    goals: Array.isArray(raw.goals) ? raw.goals.map((s) => String(s)).filter(Boolean) : [],
    decisions: Array.isArray(raw.decisions) ? raw.decisions.map((s) => String(s)).filter(Boolean) : [],
    files: Array.isArray(raw.files) ? raw.files.map((s) => String(s)).filter(Boolean) : [],
    openQuestions: Array.isArray(raw.openQuestions)
      ? raw.openQuestions.map((s) => String(s)).filter(Boolean)
      : [],
    archivedRounds: Number.isInteger(raw.archivedRounds) && raw.archivedRounds >= 0 ? raw.archivedRounds : 0,
  };
}

function groupEntriesIntoRounds(turns) {
  const list = Array.isArray(turns) ? turns : [];
  const rounds = [];
  let i = 0;
  while (i < list.length) {
    const current = list[i];
    const next = list[i + 1];
    if (current?.role === 'user' && next?.role === 'assistant') {
      rounds.push([current, next]);
      i += 2;
    } else {
      rounds.push([current]);
      i += 1;
    }
  }
  return rounds;
}

export function formatRollingSummary(summaryState, maxChars = MAX_ROLLING_SUMMARY_CHARS) {
  const state = normalizeSummaryState(summaryState);
  const hasContent =
    state.goals.length > 0 ||
    state.decisions.length > 0 ||
    state.files.length > 0 ||
    state.openQuestions.length > 0 ||
    state.archivedRounds > 0;
  if (!hasContent) return '';

  const budgets = {
    goals: state.goals.slice(),
    decisions: state.decisions.slice(),
    files: state.files.slice(),
    openQuestions: state.openQuestions.slice(),
  };

  const render = () => {
    const lines = [`【历史对话滚动摘要｜已归档 ${state.archivedRounds} 轮】`];
    if (budgets.goals.length > 0) {
      lines.push(`- 关键目标：${budgets.goals.join('；')}`);
    }
    if (budgets.decisions.length > 0) {
      lines.push(`- 已做决定：${budgets.decisions.join('；')}`);
    }
    if (budgets.files.length > 0) {
      lines.push(`- 涉及文件路径：${budgets.files.join('、')}`);
    }
    if (budgets.openQuestions.length > 0) {
      lines.push(`- 未决问题：${budgets.openQuestions.join('；')}`);
    }
    return lines.join('\n');
  };

  let output = render();
  const trimOrder = ['decisions', 'goals', 'openQuestions', 'files'];
  let guard = 0;
  while (output.length > maxChars && guard < 200) {
    guard += 1;
    let trimmed = false;
    for (const key of trimOrder) {
      if (budgets[key].length > 1) {
        budgets[key].shift();
        trimmed = true;
        output = render();
        if (output.length <= maxChars) break;
      }
    }
    if (!trimmed) break;
  }

  if (output.length > maxChars) {
    output = truncateText(output, maxChars);
  }
  return output;
}

/**
 * Pure local rule-based compressor: extracts goals, decisions, file paths, and open questions
 * from evicted conversation entries into a bounded structured summary (zero model cost).
 */
export function compressTurnsIntoSummary(existingSummaryState, evictedEntries, options = {}) {
  const maxChars = Number(options.maxChars) > 0 ? Number(options.maxChars) : MAX_ROLLING_SUMMARY_CHARS;
  const state = normalizeSummaryState(existingSummaryState);
  const rounds = groupEntriesIntoRounds(evictedEntries);
  if (rounds.length === 0) {
    return {
      summaryState: state,
      rollingSummary: formatRollingSummary(state, maxChars),
      addedRounds: 0,
    };
  }

  for (const round of rounds) {
    state.archivedRounds += 1;
    let roundCapturedGoal = false;

    for (const entry of round) {
      if (!entry || typeof entry !== 'object') continue;
      const role = entry.role === 'assistant' ? 'assistant' : 'user';
      const text = String(entry.text || '').trim();
      if (!text) continue;

      for (const filePath of extractFilePaths(text)) {
        pushUniqueBounded(state.files, filePath, 16);
      }

      const sentences = splitSentences(text);
      if (role === 'user') {
        const goalCandidate =
          sentences.find((s) => GOAL_RE.test(s)) || sentences[0] || cleanSingleLine(text, 85);
        if (goalCandidate) {
          pushUniqueBounded(state.goals, cleanSingleLine(goalCandidate, 85), 8);
          roundCapturedGoal = true;
        }
      }

      for (const sentence of sentences) {
        if (DECISION_RE.test(sentence)) {
          pushUniqueBounded(state.decisions, cleanSingleLine(sentence, 95), 8);
        }
        if (OPEN_QUESTION_RE.test(sentence) || text.trim().endsWith('？') || text.trim().endsWith('?')) {
          if (OPEN_QUESTION_RE.test(sentence)) {
            pushUniqueBounded(state.openQuestions, cleanSingleLine(sentence, 90), 6);
          }
        }
      }

      if (role === 'assistant' && !roundCapturedGoal && sentences[0]) {
        pushUniqueBounded(state.decisions, cleanSingleLine(sentences[0], 95), 8);
      }
    }
  }

  return {
    summaryState: state,
    rollingSummary: formatRollingSummary(state, maxChars),
    addedRounds: rounds.length,
  };
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const payload = JSON.stringify(data, null, 2);

  fs.writeFileSync(tmpPath, payload, 'utf8');

  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') {
        break;
      }
      const start = Date.now();
      while (Date.now() - start < 25 * (attempt + 1)) {
        // Brief pause for Windows AV/indexer lock release
      }
    }
  }

  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function createEmptyLedgerState() {
  return {
    version: 1,
    chats: {},
    bugLinks: {},
    pendingPrompts: {},
    messageMemoryKeys: {},
  };
}

function createEmptyChatContext(defaultHarnessId = DEFAULT_HARNESS_ID) {
  return {
    activeHarnessId: normalizeHarnessId(defaultHarnessId, DEFAULT_HARNESS_ID),
    activeModel: '',
    activeEffort: '',
    nativeSessions: {},
    lastTurnHarnessId: '',
    lastTurnModel: '',
    lastTurnEffort: '',
    rollingSummary: '',
    rollingSummaryState: createEmptySummaryState(),
    turns: [],
    activeRepoPath: '',
    activeBugId: '',
    linkedBugIds: [],
    totalRounds: 0,
    archivedRounds: 0,
    updatedAt: '',
    seedBlocked: false,
  };
}

function normalizeChatContext(raw, defaultHarnessId = DEFAULT_HARNESS_ID) {
  const base = createEmptyChatContext(defaultHarnessId);
  if (!raw || typeof raw !== 'object') return base;

  const nativeSessions = {};
  if (raw.nativeSessions && typeof raw.nativeSessions === 'object') {
    for (const [k, v] of Object.entries(raw.nativeSessions)) {
      const hid = normalizeHarnessId(k);
      if (!hid || !v || typeof v !== 'object') continue;
      nativeSessions[hid] = {
        sessionId: String(v.sessionId || '').trim(),
        cwd: String(v.cwd || '').trim(),
        model: String(v.model || '').trim(),
        effort: normalizeEffort(v.effort || ''),
        updatedAt: String(v.updatedAt || ''),
      };
    }
  }

  const turns = Array.isArray(raw.turns)
    ? raw.turns
        .filter((t) => t && typeof t === 'object')
        .map((t) => ({
          role: t.role === 'assistant' ? 'assistant' : 'user',
          text: String(t.text || ''),
          harnessId: normalizeHarnessId(t.harnessId || ''),
          ...(t.model ? { model: String(t.model).trim() } : {}),
          ...(t.effort ? { effort: normalizeEffort(t.effort) } : {}),
          attachments: Array.isArray(t.attachments)
            ? t.attachments.map((a) => String(a)).filter(Boolean)
            : [],
          timestamp: String(t.timestamp || ''),
          ...(t.bugId ? { bugId: String(t.bugId) } : {}),
          ...(t.speaker ? { speaker: cleanSingleLine(t.speaker, MAX_SPEAKER_LABEL_CHARS) } : {}),
          ...(t.speakerId ? { speakerId: String(t.speakerId).trim() } : {}),
          ...(t.messageId ? { messageId: String(t.messageId).trim() } : {}),
        }))
    : [];

  const summaryState = normalizeSummaryState(raw.rollingSummaryState);
  const archivedRounds =
    Number.isInteger(raw.archivedRounds) && raw.archivedRounds >= 0
      ? raw.archivedRounds
      : summaryState.archivedRounds;
  const recentRounds = groupEntriesIntoRounds(turns).length;
  const totalRounds =
    Number.isInteger(raw.totalRounds) && raw.totalRounds >= archivedRounds + recentRounds
      ? raw.totalRounds
      : archivedRounds + recentRounds;

  return {
    activeHarnessId: normalizeHarnessId(raw.activeHarnessId, base.activeHarnessId),
    activeModel: String(raw.activeModel || '').trim(),
    activeEffort: normalizeEffort(raw.activeEffort || ''),
    nativeSessions,
    lastTurnHarnessId: normalizeHarnessId(raw.lastTurnHarnessId || ''),
    lastTurnModel: String(raw.lastTurnModel || '').trim(),
    lastTurnEffort: normalizeEffort(raw.lastTurnEffort || ''),
    rollingSummary: String(raw.rollingSummary || ''),
    rollingSummaryState: summaryState,
    turns,
    activeRepoPath: String(raw.activeRepoPath || '').trim(),
    activeBugId: String(raw.activeBugId || '').trim(),
    linkedBugIds: Array.isArray(raw.linkedBugIds)
      ? Array.from(new Set(raw.linkedBugIds.map((id) => String(id || '').trim()).filter(Boolean)))
      : [],
    totalRounds,
    archivedRounds,
    updatedAt: String(raw.updatedAt || ''),
    seedBlocked: Boolean(raw.seedBlocked),
  };
}

function cloneChatContext(ctx) {
  return {
    activeHarnessId: ctx.activeHarnessId,
    activeModel: ctx.activeModel || '',
    activeEffort: ctx.activeEffort || '',
    nativeSessions: Object.fromEntries(
      Object.entries(ctx.nativeSessions || {}).map(([k, v]) => [k, { ...v }]),
    ),
    lastTurnHarnessId: ctx.lastTurnHarnessId,
    lastTurnModel: ctx.lastTurnModel || '',
    lastTurnEffort: ctx.lastTurnEffort || '',
    rollingSummary: ctx.rollingSummary,
    turns: (ctx.turns || []).map((t) => ({
      ...t,
      attachments: Array.isArray(t.attachments) ? t.attachments.slice() : [],
    })),
    activeRepoPath: ctx.activeRepoPath,
    activeBugId: ctx.activeBugId,
    linkedBugIds: Array.isArray(ctx.linkedBugIds) ? ctx.linkedBugIds.slice() : [],
    totalRounds: ctx.totalRounds,
    archivedRounds: ctx.archivedRounds,
    updatedAt: ctx.updatedAt,
    seedBlocked: Boolean(ctx.seedBlocked),
  };
}

function formatActiveBugSection(activeBug) {
  if (!activeBug) return '';
  if (typeof activeBug === 'string') {
    const cleaned = activeBug.trim();
    return cleaned ? `### 当前关联 Bug 上下文\n${truncateText(cleaned, 2000)}` : '';
  }
  if (typeof activeBug !== 'object') return '';

  const lines = ['### 当前关联 Bug / 已分析方案'];
  if (activeBug.id) lines.push(`- 编号：${activeBug.id}`);
  if (activeBug.status) lines.push(`- 状态：${activeBug.status}`);
  if (activeBug.repoPath) lines.push(`- 仓库目录：${activeBug.repoPath}`);
  if (activeBug.rawText) lines.push(`- 原始描述：${truncateText(activeBug.rawText, 600)}`);

  const plan = activeBug.plan && typeof activeBug.plan === 'object' ? activeBug.plan : null;
  if (plan) {
    if (plan.summary) lines.push(`- 方案摘要：${truncateText(plan.summary, 400)}`);
    if (plan.rootCause) lines.push(`- 根因判断：${truncateText(plan.rootCause, 800)}`);
    if (plan.fixPlan) {
      const fixText = Array.isArray(plan.fixPlan) ? plan.fixPlan.join('；') : String(plan.fixPlan);
      lines.push(`- 修改方案：${truncateText(fixText, 1200)}`);
    }
    if (Array.isArray(plan.files) && plan.files.length > 0) {
      lines.push(`- 涉及文件：${plan.files.join('、')}`);
    }
    if (plan.risk) lines.push(`- 风险等级：${plan.risk}`);
  }

  return lines.length > 1 ? lines.join('\n') : '';
}

function formatRecentTurnsSection(turns, maxChars) {
  const rounds = groupEntriesIntoRounds(turns);
  if (rounds.length === 0) return '';

  const renderedRounds = rounds.map((round, idx) => {
    const roundNo = idx + 1;
    const parts = [];
    for (const entry of round) {
      const roleLabel =
        entry.role === 'assistant' ? '助手' : entry.speaker ? `用户·${entry.speaker}` : '用户';
      const engineTag =
        entry.role === 'assistant' && entry.harnessId
          ? `（由 ${getHarnessDisplayName(entry.harnessId)} 回答）`
          : entry.harnessId
            ? `（当前引擎：${getHarnessDisplayName(entry.harnessId)}）`
            : '';
      const attachNote =
        Array.isArray(entry.attachments) && entry.attachments.length > 0
          ? `\n  [附件: ${entry.attachments.join(', ')}]`
          : '';
      parts.push(`- [第 ${roundNo} 轮 · ${roleLabel}${engineTag}]：${entry.text}${attachNote}`);
    }
    return parts.join('\n');
  });

  // Fit newest rounds first if budget is tight
  const kept = [];
  let used = 0;
  for (let i = renderedRounds.length - 1; i >= 0; i -= 1) {
    const block = renderedRounds[i];
    if (kept.length > 0 && used + block.length + 2 > maxChars) {
      break;
    }
    kept.unshift(block);
    used += block.length + 2;
  }

  const omittedCount = renderedRounds.length - kept.length;
  const header =
    omittedCount > 0
      ? `### 最近完整对话记录（共 ${rounds.length} 轮，受长度上限已展示最新 ${kept.length} 轮）`
      : `### 最近完整对话记录（最近 ${rounds.length} 轮）`;

  return `${header}\n${kept.join('\n')}`;
}

export class ContextLedger {
  constructor(rawOptions = {}) {
    const options =
      typeof rawOptions === 'string'
        ? { ledgerFile: rawOptions, dataDir: path.dirname(rawOptions) }
        : rawOptions && typeof rawOptions === 'object'
          ? rawOptions
          : {};
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.ledgerFile = options.ledgerFile || path.join(this.dataDir, 'context-ledger.json');
    this.defaultHarnessId = normalizeHarnessId(options.defaultHarnessId, DEFAULT_HARNESS_ID);
    this.maxRecentRounds =
      Number.isInteger(options.maxRecentRounds) && options.maxRecentRounds > 0
        ? options.maxRecentRounds
        : Number.isInteger(options.maxRounds) && options.maxRounds > 0
          ? options.maxRounds
          : DEFAULT_MAX_RECENT_ROUNDS;
    this.maxSummaryChars =
      Number.isInteger(options.maxSummaryChars) && options.maxSummaryChars >= 200
        ? Math.min(options.maxSummaryChars, MAX_ROLLING_SUMMARY_CHARS)
        : MAX_ROLLING_SUMMARY_CHARS;
    this.maxTurnTextChars =
      Number.isInteger(options.maxTurnTextChars) && options.maxTurnTextChars >= 200
        ? options.maxTurnTextChars
        : DEFAULT_MAX_TURN_TEXT_CHARS;
    this.maxHandoffChars =
      Number.isInteger(options.maxHandoffChars) && options.maxHandoffChars >= 1000
        ? options.maxHandoffChars
        : DEFAULT_MAX_HANDOFF_CHARS;

    this.state = this._load();
  }

  _load() {
    fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true });
    if (!fs.existsSync(this.ledgerFile)) {
      const empty = createEmptyLedgerState();
      atomicWriteJson(this.ledgerFile, empty);
      return empty;
    }

    try {
      const raw = fs.readFileSync(this.ledgerFile, 'utf8');
      const parsed = JSON.parse(raw);
      const state = createEmptyLedgerState();
      if (parsed?.chats && typeof parsed.chats === 'object') {
        for (const [chatId, ctx] of Object.entries(parsed.chats)) {
          if (!chatId) continue;
          state.chats[chatId] = normalizeChatContext(ctx, this.defaultHarnessId);
        }
      }
      if (parsed?.bugLinks && typeof parsed.bugLinks === 'object') {
        state.bugLinks = { ...parsed.bugLinks };
      }
      if (parsed?.pendingPrompts && typeof parsed.pendingPrompts === 'object') {
        state.pendingPrompts = { ...parsed.pendingPrompts };
      }
      if (parsed?.messageMemoryKeys && typeof parsed.messageMemoryKeys === 'object') {
        state.messageMemoryKeys = { ...parsed.messageMemoryKeys };
      }
      return state;
    } catch {
      const backup = `${this.ledgerFile}.corrupt.${Date.now()}`;
      try {
        fs.copyFileSync(this.ledgerFile, backup);
      } catch {
        // ignore backup failure
      }
      const fresh = createEmptyLedgerState();
      atomicWriteJson(this.ledgerFile, fresh);
      return fresh;
    }
  }

  save() {
    atomicWriteJson(this.ledgerFile, this.state);
  }

  _ensureChat(chatId) {
    const key = String(chatId || '').trim();
    if (!key) {
      throw new Error('chatId 不能为空');
    }
    if (!this.state.chats[key]) {
      this.state.chats[key] = createEmptyChatContext(this.defaultHarnessId);
    }
    return this.state.chats[key];
  }

  getChatContext(chatId) {
    const key = String(chatId || '').trim();
    if (!key || !this.state.chats[key]) {
      return cloneChatContext(createEmptyChatContext(this.defaultHarnessId));
    }
    return cloneChatContext(this.state.chats[key]);
  }

  getChatStats(chatId) {
    const ctx = this.getChatContext(chatId);
    const recentRounds = groupEntriesIntoRounds(ctx.turns).length;
    const selection = this.getEffectiveSelection(chatId);
    return {
      activeHarnessId: ctx.activeHarnessId,
      activeModel: ctx.activeModel || '',
      activeEffort: ctx.activeEffort || '',
      selection,
      lastTurnHarnessId: ctx.lastTurnHarnessId,
      lastTurnModel: ctx.lastTurnModel || '',
      lastTurnEffort: ctx.lastTurnEffort || '',
      totalRounds: ctx.totalRounds,
      recentRounds,
      archivedRounds: ctx.archivedRounds,
      hasRollingSummary: Boolean(ctx.rollingSummary),
      rollingSummaryLength: ctx.rollingSummary.length,
      activeRepoPath: ctx.activeRepoPath,
      activeBugId: ctx.activeBugId,
      nativeSessionHarnesses: Object.keys(ctx.nativeSessions || {}),
    };
  }

  getEffectiveSelection(chatId, options = {}) {
    const ctx = this.getChatContext(chatId);
    const harnessId = canonicalizeHarnessId(
      options.harnessId || ctx.activeHarnessId || this.defaultHarnessId,
    ) || DEFAULT_HARNESS_ID;
    const activeModel =
      options.model !== undefined ? String(options.model || '').trim() : String(ctx.activeModel || '').trim();
    const activeEffort =
      options.effort !== undefined ? normalizeEffort(options.effort) : normalizeEffort(ctx.activeEffort || '');
    const spec = resolveModelExecutionSpec(harnessId, {
      model: activeModel,
      effort: activeEffort,
      discoveredModels: options.discoveredModels || null,
      carrier: options.carrier || '',
    });
    const summaryLabel = formatSelectionSummary({
      harnessId,
      harnessName: options.harnessName || '',
      model: activeModel,
      effort: activeEffort,
      discoveredModels: options.discoveredModels || null,
      carrier: options.carrier || '',
    });

    return {
      harnessId,
      activeModel: spec.familyId || '',
      activeEffort,
      cliModel: spec.cliModel,
      cliEffort: spec.cliEffort,
      effectiveEffort: spec.effectiveEffort,
      effortDegraded: Boolean(spec.effortDegraded),
      modelLabel: spec.modelLabel,
      effortLabel: spec.effortLabel,
      summaryLabel,
      supportsEffort: Boolean(spec.supportsEffort),
      supportsModelChangeOnResume: Boolean(spec.supportsModelChangeOnResume),
    };
  }

  setActiveHarness(chatId, harnessId, options = {}) {
    const hid = canonicalizeHarnessId(harnessId);
    if (!hid) {
      throw new Error('harnessId 不能为空');
    }
    const ctx = this._ensureChat(chatId);
    const prevHarness = canonicalizeHarnessId(ctx.activeHarnessId);
    ctx.activeHarnessId = hid;
    // Preserve universal effort across harness switches; reset model if incompatible with target harness.
    if (
      ctx.activeModel &&
      prevHarness !== hid &&
      !isModelCompatibleWithHarness(hid, ctx.activeModel, {
        discoveredModels: options.discoveredModels || null,
      })
    ) {
      ctx.activeModel = '';
    }
    ctx.updatedAt = new Date().toISOString();
    this.save();
    return cloneChatContext(ctx);
  }

  setActiveModel(chatId, modelId, options = {}) {
    const raw = String(modelId ?? '').trim();
    const isReset = !raw || raw.toLowerCase() === 'default' || raw.toLowerCase() === 'auto';
    const cleanModel = isReset ? '' : assertSafeCliToken(raw, '模型名称');
    const ctx = this._ensureChat(chatId);
    const targetHarness = canonicalizeHarnessId(options.harnessId || ctx.activeHarnessId || this.defaultHarnessId);

    if (cleanModel) {
      const spec = resolveModelExecutionSpec(targetHarness, {
        model: cleanModel,
        effort: ctx.activeEffort,
        discoveredModels: options.discoveredModels || null,
      });
      ctx.activeModel = spec.familyId || cleanModel;
    } else {
      ctx.activeModel = '';
    }
    ctx.updatedAt = new Date().toISOString();
    this.save();
    return cloneChatContext(ctx);
  }

  setActiveEffort(chatId, effort) {
    const raw = String(effort ?? '').trim();
    if (!isValidEffortInput(raw)) {
      throw new Error(`不支持的思考档位：${effort}（仅支持 low / medium / high / xhigh / default）`);
    }
    const ctx = this._ensureChat(chatId);
    ctx.activeEffort = normalizeEffort(raw);
    ctx.updatedAt = new Date().toISOString();
    this.save();
    return cloneChatContext(ctx);
  }

  setActiveRepoPath(chatId, repoPath) {
    const ctx = this._ensureChat(chatId);
    ctx.activeRepoPath = String(repoPath || '').trim();
    ctx.updatedAt = new Date().toISOString();
    this.save();
    return cloneChatContext(ctx);
  }

  linkBugToChat(chatId, bugId) {
    const cleanBugId = String(bugId || '').trim().toUpperCase();
    if (!cleanBugId) return null;
    const ctx = this._ensureChat(chatId);
    ctx.activeBugId = cleanBugId;
    if (!ctx.linkedBugIds.includes(cleanBugId)) {
      ctx.linkedBugIds.push(cleanBugId);
    }
    const now = new Date().toISOString();
    ctx.updatedAt = now;
    this.state.bugLinks[cleanBugId] = {
      bugId: cleanBugId,
      chatId: String(chatId).trim(),
      updatedAt: now,
    };
    this.save();
    return { ...this.state.bugLinks[cleanBugId] };
  }

  getChatIdForBug(bugId) {
    const cleanBugId = String(bugId || '').trim().toUpperCase();
    return this.state.bugLinks?.[cleanBugId]?.chatId || '';
  }

  getBugContext(bugId) {
    const cleanBugId = String(bugId || '').trim().toUpperCase();
    if (!cleanBugId) return null;
    const linkedChatId = this.getChatIdForBug(cleanBugId);
    const contextKey = linkedChatId || `bug:${cleanBugId}`;
    return {
      bugId: cleanBugId,
      chatId: contextKey,
      ...this.getChatContext(contextKey),
    };
  }

  clearChatContext(chatId, options = {}) {
    const {
      preserveHarness = true,
      preserveRepo = true,
      preserveModel = preserveHarness,
      preserveEffort = true,
    } = options;
    const key = String(chatId || '').trim();
    if (!key) {
      throw new Error('chatId 不能为空');
    }
    const prev = this.state.chats[key] || createEmptyChatContext(this.defaultHarnessId);
    const next = createEmptyChatContext(this.defaultHarnessId);
    if (preserveHarness && prev.activeHarnessId) {
      next.activeHarnessId = prev.activeHarnessId;
    }
    if (preserveModel && prev.activeModel) {
      next.activeModel = prev.activeModel;
    }
    if (preserveEffort && prev.activeEffort) {
      next.activeEffort = prev.activeEffort;
    }
    if (preserveRepo && prev.activeRepoPath) {
      next.activeRepoPath = prev.activeRepoPath;
    }
    next.updatedAt = new Date().toISOString();
    // 主动清空过：之后不再自动把话题根消息那一轮接回来。
    next.seedBlocked = true;
    this.state.chats[key] = next;
    this.save();
    return cloneChatContext(next);
  }

  invalidateNativeSession(chatId, harnessId) {
    const key = String(chatId || '').trim();
    const hid = normalizeHarnessId(harnessId);
    if (!key || !hid || !this.state.chats[key]) return false;
    if (!this.state.chats[key].nativeSessions[hid]) return false;
    delete this.state.chats[key].nativeSessions[hid];
    this.state.chats[key].updatedAt = new Date().toISOString();
    this.save();
    return true;
  }

  recordTurn(
    chatId,
    {
      userText = '',
      assistantText = '',
      harnessId = '',
      model = undefined,
      effort = undefined,
      nativeSessionId = '',
      cwd = '',
      attachments = [],
      bugId = '',
      timestamp = '',
      discoveredModels = null,
      speaker = '',
      speakerId = '',
      messageId = '',
    } = {},
  ) {
    const ctx = this._ensureChat(chatId);
    const cleanSpeaker = cleanSingleLine(speaker, MAX_SPEAKER_LABEL_CHARS);
    const cleanMessageId = String(messageId || '').trim();
    const now = timestamp || new Date().toISOString();
    const resolvedHarness = canonicalizeHarnessId(harnessId || ctx.activeHarnessId) || this.defaultHarnessId;
    const effectiveModelInput = model !== undefined ? String(model || '').trim() : ctx.activeModel || '';
    const effectiveEffortInput = effort !== undefined ? normalizeEffort(effort) : ctx.activeEffort || '';
    const turnSpec = resolveModelExecutionSpec(resolvedHarness, {
      model: effectiveModelInput,
      effort: effectiveEffortInput,
      discoveredModels,
    });
    const cleanUser = truncateText(String(userText || '').trim(), this.maxTurnTextChars);
    const cleanAssistant = truncateText(String(assistantText || '').trim(), this.maxTurnTextChars);
    const cleanAttachments = Array.isArray(attachments)
      ? attachments.map((a) => String(a || '').trim()).filter(Boolean)
      : [];
    const cleanCwd = String(cwd || '').trim();
    const cleanBugId = String(bugId || '').trim().toUpperCase();

    if (cleanUser) {
      ctx.turns.push({
        role: 'user',
        text: cleanUser,
        harnessId: resolvedHarness,
        ...(turnSpec.cliModel ? { model: turnSpec.cliModel } : {}),
        ...(turnSpec.cliEffort ? { effort: turnSpec.cliEffort } : {}),
        attachments: cleanAttachments,
        timestamp: now,
        ...(cleanBugId ? { bugId: cleanBugId } : {}),
        ...(cleanSpeaker ? { speaker: cleanSpeaker } : {}),
        ...(String(speakerId || '').trim() ? { speakerId: String(speakerId).trim() } : {}),
        ...(cleanMessageId ? { messageId: cleanMessageId } : {}),
      });
    }

    if (cleanAssistant) {
      ctx.turns.push({
        role: 'assistant',
        text: cleanAssistant,
        harnessId: resolvedHarness,
        ...(turnSpec.cliModel ? { model: turnSpec.cliModel } : {}),
        ...(turnSpec.cliEffort ? { effort: turnSpec.cliEffort } : {}),
        attachments: [],
        timestamp: now,
        ...(cleanBugId ? { bugId: cleanBugId } : {}),
        ...(cleanMessageId ? { messageId: cleanMessageId } : {}),
      });
    }

    if (cleanMessageId) {
      this._rememberMessageMemoryKey(cleanMessageId, chatId);
    }

    ctx.activeHarnessId = resolvedHarness;
    ctx.lastTurnHarnessId = resolvedHarness;
    ctx.lastTurnModel = turnSpec.cliModel || '';
    ctx.lastTurnEffort = turnSpec.cliEffort || '';
    if (cleanCwd) {
      ctx.activeRepoPath = cleanCwd;
    }

    const cleanSessionId = String(nativeSessionId || '').trim();
    if (cleanSessionId) {
      ctx.nativeSessions[resolvedHarness] = {
        sessionId: cleanSessionId,
        cwd: cleanCwd || ctx.activeRepoPath || '',
        model: turnSpec.cliModel || '',
        effort: turnSpec.cliEffort || '',
        updatedAt: now,
      };
    }

    if (cleanBugId) {
      ctx.activeBugId = cleanBugId;
      if (!ctx.linkedBugIds.includes(cleanBugId)) {
        ctx.linkedBugIds.push(cleanBugId);
      }
      this.state.bugLinks[cleanBugId] = {
        bugId: cleanBugId,
        chatId: String(chatId).trim(),
        updatedAt: now,
      };
    }

    // Archive overflow rounds into rollingSummary via pure local rules
    const rounds = groupEntriesIntoRounds(ctx.turns);
    if (rounds.length > this.maxRecentRounds) {
      const overflowCount = rounds.length - this.maxRecentRounds;
      const evictedRounds = rounds.slice(0, overflowCount);
      const keptRounds = rounds.slice(overflowCount);
      const evictedEntries = evictedRounds.flat();

      const compressed = compressTurnsIntoSummary(ctx.rollingSummaryState, evictedEntries, {
        maxChars: this.maxSummaryChars,
      });
      ctx.rollingSummaryState = compressed.summaryState;
      ctx.rollingSummary = compressed.rollingSummary;
      ctx.archivedRounds = compressed.summaryState.archivedRounds;
      ctx.turns = keptRounds.flat();
    }

    const currentRecentRounds = groupEntriesIntoRounds(ctx.turns).length;
    ctx.totalRounds = ctx.archivedRounds + currentRecentRounds;
    ctx.updatedAt = now;

    this.save();
    return cloneChatContext(ctx);
  }

  preparePrompt({
    chatId,
    userText = '',
    targetHarnessId = '',
    targetModel = undefined,
    targetEffort = undefined,
    cwd = '',
    activeBug = null,
    forceHandoff = false,
    handoffReasonNote = '',
    discoveredModels = null,
    carrier = '',
  } = {}) {
    const cleanUserText = String(userText || '');
    const ctx = this.getChatContext(chatId);
    const targetHarness = canonicalizeHarnessId(
      targetHarnessId || ctx.activeHarnessId,
    ) || this.defaultHarnessId;
    const selection = this.getEffectiveSelection(chatId, {
      harnessId: targetHarness,
      model: targetModel,
      effort: targetEffort,
      discoveredModels,
      carrier,
    });
    const effectiveCwd = String(cwd || ctx.activeRepoPath || '').trim();
    const nativeEntry = ctx.nativeSessions?.[targetHarness];
    const hasNativeSession = Boolean(nativeEntry?.sessionId);
    const sameHarness = Boolean(ctx.lastTurnHarnessId) && canonicalizeHarnessId(ctx.lastTurnHarnessId) === targetHarness;
    const sameCwd =
      normalizePathForCompare(nativeEntry?.cwd || '') === normalizePathForCompare(effectiveCwd);
    const sessionModel = String(nativeEntry?.model || '').trim();
    const sessionEffort = normalizeEffort(nativeEntry?.effort || '');
    const modelChanged =
      sessionModel !== selection.cliModel || sessionEffort !== selection.cliEffort;
    const canReuseNativeForModel = !modelChanged || selection.supportsModelChangeOnResume;

    const selectionMeta = {
      targetModel: selection.activeModel,
      targetEffort: selection.activeEffort,
      cliModel: selection.cliModel,
      cliEffort: selection.cliEffort,
      effectiveEffort: selection.effectiveEffort,
      effortDegraded: selection.effortDegraded,
      selection,
    };

    // Same harness + valid native session + same working directory + compatible model => cheap native resume
    if (!forceHandoff && sameHarness && hasNativeSession && sameCwd && canReuseNativeForModel) {
      return {
        useNativeResume: true,
        nativeSessionId: nativeEntry.sessionId,
        targetHarnessId: targetHarness,
        finalPrompt: cleanUserText,
        handoffInjected: false,
        inheritedTurnsCount: 0,
        reason: 'same_harness_same_cwd',
        ...selectionMeta,
      };
    }

    const recentRounds = groupEntriesIntoRounds(ctx.turns).length;
    const archivedRounds = ctx.archivedRounds || 0;
    const inheritedTurnsCount = archivedRounds + recentRounds;
    const bugSection = formatActiveBugSection(activeBug);
    const hasHistory = Boolean(ctx.rollingSummary) || recentRounds > 0;

    if (!hasHistory && !bugSection) {
      return {
        useNativeResume: false,
        nativeSessionId: null,
        targetHarnessId: targetHarness,
        finalPrompt: cleanUserText,
        handoffInjected: false,
        inheritedTurnsCount: 0,
        reason: 'fresh_session',
        ...selectionMeta,
      };
    }

    const fromHarnessLabel = ctx.lastTurnHarnessId
      ? getHarnessDisplayName(ctx.lastTurnHarnessId)
      : '之前会话';
    const targetHarnessLabel = getHarnessDisplayName(targetHarness);

    const headerLines = ['[跨模型上下文接力 / Context Handoff]'];
    if (handoffReasonNote) {
      headerLines.push(`说明：${handoffReasonNote}`);
    } else if (ctx.lastTurnHarnessId && canonicalizeHarnessId(ctx.lastTurnHarnessId) !== targetHarness) {
      headerLines.push(
        `说明：用户已从 ${fromHarnessLabel} 切换到 ${targetHarnessLabel}（${selection.summaryLabel}）继续同一对话。请直接承接以下历史上下文回答本轮问题，不要重新寒暄或要求用户复述前文。`,
      );
    } else if (sameHarness && !sameCwd) {
      headerLines.push(
        `说明：当前工作目录已变更，已为 ${targetHarnessLabel} 自动注入此前对话记忆。请基于新目录与以下上下文继续回答。`,
      );
    } else if (sameHarness && modelChanged) {
      headerLines.push(
        `说明：用户在 ${targetHarnessLabel} 内已切换为 ${selection.summaryLabel}，已自动开启新底层会话并注入完整历史上下文。请直接承接前文继续回答，不要要求用户复述。`,
      );
    } else {
      headerLines.push(
        `说明：已为 ${targetHarnessLabel} 注入本会话的统一上下文记忆，请直接承接前文回答本轮问题。`,
      );
    }

    if (effectiveCwd) {
      headerLines.push(`当前工作目录：${effectiveCwd}`);
    }

    const sections = [headerLines.join('\n')];

    if (bugSection) {
      sections.push(bugSection);
    }

    if (ctx.rollingSummary) {
      sections.push(`### 历史滚动摘要\n${ctx.rollingSummary}`);
    }

    if (ctx.turns.length > 0) {
      const fixedLen = sections.reduce((sum, s) => sum + s.length, 0) + cleanUserText.length + 256;
      const turnsBudget = Math.max(2000, this.maxHandoffChars - fixedLen);
      sections.push(formatRecentTurnsSection(ctx.turns, turnsBudget));
    }

    sections.push(`### 本轮用户输入\n${cleanUserText}`);

    const finalPrompt = sections.join('\n\n');
    const reason = forceHandoff
      ? 'resume_fallback'
      : sameHarness && !sameCwd
        ? 'cwd_changed'
        : sameHarness && modelChanged
          ? 'model_changed'
          : ctx.lastTurnHarnessId && canonicalizeHarnessId(ctx.lastTurnHarnessId) !== targetHarness
            ? 'cross_harness_switch'
            : 'no_native_session';

    return {
      useNativeResume: false,
      nativeSessionId: null,
      targetHarnessId: targetHarness,
      finalPrompt,
      handoffInjected: true,
      inheritedTurnsCount,
      recentTurnsCount: recentRounds,
      archivedTurnsCount: archivedRounds,
      fromHarnessId: ctx.lastTurnHarnessId || null,
      reason,
      ...selectionMeta,
    };
  }

  buildFallbackPromptOnResumeFailure({
    chatId,
    userText = '',
    targetHarnessId = '',
    cwd = '',
    activeBug = null,
    failedSessionId = '',
    errorMessage = '',
    clearInvalidSession = true,
  } = {}) {
    const ctx = this.getChatContext(chatId);
    const targetHarness = normalizeHarnessId(
      targetHarnessId || ctx.activeHarnessId,
      this.defaultHarnessId,
    );
    const prevSessionId = failedSessionId || ctx.nativeSessions?.[targetHarness]?.sessionId || '';

    if (clearInvalidSession && chatId && targetHarness) {
      this.invalidateNativeSession(chatId, targetHarness);
    }

    const errNote = errorMessage ? `（原因：${cleanSingleLine(errorMessage, 120)}）` : '';
    const handoffReasonNote = `${getHarnessDisplayName(targetHarness)} 原生会话续接失败${errNote}，已从统一上下文账本自动重建完整记忆并开启新会话，请无缝承接前文继续回答。`;

    const prepared = this.preparePrompt({
      chatId,
      userText,
      targetHarnessId: targetHarness,
      cwd,
      activeBug,
      forceHandoff: true,
      handoffReasonNote,
    });

    return {
      ...prepared,
      useNativeResume: false,
      nativeSessionId: null,
      fallbackFromSessionId: prevSessionId || null,
      reason: 'resume_fallback',
    };
  }

  _rememberMessageMemoryKey(messageId, memoryKey) {
    const mid = String(messageId || '').trim();
    const key = String(memoryKey || '').trim();
    if (!mid || !key) return;
    if (!this.state.messageMemoryKeys || typeof this.state.messageMemoryKeys !== 'object') {
      this.state.messageMemoryKeys = {};
    }
    delete this.state.messageMemoryKeys[mid];
    this.state.messageMemoryKeys[mid] = key;
    const keys = Object.keys(this.state.messageMemoryKeys);
    if (keys.length > MAX_MESSAGE_MEMORY_KEYS) {
      for (const k of keys.slice(0, keys.length - MAX_MESSAGE_MEMORY_KEYS)) {
        delete this.state.messageMemoryKeys[k];
      }
    }
  }

  /** 某条飞书消息当时被记进了哪一份记忆（话题接续原问题时用）。 */
  getMemoryKeyForMessage(messageId) {
    const mid = String(messageId || '').trim();
    if (!mid) return '';
    return String(this.state.messageMemoryKeys?.[mid] || '');
  }

  hasMemory(chatId) {
    const key = String(chatId || '').trim();
    const ctx = key ? this.state.chats[key] : null;
    if (!ctx) return false;
    return (Array.isArray(ctx.turns) && ctx.turns.length > 0) || Boolean(ctx.rollingSummary);
  }

  /**
   * 话题里的第一句追问：把话题根消息那一轮问答（只这一轮）复制进话题记忆，
   * 让追问接得上原问题，又不会把提问人在群里的其他记忆带进公共话题。
   * 目标记忆已有内容时不动。返回复制的条数。
   */
  seedFromMessageRound(targetKey, sourceKey, messageId) {
    const target = String(targetKey || '').trim();
    const source = String(sourceKey || '').trim();
    const mid = String(messageId || '').trim();
    if (!target || !source || !mid || target === source) return 0;
    if (this.hasMemory(target) || this.state.chats[target]?.seedBlocked) return 0;
    const sourceCtx = this.state.chats[source];
    if (!sourceCtx || !Array.isArray(sourceCtx.turns)) return 0;
    const picked = sourceCtx.turns.filter((t) => t && t.messageId === mid);
    if (picked.length === 0) return 0;
    const ctx = this._ensureChat(target);
    ctx.turns = picked.map((t) => ({
      ...t,
      attachments: Array.isArray(t.attachments) ? t.attachments.slice() : [],
    }));
    ctx.totalRounds = groupEntriesIntoRounds(ctx.turns).length;
    ctx.archivedRounds = 0;
    ctx.updatedAt = new Date().toISOString();
    this.save();
    return picked.length;
  }

  /**
   * 共享话题里只删某个发言人自己问的那几轮（连同助手对那几轮的回答），别人的不动；
   * 底层原生会话里也有这些内容，所以一并作废，下次从记忆重建。返回删掉的轮数。
   */
  removeSpeakerRounds(chatId, speakerId) {
    const key = String(chatId || '').trim();
    const sid = String(speakerId || '').trim();
    const ctx = key ? this.state.chats[key] : null;
    if (!ctx || !sid) return 0;
    const rounds = groupEntriesIntoRounds(ctx.turns);
    const kept = rounds.filter((round) => !round.some((t) => t.role === 'user' && t.speakerId === sid));
    const removed = rounds.length - kept.length;
    ctx.turns = kept.flat();
    ctx.nativeSessions = {};
    ctx.seedBlocked = true;
    ctx.totalRounds = (ctx.archivedRounds || 0) + kept.length;
    ctx.updatedAt = new Date().toISOString();
    this.save();
    return removed;
  }

  /** 有几轮分不清是谁问的（升级前留下的、没记发言人的旧记录）。 */
  countUnattributedRounds(chatId) {
    const ctx = this.state.chats[String(chatId || '').trim()];
    if (!ctx) return 0;
    return groupEntriesIntoRounds(ctx.turns).filter((round) =>
      round.some((t) => t.role === 'user' && !String(t.speakerId || '').trim()),
    ).length;
  }

  /** 列出以某个前缀开头的全部记忆键（例如某个群里每个人、每个话题各自那份）。 */
  listChatKeysWithPrefix(prefix) {
    const p = String(prefix || '');
    if (!p) return [];
    return Object.keys(this.state.chats).filter((k) => k.startsWith(p));
  }

  /** 删除以某个前缀开头的全部记忆（负责人清全群）。返回删掉了几份。 */
  deleteChatContextsWithPrefix(prefix) {
    const keys = this.listChatKeysWithPrefix(prefix);
    for (const k of keys) {
      delete this.state.chats[k];
    }
    if (keys.length > 0) {
      for (const [mid, key] of Object.entries(this.state.messageMemoryKeys || {})) {
        if (String(key).startsWith(prefix)) delete this.state.messageMemoryKeys[mid];
      }
      this.save();
    }
    return keys.length;
  }

  savePendingPrompt({
    chatId = '',
    userText = '',
    cwd = '',
    attachments = [],
    activeBug = null,
    failedHarnessId = '',
    memoryKey = '',
    requesterOpenId = '',
    isGroup = false,
    sourceMessageId = '',
  } = {}) {
    const now = Date.now();
    const pendingPromptId = `pp_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.state.pendingPrompts[pendingPromptId] = {
      pendingPromptId,
      chatId: String(chatId || '').trim(),
      userText: String(userText || ''),
      cwd: String(cwd || '').trim(),
      attachments: Array.isArray(attachments)
        ? attachments.map((a) => String(a || '').trim()).filter(Boolean)
        : [],
      activeBug: activeBug && typeof activeBug === 'object' ? { ...activeBug } : activeBug || null,
      failedHarnessId: normalizeHarnessId(failedHarnessId || ''),
      memoryKey: String(memoryKey || '').trim(),
      requesterOpenId: String(requesterOpenId || '').trim(),
      isGroup: Boolean(isGroup),
      sourceMessageId: String(sourceMessageId || '').trim(),
      createdAt: now,
    };

    // Prune expired / excess pending prompts
    const cutoff = now - PENDING_PROMPT_TTL_MS;
    for (const [id, item] of Object.entries(this.state.pendingPrompts)) {
      if (!item || typeof item.createdAt !== 'number' || item.createdAt < cutoff) {
        delete this.state.pendingPrompts[id];
      }
    }
    const keys = Object.keys(this.state.pendingPrompts);
    if (keys.length > MAX_PENDING_PROMPTS) {
      keys
        .sort(
          (a, b) =>
            (this.state.pendingPrompts[a]?.createdAt || 0) -
            (this.state.pendingPrompts[b]?.createdAt || 0),
        )
        .slice(0, keys.length - MAX_PENDING_PROMPTS)
        .forEach((k) => {
          delete this.state.pendingPrompts[k];
        });
    }

    this.save();
    return pendingPromptId;
  }

  getPendingPrompt(pendingPromptId) {
    const id = String(pendingPromptId || '').trim();
    if (!id) return null;
    const item = this.state.pendingPrompts?.[id];
    if (!item) return null;
    return {
      ...item,
      attachments: Array.isArray(item.attachments) ? item.attachments.slice() : [],
    };
  }

  consumePendingPrompt(pendingPromptId) {
    const item = this.getPendingPrompt(pendingPromptId);
    if (!item) return null;
    delete this.state.pendingPrompts[item.pendingPromptId];
    this.save();
    return item;
  }
}
