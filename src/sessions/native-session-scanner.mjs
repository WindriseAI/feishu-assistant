import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { countTokens } from 'gpt-tokenizer';
import { compressTurnsIntoSummary } from '../context-ledger.mjs';
import { redactSensitive } from '../logger.mjs';

export const DEFAULT_COMPACT_THRESHOLD_RATIO = 0.75;
export const DEFAULT_CRITICAL_THRESHOLD_RATIO = 0.9;
export const DEFAULT_PRIMARY_SESSION_LIMIT = 5;

const MAX_HEAD_READ_BYTES = 32 * 1024;
const MAX_TAIL_READ_BYTES = 16 * 1024;

const FORBIDDEN_SECRET_BASENAME_RE =
  /(^\.env($|\.)|^auth\.json$|^credentials\.json$|^secrets?\.json$|^tokens?\.json$|^settings(\.local)?\.json$|^config\.toml$|^\.npmrc$|^\.netrc$|^id_rsa|^id_ed25519|\.(pem|p12|pfx|key)$|(secret|credential|apikey|api_key|password|token).*\.(json|txt|ya?ml|toml|ini|conf)$)/i;

const FORBIDDEN_SECRET_DIR_NAMES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  'keychain',
  'credentials',
  'secrets',
]);

const HARNESS_WINDOW_DEFAULTS = Object.freeze({
  claude: 200_000,
  codex: 200_000,
  agy: 1_000_000,
  gemini: 1_000_000,
  arkcli: 128_000,
  'ark-coding-plan': 128_000,
  opencode: 128_000,
  qwen: 128_000,
  kimi: 128_000,
  qoder: 128_000,
  omp: 128_000,
  custom: 128_000,
  default: 128_000,
});

const MODEL_WINDOW_OVERRIDES = Object.freeze([
  [/gpt-4o|gpt-4\.1|gpt-5/i, 128_000],
  [/o1|o3|o4/i, 200_000],
  [/claude/i, 200_000],
  [/gemini/i, 1_000_000],
  [/qwen|deepseek|kimi|doubao/i, 128_000],
  [/mini|small|8k/i, 32_000],
]);

const HARNESS_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex CLI',
  agy: 'Antigravity',
  omp: 'OMP',
});

export function isForbiddenSecretPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const base = segments[segments.length - 1];
  if (FORBIDDEN_SECRET_BASENAME_RE.test(base)) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (FORBIDDEN_SECRET_DIR_NAMES.has(segments[i].toLowerCase())) {
      return true;
    }
  }
  return false;
}

function makeSessionRef(harnessId, sessionId) {
  const hash = crypto
    .createHash('sha256')
    .update(`${harnessId}:${sessionId}`)
    .digest('hex')
    .slice(0, 10);
  return `ns_${hash}`;
}

