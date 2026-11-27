import fs from 'node:fs';
import path from 'node:path';

export const BUG_STATUSES = [
  'queued',
  'analyzing',
  'planned',
  'reported',
  'approved',
  'fixing',
  'fixed',
  'rejected',
  'failed',
];

const ACTIVE_DEDUP_STATUSES = new Set([
  'queued',
  'analyzing',
  'planned',
  'reported',
  'approved',
  'fixing',
]);

const MAX_PROCESSED_EVENTS = 2000;
const PROCESSED_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function createEmptyState() {
  return {
    version: 1,
    nextBugSeq: 1,
    lastReportSlot: '',
    reportChatId: '',
    bugs: [],
    chatSessions: {},
    processedEvents: {},
    dailyUsage: {},
    digests: {},
  };
}

export function normalizeTextForSimilarity(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, ' ')
    .replace(/\b(?:req|trace|request)[_-]?(?:id)?[:=]?[a-z0-9_-]{6,}\b/g, ' ')
    .replace(/\s+/g, '')
    .replace(/[，。！？、；：“”‘’（）【】《》,.!?;:'"()[\]{}<>\-_/\\|`~@#$%^&*+=]/g, '');
}

function toBigrams(str) {
  const map = new Map();
  if (!str) return map;
  if (str.length === 1) {
    map.set(str, 1);
    return map;
  }
  for (let i = 0; i < str.length - 1; i += 1) {
    const bg = str.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  return map;
}

export function computeTextSimilarity(a, b) {
  const na = normalizeTextForSimilarity(a);
  const nb = normalizeTextForSimilarity(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  const ba = toBigrams(na);
  const bb = toBigrams(nb);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;

  for (const count of ba.values()) totalA += count;
  for (const count of bb.values()) totalB += count;

  for (const [bg, countA] of ba.entries()) {
    const countB = bb.get(bg) || 0;
    overlap += Math.min(countA, countB);
  }

  return totalA + totalB === 0 ? 0 : (2 * overlap) / (totalA + totalB);
}

function formatBugId(seq) {
  return `BUG-${String(seq).padStart(3, '0')}`;
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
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
      // Brief synchronous pause for Windows AV/indexer lock release
      const start = Date.now();
      while (Date.now() - start < 25 * (attempt + 1)) {
        // spin wait briefly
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

export class BotStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.stateFile = options.stateFile || path.join(this.dataDir, 'state.json');
    this.similarityThreshold = options.similarityThreshold ?? 0.82;
    this.state = this._load();
  }

  _load() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    if (!fs.existsSync(this.stateFile)) {
      const empty = createEmptyState();
      atomicWriteJson(this.stateFile, empty);
      return empty;
    }

    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...createEmptyState(),
        ...parsed,
        bugs: Array.isArray(parsed?.bugs) ? parsed.bugs : [],
        chatSessions: parsed?.chatSessions && typeof parsed.chatSessions === 'object' ? parsed.chatSessions : {},
        processedEvents:
          parsed?.processedEvents && typeof parsed.processedEvents === 'object' ? parsed.processedEvents : {},
        dailyUsage:
          parsed?.dailyUsage && typeof parsed.dailyUsage === 'object' ? parsed.dailyUsage : {},
        digests:
          parsed?.digests && typeof parsed.digests === 'object' ? parsed.digests : {},
      };
    } catch {
      const backup = `${this.stateFile}.corrupt.${Date.now()}`;
      try {
        fs.copyFileSync(this.stateFile, backup);
      } catch {
        // ignore backup error
      }
      const fresh = createEmptyState();
      atomicWriteJson(this.stateFile, fresh);
      return fresh;
    }
  }

  save() {
    atomicWriteJson(this.stateFile, this.state);
  }

  hasProcessedEvent(eventKey) {
    if (!eventKey) return false;
    return Object.prototype.hasOwnProperty.call(this.state.processedEvents, eventKey);
  }

  markEventProcessed(eventKey) {
    if (!eventKey) return false;
    if (this.hasProcessedEvent(eventKey)) return false;

    const now = Date.now();
    this.state.processedEvents[eventKey] = now;
    const cutoff = now - PROCESSED_EVENT_TTL_MS;
    for (const [k, ts] of Object.entries(this.state.processedEvents)) {
      if (typeof ts === 'number' && ts < cutoff) {
        delete this.state.processedEvents[k];
      }
    }
    const keys = Object.keys(this.state.processedEvents);
    if (keys.length > MAX_PROCESSED_EVENTS) {
      const sorted = keys.sort((a, b) => this.state.processedEvents[a] - this.state.processedEvents[b]);
      const removeCount = keys.length - MAX_PROCESSED_EVENTS;
      for (let i = 0; i < removeCount; i += 1) {
        delete this.state.processedEvents[sorted[i]];
      }
    }
    this.save();
    return true;
  }

  findSimilarBug(rawText, repoPath, threshold = this.similarityThreshold) {
    const normInput = normalizeTextForSimilarity(rawText);
    if (!normInput) return null;

    let best = null;
    let bestScore = 0;

    for (const bug of this.state.bugs) {
      if (!ACTIVE_DEDUP_STATUSES.has(bug.status)) continue;
      if (repoPath && bug.repoPath && path.resolve(bug.repoPath) !== path.resolve(repoPath)) continue;

      const score = computeTextSimilarity(rawText, bug.rawText);
      if (score >= threshold && score > bestScore) {
        best = bug;
        bestScore = score;
      }
    }

    return best ? { bug: best, score: bestScore } : null;
  }

  findBugByBitableRecordId(recordId) {
    const target = String(recordId || '').trim();
    if (!target) return null;
    return this.state.bugs.find((b) => b.bitableRecordId === target) || null;
  }

  addBug({
    sourceChatId,
    sourceMessageId = '',
    reporterId = '',
    rawText,
    imagePaths = [],
    repoPath = '',
    bitableRecordId = '',
    source = 'feishu',
    meta = null,
  }) {
    if (bitableRecordId) {
      const existingByRecord = this.findBugByBitableRecordId(bitableRecordId);
      if (existingByRecord) {
        return { duplicate: true, bug: existingByRecord, similarity: 1 };
      }
    }

    const similar = this.findSimilarBug(rawText, repoPath);
    if (similar) {
      similar.bug.reportCount = (similar.bug.reportCount || 1) + 1;
      if (!Array.isArray(similar.bug.reporters)) {
        similar.bug.reporters = similar.bug.reporterId ? [similar.bug.reporterId] : [];
      }
      if (reporterId && !similar.bug.reporters.includes(reporterId)) {
        similar.bug.reporters.push(reporterId);
      }
      similar.bug.updatedAt = new Date().toISOString();
      this.save();
      return { duplicate: true, bug: similar.bug, similarity: similar.score };
    }

    const now = new Date().toISOString();
    const normalizedReporter = String(reporterId || '');
    const bug = {
      id: formatBugId(this.state.nextBugSeq),
      sourceChatId: String(sourceChatId || ''),
      sourceMessageId: String(sourceMessageId || ''),
      reporterId: normalizedReporter,
      reporters: normalizedReporter ? [normalizedReporter] : [],
      reportCount: 1,
      source: String(source || 'feishu'),
      bitableRecordId: String(bitableRecordId || ''),
      rawText: String(rawText || '').trim(),
      imagePaths: Array.isArray(imagePaths) ? imagePaths.slice() : [],
      repoPath: String(repoPath || ''),
      status: 'queued',
      agyConversationId: '',
      plan: null,
      fixResult: null,
      createdAt: now,
      updatedAt: now,
    };
    if (meta && typeof meta === 'object') {
      // 只收已知的来源字段：是报故障还是改代码请求、是否转给负责人处理、来自什么会话。
      if (meta.requestKind === 'bug' || meta.requestKind === 'change') bug.requestKind = meta.requestKind;
      if (meta.routedToOwner === true) bug.routedToOwner = true;
      if (meta.sourceChatType === 'group' || meta.sourceChatType === 'p2p') bug.sourceChatType = meta.sourceChatType;
      if (typeof meta.extraContext === 'string' && meta.extraContext.trim()) bug.extraContext = meta.extraContext.slice(0, 2000);
    }

    this.state.nextBugSeq += 1;
    this.state.bugs.push(bug);
    this.save();
    return { duplicate: false, bug, similarity: 0 };
  }

  getBug(id) {
    const target = String(id || '').trim().toUpperCase();
    return this.state.bugs.find((b) => b.id.toUpperCase() === target) || null;
  }

  listBugs(filter = {}) {
    let items = this.state.bugs.slice();
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      const set = new Set(statuses);
      items = items.filter((b) => set.has(b.status));
    }
    if (filter.chatId) {
      items = items.filter((b) => b.sourceChatId === filter.chatId);
    }
    return items;
  }

  updateBug(id, patch) {
    const bug = this.getBug(id);
    if (!bug) return null;

    if (patch.status && !BUG_STATUSES.includes(patch.status)) {
      throw new Error(`Invalid bug status: ${patch.status}`);
    }

    Object.assign(bug, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return bug;
  }

  getCountsByStatus() {
    const counts = {};
    for (const st of BUG_STATUSES) counts[st] = 0;
    for (const bug of this.state.bugs) {
      counts[bug.status] = (counts[bug.status] || 0) + 1;
    }
    return counts;
  }

  getLatestBugChatId() {
    for (let i = this.state.bugs.length - 1; i >= 0; i -= 1) {
      if (this.state.bugs[i].sourceChatId) return this.state.bugs[i].sourceChatId;
    }
    return '';
  }

  /**
   * 同事消息分类异常的记录（分类结果不合法、超时、出错，都已按报故障转负责人）：最多留最近 200 条，
   * 负责人可在数据文件（routeMisses 字段）或日志里查。
   */
  getRouteMisses() {
    return Array.isArray(this.state.routeMisses) ? this.state.routeMisses.slice() : [];
  }

  addRouteMiss(miss) {
    if (!miss || typeof miss !== 'object') return;
    const list = Array.isArray(this.state.routeMisses) ? this.state.routeMisses : [];
    list.push(miss);
    this.state.routeMisses = list.slice(-200);
    this.save();
  }

  /** 同事转给负责人的时间记录（毫秒时间戳），按人存，落盘，重启不清零。只保留最近一小时。 */
  getOwnerRouteHits(openId, now = Date.now()) {
    const all = this.state.ownerRouteHits && typeof this.state.ownerRouteHits === 'object' ? this.state.ownerRouteHits : {};
    const list = Array.isArray(all[openId]) ? all[openId] : [];
    return list.filter((t) => Number.isFinite(t) && now - t < 60 * 60 * 1000);
  }

  addOwnerRouteHit(openId, now = Date.now()) {
    const id = String(openId || '').trim();
    if (!id) return;
    const all = this.state.ownerRouteHits && typeof this.state.ownerRouteHits === 'object' ? this.state.ownerRouteHits : {};
    for (const [k, v] of Object.entries(all)) {
      const kept = (Array.isArray(v) ? v : []).filter((t) => Number.isFinite(t) && now - t < 60 * 60 * 1000);
      if (kept.length) all[k] = kept;
      else delete all[k];
    }
    all[id] = [...(all[id] || []), now];
    this.state.ownerRouteHits = all;
    this.save();
  }

  /** 负责人本人的私聊会话编号：带方案、审批按钮的卡片只发到这里（或按负责人 open_id 私发）。 */
  getOwnerP2pChatId() {
    return String(this.state.ownerP2pChatId || '');
  }

  setOwnerP2pChatId(chatId) {
    const cid = String(chatId || '').trim();
    if (!cid || this.state.ownerP2pChatId === cid) return;
    this.state.ownerP2pChatId = cid;
    this.save();
  }

  /** 会话类型（group / p2p）落盘，重启后仍能判断推送目标是不是群。最多记 1000 个。 */
  getChatType(chatId) {
    const t = this.state.chatTypes?.[String(chatId || '').trim()];
    return t === 'group' || t === 'p2p' ? t : '';
  }

  setChatType(chatId, type) {
    const cid = String(chatId || '').trim();
    if (!cid || (type !== 'group' && type !== 'p2p')) return;
    if (!this.state.chatTypes || typeof this.state.chatTypes !== 'object') this.state.chatTypes = {};
    if (this.state.chatTypes[cid] === type) return;
    delete this.state.chatTypes[cid];
    this.state.chatTypes[cid] = type;
    const keys = Object.keys(this.state.chatTypes);
    if (keys.length > 1000) {
      for (const k of keys.slice(0, keys.length - 1000)) delete this.state.chatTypes[k];
    }
    this.save();
  }

  getChatSession(chatId) {
    return this.state.chatSessions[chatId] || { conversationId: '', repoPath: '', updatedAt: '' };
  }

  setChatSession(chatId, patch) {
    const prev = this.getChatSession(chatId);
    this.state.chatSessions[chatId] = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.chatSessions[chatId];
  }

  clearChatConversation(chatId) {
    return this.setChatSession(chatId, { conversationId: '' });
  }

  getLastReportSlot() {
    return this.state.lastReportSlot || '';
  }

  setLastReportSlot(slotKey) {
    this.state.lastReportSlot = String(slotKey || '');
    this.save();
  }

  getReportChatId() {
    return this.state.reportChatId || '';
  }

  setReportChatId(chatId) {
    this.state.reportChatId = String(chatId || '').trim();
    this.save();
    return this.state.reportChatId;
  }

  saveDigest(bugIds = []) {
    if (!this.state.digests || typeof this.state.digests !== 'object') {
      this.state.digests = {};
    }
    const cleanIds = Array.from(new Set((Array.isArray(bugIds) ? bugIds : []).map((id) => String(id).trim()).filter(Boolean)));
    const digestId = `dg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.state.digests[digestId] = { bugIds: cleanIds, createdAt: Date.now() };
    const keys = Object.keys(this.state.digests);
    if (keys.length > 200) {
      keys
        .sort((a, b) => (this.state.digests[a]?.createdAt || 0) - (this.state.digests[b]?.createdAt || 0))
        .slice(0, keys.length - 200)
        .forEach((k) => {
          delete this.state.digests[k];
        });
    }
    this.save();
    return digestId;
  }

  getDigest(digestId) {
    const entry = this.state.digests?.[String(digestId || '').trim()];
    return Array.isArray(entry?.bugIds) ? entry.bugIds.slice() : [];
  }

  getDailyUsage(dateKey) {
    const key = dateKey || new Date().toISOString().slice(0, 10);
    const entry = this.state.dailyUsage?.[key];
    return entry && typeof entry === 'object'
      ? { runs: Number(entry.runs) || 0, totalTokens: Number(entry.totalTokens) || 0 }
      : { runs: 0, totalTokens: 0 };
  }

  recordAgyUsage({ totalTokens = 0, dateKey } = {}) {
    const key = dateKey || new Date().toISOString().slice(0, 10);
    if (!this.state.dailyUsage || typeof this.state.dailyUsage !== 'object') {
      this.state.dailyUsage = {};
    }
    const prev = this.getDailyUsage(key);
    const addTokens = Number.isFinite(Number(totalTokens)) && Number(totalTokens) > 0 ? Number(totalTokens) : 0;
    this.state.dailyUsage[key] = {
      runs: prev.runs + 1,
      totalTokens: prev.totalTokens + addTokens,
    };
    const dayKeys = Object.keys(this.state.dailyUsage).sort();
    while (dayKeys.length > 30) {
      const oldest = dayKeys.shift();
      delete this.state.dailyUsage[oldest];
    }
    this.save();
    return this.state.dailyUsage[key];
  }

  pruneHistory({ maxTerminalBugs = 500, digestRetentionDays = 30, nowMs = Date.now() } = {}) {
    let prunedBugs = 0;
    let prunedDigests = 0;

    const maxArchived = Math.max(0, Number.isFinite(Number(maxTerminalBugs)) ? Math.floor(Number(maxTerminalBugs)) : 500);
    const activeBugs = [];
    const terminalBugs = [];

    for (const bug of this.state.bugs) {
      if (ACTIVE_DEDUP_STATUSES.has(bug.status)) {
        activeBugs.push(bug);
      } else {
        terminalBugs.push(bug);
      }
    }

    if (terminalBugs.length > maxArchived) {
      const sortedTerminal = terminalBugs.slice().sort((a, b) => {
        const tsA = Date.parse(a.updatedAt || a.createdAt || '') || 0;
        const tsB = Date.parse(b.updatedAt || b.createdAt || '') || 0;
        return tsA - tsB;
      });
      const dropCount = sortedTerminal.length - maxArchived;
      const dropIds = new Set(sortedTerminal.slice(0, dropCount).map((b) => b.id));
      const nextBugs = this.state.bugs.filter((b) => !dropIds.has(b.id));
      prunedBugs = this.state.bugs.length - nextBugs.length;
      this.state.bugs = nextBugs;
    }

    if (this.state.digests && typeof this.state.digests === 'object') {
      const digestCutoff = nowMs - Math.max(1, Number(digestRetentionDays) || 30) * 24 * 60 * 60 * 1000;
      for (const [key, entry] of Object.entries(this.state.digests)) {
        const ts = Number(entry?.createdAt) || 0;
        if (ts > 0 && ts < digestCutoff) {
          delete this.state.digests[key];
          prunedDigests += 1;
        }
      }
    }

    if (prunedBugs > 0 || prunedDigests > 0) {
      this.save();
    }

    return { prunedBugs, prunedDigests };
  }

  recoverInFlight() {
    let changed = false;
    const now = new Date().toISOString();
    for (const bug of this.state.bugs) {
      if (bug.status === 'analyzing') {
        bug.status = 'queued';
        bug.updatedAt = now;
        changed = true;
      } else if (bug.status === 'fixing') {
        bug.status = 'failed';
        bug.fixResult = {
          ...(bug.fixResult || {}),
          error: '服务重启时修复任务中断，请在飞书重新点击同意修改。',
          finishedAt: now,
        };
        bug.updatedAt = now;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  /**
   * 离线安全同步 state.json 中跟随全局默认目录的会话记录（DP5 唯一状态仓储出口）。
   */
  static syncGlobalTargetRepoFile(stateFilePath, prevRepo = '', nextRepo = '') {
    const targetPath = String(stateFilePath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { changed: false, updatedChats: 0 };
    }
    const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.chatSessions || typeof parsed.chatSessions !== 'object') {
      return { changed: false, updatedChats: 0 };
    }
    const prevRaw = String(prevRepo || '').trim();
    const nextRaw = String(nextRepo || '').trim();
    const prevNorm = prevRaw ? path.resolve(prevRaw) : '';
    const nextNorm = nextRaw ? path.resolve(nextRaw) : '';
    let changed = false;
    let updatedChats = 0;
    for (const [, sess] of Object.entries(parsed.chatSessions)) {
      if (!sess || typeof sess !== 'object') continue;
      const curRaw = String(sess.repoPath || '').trim();
      const curNorm = curRaw ? path.resolve(curRaw) : '';
      const followsGlobal =
        sess.repoFollowsGlobal === true ||
        !curNorm ||
        (prevNorm && curNorm === prevNorm);
      if (!followsGlobal) continue;
      if (curNorm !== nextNorm || sess.repoFollowsGlobal !== true) {
        sess.repoPath = nextNorm;
        sess.repoFollowsGlobal = true;
        if (curNorm !== nextNorm) {
          sess.conversationId = '';
        }
        changed = true;
        updatedChats += 1;
      }
    }
    if (changed) {
      atomicWriteJson(targetPath, parsed);
    }
    return { changed, updatedChats };
  }
}