function cleanPreviewTitle(text, maxLen = 72) {
  const cleaned = redactSensitive(String(text || ''))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if (typeof block.text === 'string') parts.push(block.text);
        else if (typeof block.input_text === 'string') parts.push(block.input_text);
        else if (typeof block.content === 'string') parts.push(block.content);
      }
    }
    return parts.join(' ');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function readBoundedHeadTail(filePath) {
  if (isForbiddenSecretPath(filePath)) return '';
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return '';
    fd = fs.openSync(filePath, 'r');

    if (stat.size <= MAX_HEAD_READ_BYTES + MAX_TAIL_READ_BYTES) {
      const buf = Buffer.alloc(stat.size);
      fs.readSync(fd, buf, 0, stat.size, 0);
      return buf.toString('utf8');
    }

    const headBuf = Buffer.alloc(MAX_HEAD_READ_BYTES);
    fs.readSync(fd, headBuf, 0, MAX_HEAD_READ_BYTES, 0);
    const tailBuf = Buffer.alloc(MAX_TAIL_READ_BYTES);
    fs.readSync(fd, tailBuf, 0, MAX_TAIL_READ_BYTES, stat.size - MAX_TAIL_READ_BYTES);
    return `${headBuf.toString('utf8')}\n${tailBuf.toString('utf8')}`;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function collectFilesLimited(rootDir, { maxDepth = 4, maxFiles = 120, matchFile }) {
  const results = [];
  function walk(dir, depth) {
    if (depth < 0 || results.length >= maxFiles) return;
    const entries = safeReaddir(dir);
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      if (isForbiddenSecretPath(fullPath)) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(fullPath, depth - 1);
      } else if (entry.isFile()) {
        if (matchFile && !matchFile(entry.name, fullPath)) continue;
        try {
          const stat = fs.statSync(fullPath);
          results.push({ path: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {
          // Skip unreadable file.
        }
      }
    }
  }
  if (rootDir && fs.existsSync(rootDir)) {
    walk(rootDir, maxDepth);
  }
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function parseClaudeSessionFile(fileEntry) {
  const raw = readBoundedHeadTail(fileEntry.path);
  if (!raw) return null;

  let sessionId = path.basename(fileEntry.path, '.jsonl');
  let cwd = '';
  let title = '';
  let summaryTitle = '';
  let updatedAt = new Date(fileEntry.mtimeMs).toISOString();
  let messageCount = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
      sessionId = obj.sessionId.trim();
    }
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }
    if (typeof obj.timestamp === 'string' && obj.timestamp.trim()) {
      updatedAt = obj.timestamp.trim();
    }
    if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
      summaryTitle = obj.summary.trim();
    }
    const role = obj.message?.role || obj.type;
    if (role === 'user' || role === 'assistant') {
      messageCount += 1;
      if (!title && role === 'user') {
        const text = extractTextFromMessageContent(obj.message?.content ?? obj.content);
        const candidate = cleanPreviewTitle(text);
        if (candidate && !candidate.startsWith('Caveat:')) {
          title = candidate;
        }
      }
    }
  }

  const finalTitle = cleanPreviewTitle(summaryTitle || title) || `Claude 会话 ${sessionId.slice(0, 8)}`;
  return {
    id: makeSessionRef('claude', sessionId),
    harnessId: 'claude',
    harnessLabel: HARNESS_LABELS.claude,
    sessionId,
    title: finalTitle,
    cwd,
    repoName: cwd ? path.basename(cwd) : '',
    updatedAt,
    updatedAtMs: Date.parse(updatedAt) || fileEntry.mtimeMs,
    sourceFile: fileEntry.path,
    messageCount,
  };
}

function parseCodexSessionFile(fileEntry) {
  const raw = readBoundedHeadTail(fileEntry.path);
  if (!raw) return null;

  let sessionId = path.basename(fileEntry.path, '.jsonl');
  let cwd = '';
  let title = '';
  let updatedAt = new Date(fileEntry.mtimeMs).toISOString();
  let messageCount = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (typeof obj.timestamp === 'string' && obj.timestamp.trim()) {
      updatedAt = obj.timestamp.trim();
    }

    if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
      if (typeof obj.payload.id === 'string' && obj.payload.id.trim()) {
        sessionId = obj.payload.id.trim();
      }
      if (typeof obj.payload.cwd === 'string' && obj.payload.cwd.trim()) {
        cwd = obj.payload.cwd.trim();
      }
    }

    if (obj.type === 'event_msg' && obj.payload?.type === 'user_message') {
      messageCount += 1;
      if (!title) {
        title = cleanPreviewTitle(obj.payload.message || obj.payload.text || '');
      }
    } else if (obj.type === 'response_item' && obj.payload?.type === 'message') {
      const role = obj.payload.role;
      if (role === 'user' || role === 'assistant') {
        messageCount += 1;
        if (!title && role === 'user') {
          const text = extractTextFromMessageContent(obj.payload.content);
          const candidate = cleanPreviewTitle(text);
          if (candidate && !candidate.startsWith('# AGENTS.md') && !candidate.startsWith('<environment_context>')) {
            title = candidate;
          }
        }
      }
    }
  }

  return {
    id: makeSessionRef('codex', sessionId),
    harnessId: 'codex',
    harnessLabel: HARNESS_LABELS.codex,
    sessionId,
    title: title || `Codex 会话 ${sessionId.slice(0, 8)}`,
    cwd,
    repoName: cwd ? path.basename(cwd) : '',
    updatedAt,
    updatedAtMs: Date.parse(updatedAt) || fileEntry.mtimeMs,
    sourceFile: fileEntry.path,
    messageCount,
  };
}

function parseAgyBrainSessionDir(convDirPath, convId) {
  const transcriptPath = path.join(convDirPath, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath) || isForbiddenSecretPath(transcriptPath)) return null;

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }

  const raw = readBoundedHeadTail(transcriptPath);
  if (!raw) return null;

  let title = '';
  let cwd = '';
  let updatedAt = new Date(stat.mtimeMs).toISOString();
  let messageCount = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (typeof obj.timestamp === 'string' && obj.timestamp.trim()) {
      updatedAt = obj.timestamp.trim();
    }
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }
    if (!cwd && typeof obj.workspace === 'string' && obj.workspace.trim()) {
      cwd = obj.workspace.trim();
    }

    const role = obj.role || obj.type;
    if (role === 'user' || role === 'assistant' || role === 'model') {
      messageCount += 1;
      if (!title && role === 'user') {
        const text = extractTextFromMessageContent(obj.content ?? obj.text ?? obj.message);
        const candidate = cleanPreviewTitle(text);
        if (candidate) title = candidate;
      }
    }
  }

  return {
    id: makeSessionRef('agy', convId),
    harnessId: 'agy',
    harnessLabel: HARNESS_LABELS.agy,
    sessionId: convId,
    title: title || `Antigravity 会话 ${convId.slice(0, 8)}`,
    cwd,
    repoName: cwd ? path.basename(cwd) : '',
    updatedAt,
    updatedAtMs: Date.parse(updatedAt) || stat.mtimeMs,
    sourceFile: transcriptPath,
    messageCount,
  };
}

function parseOmpSessionFile(fileEntry) {
  const filePath = fileEntry?.path || fileEntry?.filePath || '';
  if (!filePath || isForbiddenSecretPath(filePath)) return null;
  const raw = readBoundedHeadTail(filePath);
  if (!raw.trim()) return null;

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  let sessionId = '';
  let cwd = '';
  let title = '';
  let updatedAt = new Date(fileEntry.mtimeMs).toISOString();
  let messageCount = 0;

  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'session') {
      if (!sessionId && typeof obj.id === 'string' && obj.id.trim()) sessionId = obj.id.trim();
      if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) cwd = obj.cwd.trim();
      if (obj.timestamp) updatedAt = String(obj.timestamp);
      continue;
    }
    if (obj.type === 'title' && !title) {
      const candidate = cleanPreviewTitle(obj.title || obj.text || obj.value || '');
      if (candidate) title = candidate;
      continue;
    }
    const msgObj = obj.message && typeof obj.message === 'object' ? obj.message : obj;
    const role = String(msgObj.role || obj.role || '').toLowerCase();
    if (role === 'user' || role === 'assistant') {
      messageCount += 1;
      if (obj.timestamp || msgObj.timestamp) {
        const tsVal = obj.timestamp || msgObj.timestamp;
        updatedAt = typeof tsVal === 'number' ? new Date(tsVal).toISOString() : String(tsVal);
      }
      if (!title && role === 'user') {
        const text = extractTextFromMessageContent(msgObj.content ?? msgObj.text ?? obj.content);
        const candidate = cleanPreviewTitle(text);
        if (candidate) title = candidate;
      }
    }
  }

  if (!sessionId) {
    const base = path.basename(filePath, '.jsonl');
    const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
    sessionId = uuidMatch ? uuidMatch[1] : base;
  }
  if (!sessionId) return null;

  return {
    id: makeSessionRef('omp', sessionId),
    harnessId: 'omp',
    harnessLabel: HARNESS_LABELS.omp,
    sessionId,
    title: title || `OMP 会话 ${sessionId.slice(0, 8)}`,
    cwd,
    repoName: cwd ? path.basename(cwd) : '',
    updatedAt,
    updatedAtMs: Date.parse(updatedAt) || fileEntry.mtimeMs,
    sourceFile: filePath,
    messageCount,
  };
}

function isSameOrSubdir(candidatePath, baseDir) {
  const cleanCandidate = String(candidatePath || '').trim();
  const cleanBase = String(baseDir || '').trim();
  if (!cleanCandidate || !cleanBase) return false;
  const resolvedCandidate = path.resolve(cleanCandidate);
  const resolvedBase = path.resolve(cleanBase);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Read-only scanner for local Claude Code, Codex CLI, Antigravity, and OMP recent sessions.
 * Strictly skips any secret, credential, token, or config files.
 */
export function scanNativeSessions({
  homeDir = os.homedir(),
  claudeProjectsDir = '',
  codexSessionsDir = '',
  agyBrainDir = '',
  ompSessionsDir = '',
  limit = 15,
  perHarnessScanLimit = 25,
  chatType = 'p2p',
  isGroup = false,
  repoPath = '',
} = {}) {
  const groupMode = Boolean(isGroup) || chatType === 'group';
  const cleanRepo = String(repoPath || '').trim();
  // Group chats must never broadcast cross-project personal CLI histories from the owner's computer.
  if (groupMode && !cleanRepo) {
    return [];
  }

  const claudeDir = claudeProjectsDir || path.join(homeDir, '.claude', 'projects');
  const codexDir = codexSessionsDir || path.join(homeDir, '.codex', 'sessions');
  const agyDir = agyBrainDir || path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
  const ompDir = ompSessionsDir || path.join(homeDir, '.omp', 'agent', 'sessions');

  const collected = [];

  const claudeFiles = collectFilesLimited(claudeDir, {
    maxDepth: 3,
    maxFiles: perHarnessScanLimit,
    matchFile: (name) => name.endsWith('.jsonl') && !name.startsWith('agent-'),
  });
  for (const fileEntry of claudeFiles) {
    const parsed = parseClaudeSessionFile(fileEntry);
    if (parsed) collected.push(parsed);
  }

  const codexFiles = collectFilesLimited(codexDir, {
    maxDepth: 4,
    maxFiles: perHarnessScanLimit,
    matchFile: (name) => name.endsWith('.jsonl'),
  });
  for (const fileEntry of codexFiles) {
    const parsed = parseCodexSessionFile(fileEntry);
    if (parsed) collected.push(parsed);
  }

  if (agyDir && fs.existsSync(agyDir)) {
    const agyEntries = safeReaddir(agyDir)
      .filter((entry) => entry.isDirectory() && !isForbiddenSecretPath(entry.name))
      .map((entry) => {
        const dirPath = path.join(agyDir, entry.name);
        try {
          return { name: entry.name, dirPath, mtimeMs: fs.statSync(dirPath).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, perHarnessScanLimit);

    for (const item of agyEntries) {
      const parsed = parseAgyBrainSessionDir(item.dirPath, item.name);
      if (parsed) collected.push(parsed);
    }
  }

  const ompFiles = collectFilesLimited(ompDir, {
    maxDepth: 3,
    maxFiles: perHarnessScanLimit,
    matchFile: (name) => name.endsWith('.jsonl'),
  });
  for (const fileEntry of ompFiles) {
    const parsed = parseOmpSessionFile(fileEntry);
    if (parsed) collected.push(parsed);
  }

  const deduped = new Map();
  for (const item of collected) {
    if (groupMode && !isSameOrSubdir(item.cwd, cleanRepo)) {
      continue;
    }
    const key = `${item.harnessId}:${item.sessionId}`;
    const prev = deduped.get(key);
    if (!prev || item.updatedAtMs > prev.updatedAtMs) {
      deduped.set(key, item);
    }
  }

  return Array.from(deduped.values())
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, Math.max(1, Number(limit) || 15))
    .map(({ updatedAtMs: _ms, ...rest }) => rest);
}

/**
 * Binds a discovered local native session to the active Feishu chat so the user can
 * seamlessly continue a desktop terminal session from mobile.
 */
export function resumeNativeSessionToChat({
  chatId,
  session,
  store = null,
  ledger = null,
  chatType = 'p2p',
  isGroup = false,
  currentRepoPath = '',
} = {}) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId) {
    return { ok: false, code: 'invalid_chat', error: '缺少飞书会话标识' };
  }
  if (!session || !session.harnessId || !session.sessionId) {
    return { ok: false, code: 'invalid_session', error: '未找到有效的原生历史会话记录' };
  }

  const cwdExists = Boolean(session.cwd && fs.existsSync(session.cwd) && fs.statSync(session.cwd).isDirectory());
  const effectiveRepo = cwdExists ? path.resolve(session.cwd) : '';

  if (Boolean(isGroup) || chatType === 'group') {
    const cleanCurrentRepo = String(currentRepoPath || '').trim();
    if (effectiveRepo && (!cleanCurrentRepo || !isSameOrSubdir(effectiveRepo, cleanCurrentRepo))) {
      return {
        ok: false,
        code: 'group_cross_repo_blocked',
        error: '为保护电脑隐私，群聊不支持通过历史会话切换到其他个人目录，请在私聊操作。',
      };
    }
  }

  if (store?.setChatSession) {
    store.setChatSession(cleanChatId, {
      conversationId: session.sessionId,
      ...(effectiveRepo ? { repoPath: effectiveRepo, repoFollowsGlobal: false } : {}),
    });
  }

  if (ledger) {
    if (typeof ledger._ensureChat === 'function') {
      const ctx = ledger._ensureChat(cleanChatId);
      const now = new Date().toISOString();
      ctx.activeHarnessId = session.harnessId;
      ctx.lastTurnHarnessId = session.harnessId;
      if (effectiveRepo) {
        ctx.activeRepoPath = effectiveRepo;
      }
      ctx.nativeSessions[session.harnessId] = {
        sessionId: session.sessionId,
        cwd: effectiveRepo || ctx.activeRepoPath || '',
        updatedAt: now,
      };
      ctx.updatedAt = now;
      ledger.save?.();
    } else {
      ledger.setActiveHarness?.(cleanChatId, session.harnessId);
      if (effectiveRepo) {
        ledger.setActiveRepoPath?.(cleanChatId, effectiveRepo);
      }
    }
  }

  return {
    ok: true,
    harnessId: session.harnessId,
    harnessLabel: session.harnessLabel || HARNESS_LABELS[session.harnessId] || session.harnessId,
    sessionId: session.sessionId,
    repoPath: effectiveRepo,
    cwdMissing: Boolean(session.cwd && !cwdExists),
    title: session.title,
    message: effectiveRepo
      ? `已接管 ${session.harnessLabel || session.harnessId} 会话「${session.title}」，可直接接着聊`
      : `已接管 ${session.harnessLabel || session.harnessId} 会话「${session.title}」（原目录未找到，将沿用当前工作目录）`,
  };
}

export function countTextTokens(text) {
  const str = String(text || '');
  if (!str) return 0;
  return countTokens(str);
}

export function resolveContextWindowTokens({ harnessId = '', modelId = '', windowTokens = 0 } = {}) {
  if (Number(windowTokens) > 0) {
    return Math.floor(Number(windowTokens));
  }
  const cleanModel = String(modelId || '').trim();
  if (cleanModel) {
    for (const [regex, limit] of MODEL_WINDOW_OVERRIDES) {
      if (regex.test(cleanModel)) return limit;
    }
  }
  const cleanHarness = String(harnessId || '').trim().toLowerCase();
  return HARNESS_WINDOW_DEFAULTS[cleanHarness] || HARNESS_WINDOW_DEFAULTS.default;
}

/**
 * Accurately measures portable ContextLedger + pending prompt token occupancy via gpt-tokenizer.
 * Progressive disclosure: hintText is empty and shouldSuggestCompact is false below thresholdRatio (75%).
 */
export function measurePromptBudget({
  chatContext = null,
  ledger = null,
  chatId = '',
  pendingUserText = '',
  harnessId = '',
  modelId = '',
  windowTokens = 0,
  thresholdRatio = DEFAULT_COMPACT_THRESHOLD_RATIO,
  criticalRatio = DEFAULT_CRITICAL_THRESHOLD_RATIO,
} = {}) {
  const ctx =
    chatContext ||
    (ledger && chatId && typeof ledger.getChatContext === 'function' ? ledger.getChatContext(chatId) : null) || {
      activeHarnessId: harnessId || 'agy',
      rollingSummary: '',
      turns: [],
      archivedRounds: 0,
      totalRounds: 0,
    };

  const effectiveHarness = harnessId || ctx.activeHarnessId || 'agy';
  const resolvedWindow = resolveContextWindowTokens({
    harnessId: effectiveHarness,
    modelId,
    windowTokens,
  });

  const rollingSummaryTokens = countTextTokens(ctx.rollingSummary || '');
  const turns = Array.isArray(ctx.turns) ? ctx.turns : [];
  let recentTurnsTokens = 0;
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    recentTurnsTokens += countTextTokens(turn.text || '') + 4;
  }
  const pendingInputTokens = countTextTokens(pendingUserText || '');
  const totalTokens = rollingSummaryTokens + recentTurnsTokens + pendingInputTokens;
  const ratio = resolvedWindow > 0 ? totalTokens / resolvedWindow : 0;
  const percent = Math.round(ratio * 100);
  const shouldSuggestCompact = ratio >= thresholdRatio;
  const isCritical = ratio >= criticalRatio;

  let recentRounds = 0;
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i]?.role === 'user') recentRounds += 1;
  }
  if (recentRounds === 0 && turns.length > 0) recentRounds = 1;

  const hintText = shouldSuggestCompact
    ? isCritical
      ? `上下文已占 ${percent}%（接近上限）· 建议立即一键压缩保留核心结论`
      : `上下文已占 ${percent}% · 点此一键压缩保留核心结论`
    : '';

  return {
    tokens: totalTokens,
    windowTokens: resolvedWindow,
    ratio: Number(ratio.toFixed(4)),
    percent,
    thresholdRatio,
    shouldSuggestCompact,
    isCritical,
    breakdown: {
      rollingSummaryTokens,
      recentTurnsTokens,
      pendingInputTokens,
      totalRounds: Number(ctx.totalRounds || (ctx.archivedRounds || 0) + recentRounds),
      recentRounds,
    },
    hintText,
  };
}

function splitTurnsIntoRounds(turns = []) {
  const rounds = [];
  let current = [];
  for (const entry of Array.isArray(turns) ? turns : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.role === 'user' && current.length > 0) {
      rounds.push(current);
      current = [entry];
    } else {
      current.push(entry);
    }
  }
  if (current.length > 0) rounds.push(current);
  return rounds;
}

/**
 * Compresses older turns in a chat's ContextLedger into its bounded rollingSummary
 * using pure local rules + exact gpt-tokenizer before/after accounting.
 */
export function compactChatContext({
  ledger = null,
  chatId = '',
  chatContext = null,
  keepRecentRounds = 2,
  maxSummaryChars = 2400,
  harnessId = '',
  modelId = '',
  windowTokens = 0,
} = {}) {
  const targetCtx =
    ledger && chatId && typeof ledger._ensureChat === 'function'
      ? ledger._ensureChat(chatId)
      : chatContext
        ? structuredClone(chatContext)
        : null;

  if (!targetCtx) {
    return { ok: false, compacted: false, error: '未找到可压缩的会话上下文' };
  }

  const beforeBudget = measurePromptBudget({
    chatContext: targetCtx,
    harnessId: harnessId || targetCtx.activeHarnessId,
    modelId,
    windowTokens,
  });

  const rounds = splitTurnsIntoRounds(targetCtx.turns);
  const keepCount = Math.max(1, Number(keepRecentRounds) || 2);

  if (rounds.length <= keepCount) {
    return {
      ok: true,
      compacted: false,
      beforeTokens: beforeBudget.tokens,
      afterTokens: beforeBudget.tokens,
      savedTokens: 0,
      savedPercent: 0,
      archivedRoundsAdded: 0,
      remainingRecentRounds: rounds.length,
      budgetAfter: beforeBudget,
      context: targetCtx,
      message: '当前上下文已经很精简，无需压缩',
    };
  }

  const evictCount = rounds.length - keepCount;
  const evictedEntries = rounds.slice(0, evictCount).flat();
  const keptEntries = rounds.slice(evictCount).flat();

  const compressed = compressTurnsIntoSummary(targetCtx.rollingSummaryState, evictedEntries, {
    maxChars: maxSummaryChars,
  });

  targetCtx.rollingSummaryState = compressed.summaryState;
  targetCtx.rollingSummary = compressed.rollingSummary;
  targetCtx.archivedRounds = compressed.summaryState.archivedRounds;
  targetCtx.turns = keptEntries;
  targetCtx.totalRounds = targetCtx.archivedRounds + keepCount;
  targetCtx.updatedAt = new Date().toISOString();

  if (ledger && typeof ledger.save === 'function') {
    ledger.save();
  }

  const afterBudget = measurePromptBudget({
    chatContext: targetCtx,
    harnessId: harnessId || targetCtx.activeHarnessId,
    modelId,
    windowTokens,
  });

  const savedTokens = Math.max(0, beforeBudget.tokens - afterBudget.tokens);
  const savedPercent =
    beforeBudget.tokens > 0 ? Math.round((savedTokens / beforeBudget.tokens) * 100) : 0;

  return {
    ok: true,
    compacted: true,
    beforeTokens: beforeBudget.tokens,
    afterTokens: afterBudget.tokens,
    savedTokens,
    savedPercent,
    archivedRoundsAdded: compressed.addedRounds,
    remainingRecentRounds: keepCount,
    budgetAfter: afterBudget,
    summaryPreview: targetCtx.rollingSummary,
    context: targetCtx,
    message: `已压缩上下文：从 ${beforeBudget.tokens} 降至 ${afterBudget.tokens} tokens（省下 ${savedPercent}%），核心结论与最近 ${keepCount} 轮已完整保留`,
  };
}
