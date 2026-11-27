import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDefaultWorkDir } from './config.mjs';
import { runHarnessTask } from './harnesses/adapters.mjs';
import { getHarnessDescriptor } from './harnesses/registry.mjs';
import { redactSensitive } from './logger.mjs';
import { buildOverseasCliProxyEnv } from './infra/network-proxy.mjs';
import { killProcessTreeSafe } from './runtime-guards/process-watchdog.mjs';

const PROTECTED_BRANCH_RE = /^(?:main|master|release\/.+)$/i;

export const FEISHU_ASSISTANT_CONTEXT_HINT = [
  '【飞书助手环境说明】你当前正通过飞书聊天窗口协助用户。',
  '用户真实可用的飞书口令：发「设置」（或 /settings、/status）打开设置与状态卡；发「切换AI」（或 /ai、/harness）切换电脑上的 AI、模型和思考档位；发「换目录」（或 /repo）切换工作目录；发「历史」（或 /sessions）查看并接续历史对话；发「自检」（或 /doctor）排查 AI 状态；发「用量」（或 /quota）查看消耗；发「停止」（或 /stop）中断当前任务。',
  '注意：请直接用自然平实的中文回答，不要编造上面未列出的命令，也不要堆砌长破折号。',
].join('\n');

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatBranchTimestamp(date = new Date()) {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

const DEFAULT_CHILD_NO_PROXY = ['127.0.0.1', 'localhost', '::1', '.feishu.cn', 'open.feishu.cn'];

function mergeChildNoProxy(rawValue = '') {
  const list = String(rawValue || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(list.map((s) => s.toLowerCase()));
  for (const host of DEFAULT_CHILD_NO_PROXY) {
    if (!seen.has(host.toLowerCase())) {
      list.push(host);
      seen.add(host.toLowerCase());
    }
  }
  return list.join(',');
}

function createQueueAbortError(message = '任务在排队期间已取消') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.aborted = true;
  return err;
}

function normalizeRepoLockKey(repoPath) {
  const raw = String(repoPath || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function buildSanitizedChildEnv(baseEnv = process.env) {
  const cleanEnv = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    if (/^(FEISHU_|LARK_)/i.test(key)) continue;
    if (/(APP_SECRET|ENCRYPT_KEY|VERIFICATION_TOKEN)/i.test(key)) continue;
    cleanEnv[key] = val;
  }
  const mergedNoProxy = mergeChildNoProxy(cleanEnv.NO_PROXY || cleanEnv.no_proxy || '');
  cleanEnv.NO_PROXY = mergedNoProxy;
  cleanEnv.no_proxy = mergedNoProxy;
  cleanEnv.PYTHONIOENCODING = 'utf-8';
  cleanEnv.LANG = cleanEnv.LANG || 'zh_CN.UTF-8';
  return cleanEnv;
}

export function resolveAgyExecutable(configuredBin = 'agy') {
  const bin = String(configuredBin || 'agy').trim() || 'agy';
  if (process.platform !== 'win32') return bin;
  if (bin.includes('\\') || bin.includes('/') || bin.toLowerCase().endsWith('.exe')) {
    return bin;
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const targetExe = `${bin}.exe`;
  for (const dir of pathDirs) {
    const candidate = path.join(dir, targetExe);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return bin;
}

export function killProcessTree(pid) {
  if (!pid || pid <= 0) {
    return Promise.resolve();
  }
  return killProcessTreeSafe(pid).then(() => {});
}

export function isSensitiveEnvPath(filePath) {
  const base = path.posix.basename(String(filePath || '').replace(/\\/g, '/')).toLowerCase();
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') {
    return false;
  }
  return base === '.env' || base.startsWith('.env.');
}

export function assertSafeGitArgs(args = []) {
  const list = (Array.isArray(args) ? args : []).map((a) => String(a));
  if (list.length === 0) {
    throw new Error('安全拦截：禁止空 git 参数');
  }
  const sub = list[0].toLowerCase();

  if (sub === 'push') {
    const hasForce = list.some(
      (arg) =>
        arg === '--force' ||
        arg === '-f' ||
        arg.startsWith('--force-with-lease') ||
        arg.startsWith('--force-if-includes') ||
        (arg.startsWith('+') && arg.length > 1),
    );
    if (hasForce) {
      throw new Error('安全拦截：严禁执行 git push --force / -f / --force-with-lease');
    }
  }

  if (sub === 'reset' && list.includes('--hard')) {
    throw new Error('安全拦截：严禁执行 git reset --hard');
  }

  if (sub === 'clean') {
    const hasForce = list.some((arg) => arg === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg));
    if (hasForce) {
      throw new Error('安全拦截：严禁执行 git clean -f / -fdx');
    }
  }

  if (sub === 'merge' || sub === 'rebase') {
    throw new Error(`安全拦截：严禁机器人自动执行 git ${sub}`);
  }

  if (sub === 'worktree' && list[1] === 'add') {
    const bIdx = list.indexOf('-b');
    const branchName = bIdx >= 0 ? list[bIdx + 1] : '';
    if (!branchName || PROTECTED_BRANCH_RE.test(branchName)) {
      throw new Error(`安全拦截：禁止在受保护分支上创建修复分支 (${branchName || '空'})`);
    }
  }

  if (sub === 'checkout' || sub === 'switch') {
    for (const token of list.slice(1)) {
      if (!token.startsWith('-') && PROTECTED_BRANCH_RE.test(token)) {
        throw new Error(`安全拦截：禁止切换到受保护主分支 (${token})`);
      }
    }
  }
}

export function isQuotaOrRateLimitError(message) {
  const text = String(message || '').toLowerCase();
  return (
    text.includes('quota') ||
    text.includes('rate limit') ||
    text.includes('rate_limit') ||
    text.includes('resource_exhausted') ||
    text.includes('too many requests') ||
    /\b429\b/.test(text) ||
    text.includes('额度耗尽') ||
    text.includes('配额')
  );
}

export function parseAgyJsonOutput(stdout, stderr = '') {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    throw new Error(
      `agy 没有返回输出。stderr: ${redactSensitive(String(stderr || '').trim().slice(0, 400))}`,
    );
  }

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const candidate = JSON.parse(lines[i]);
        if (candidate && typeof candidate === 'object') {
          parsed = candidate;
          break;
        }
      } catch {
        // continue searching lines
      }
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`无法解析 agy JSON 输出：${redactSensitive(trimmed.slice(0, 400))}`);
  }

  return {
    conversationId: parsed.conversation_id || parsed.session_id || '',
    status: parsed.status || '',
    response: typeof parsed.response === 'string' ? parsed.response : '',
    structuredOutput: parsed.structured_output ?? null,
    durationSeconds: parsed.duration_seconds ?? null,
    numTurns: parsed.num_turns ?? null,
    usage: parsed.usage ?? null,
    raw: parsed,
  };
}

function tryExtractJsonFromText(text) {
  const str = String(text || '').trim();
  if (!str) return null;

  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }

  const lastBrace = str.lastIndexOf('}');
  if (lastBrace < 0) return null;
  for (let i = str.indexOf('{'); i >= 0 && i < lastBrace; i = str.indexOf('{', i + 1)) {
    const slice = str.slice(i, lastBrace + 1);
    try {
      const obj = JSON.parse(slice);
      if (obj && typeof obj === 'object' && ('summary' in obj || 'rootCause' in obj || 'fixPlan' in obj)) {
        return obj;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

export function validatePlanSafety(plan) {
  const files = Array.isArray(plan?.files) ? plan.files : [];
  for (const file of files) {
    const str = String(file || '');
    if (str.includes('\0')) {
      throw new Error(`安全拦截：规划文件列表包含非法空字节 (${str})`);
    }
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(str)) {
      throw new Error(`安全拦截：规划文件列表包含越界路径段 ".." (${str})`);
    }
    if (isSensitiveEnvPath(str)) {
      throw new Error(`安全拦截：禁止将敏感密钥文件列入修改或回显目标 (${str})`);
    }
  }
}

export function extractStructuredPlan(parsedOutput, fallbackSummary = '') {
  const candidate =
    (parsedOutput?.structuredOutput && typeof parsedOutput.structuredOutput === 'object'
      ? parsedOutput.structuredOutput
      : null) || tryExtractJsonFromText(parsedOutput?.response);

  if (!candidate || typeof candidate !== 'object') {
    throw new Error('agy 未返回符合格式的 JSON 方案');
  }

  const riskRaw = String(candidate.risk || 'medium').trim().toLowerCase();
  const risk = ['low', 'medium', 'high'].includes(riskRaw) ? riskRaw : 'medium';
  const files = Array.isArray(candidate.files)
    ? candidate.files.map((item) => String(item).trim()).filter(Boolean)
    : [];
  const fixPlanText = Array.isArray(candidate.fixPlan)
    ? candidate.fixPlan.map((s) => String(s).trim()).filter(Boolean).join('\n')
    : String(candidate.fixPlan || '暂未提供具体修复步骤').trim();

  const plan = {
    summary: String(candidate.summary || fallbackSummary || '待补充问题摘要').trim(),
    rootCause: String(candidate.rootCause || '暂未明确根因').trim(),
    fixPlan: fixPlanText || '暂未提供具体修复步骤',
    files,
    risk,
  };

  validatePlanSafety(plan);
  return plan;
}

function ensureNonZeroTimeoutStr(raw, fallback) {
  const cleaned = String(raw || '').trim().toLowerCase();
  const match = /^(\d+)(ms|s|m|h)?$/.exec(cleaned);
  if (!match) return fallback;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return fallback;
  return `${val}${match[2] || 's'}`;
}

export function buildPlanArgs(prompt, config = {}) {
  const args = ['--print', prompt, '--mode', 'plan', '--output-format', 'json'];
  if (config.planSchemaPath) {
    args.push('--json-schema', config.planSchemaPath);
  }
  if (config.agyDisableSlashCommands) {
    args.push('--disable-slash-commands');
  }
  if (config.agyModel) {
    args.push('--model', config.agyModel);
  }
  if (config.agyEffort) {
    args.push('--effort', config.agyEffort);
  }
  args.push('--print-timeout', ensureNonZeroTimeoutStr(config.agyPlanTimeout, '180s'));
  return args;
}

export function buildFixArgs(prompt, config = {}, conversationId = '') {
  const args = [];
  if (conversationId) {
    args.push('--resume', conversationId);
  }
  args.push('--print', prompt, '--mode', 'accept-edits', '--output-format', 'json');
  if (config.agyModel) {
    args.push('--model', config.agyModel);
  }
  if (config.agyEffort) {
    args.push('--effort', config.agyEffort);
  }
  args.push('--print-timeout', ensureNonZeroTimeoutStr(config.agyFixTimeout, '600s'));
  return args;
}

export function buildChatArgs(prompt, config = {}, conversationId = '', options = {}) {
  const allowEdits =
    typeof options.allowEdits === 'boolean'
      ? options.allowEdits
      : Boolean(config.chatAllowEdits);
  const args = [];
  if (conversationId) {
    args.push('--resume', conversationId);
  }
  args.push('--print', prompt, '--mode', allowEdits ? 'accept-edits' : 'plan', '--output-format', 'json');
  if (!allowEdits && config.agyDisableSlashCommands) {
    args.push('--disable-slash-commands');
  }
  if (config.agyModel) {
    args.push('--model', config.agyModel);
  }
  if (config.agyEffort) {
    args.push('--effort', config.agyEffort);
  }
  args.push('--print-timeout', ensureNonZeroTimeoutStr(config.agyChatTimeout, '180s'));
  return args;
}

export function defaultExecCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || process.cwd(),
      env: options.env || buildSanitizedChildEnv(process.env),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.pid && typeof options.onSpawn === 'function') {
      options.onSpawn(child.pid);
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let timer = null;

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void killProcessTree(child.pid);
      }, options.timeoutMs);
    }

    child.stdout.on('data', (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on('data', (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    const cleanupPid = () => {
      if (child.pid && typeof options.onClose === 'function') {
        options.onClose(child.pid);
      }
    };

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      cleanupPid();
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      cleanupPid();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        reject(new Error(`执行超时（${Math.round(options.timeoutMs / 1000)} 秒），已自动停止任务：${command}`));
        return;
      }
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

function parseTimeoutMs(durationStr, fallbackMs) {
  const raw = String(durationStr || '').trim().toLowerCase();
  const match = /^(\d+)(ms|s|m|h)?$/.exec(raw);
  if (!match) return fallbackMs;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return fallbackMs;
  const unit = match[2] || 's';
  if (unit === 'ms') return val;
  if (unit === 's') return val * 1000;
  if (unit === 'm') return val * 60 * 1000;
  if (unit === 'h') return val * 3600 * 1000;
  return fallbackMs;
}

export const TERMINAL_BUG_STATUSES = new Set(['fixed', 'rejected', 'failed']);

function parseIsoOrMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isPathInsideDir(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Remove clean, stale git worktree directories under `<dataDir>/worktrees/`
 * for terminal bugs older than `retentionDays` while keeping Git branches intact.
 */
export async function cleanupStaleWorktrees({
  dataDir,
  store = null,
  retentionDays = 7,
  nowMs = Date.now(),
  runGit = null,
  logger = null,
} = {}) {
  const result = {
    removedWorktrees: [],
    skippedDirtyWorktrees: [],
    skippedActiveWorktrees: [],
    errors: [],
  };

  if (!dataDir) return result;
  const worktreesRoot = path.resolve(dataDir, 'worktrees');
  if (!fs.existsSync(worktreesRoot)) return result;

  const execGit =
    typeof runGit === 'function'
      ? runGit
      : async (args, cwd) => {
          assertSafeGitArgs(args);
          return defaultExecCommand('git', args, {
            cwd,
            timeoutMs: 30_000,
            env: buildSanitizedChildEnv(process.env),
          });
        };

  const cutoffMs = nowMs - Math.max(1, Number(retentionDays) || 7) * 24 * 60 * 60 * 1000;
  const bugs = typeof store?.listBugs === 'function' ? store.listBugs() : [];

  const activeWorktreeKeys = new Set();
  const bugByWorktreeKey = new Map();
  for (const bug of bugs) {
    const wt = bug?.fixResult?.worktreePath || '';
    if (!wt) continue;
    const key = normalizeRepoLockKey(wt);
    bugByWorktreeKey.set(key, bug);
    if (!TERMINAL_BUG_STATUSES.has(bug.status)) {
      activeWorktreeKeys.add(key);
    }
  }

  let entries = [];
  try {
    entries = fs.readdirSync(worktreesRoot, { withFileTypes: true });
  } catch (err) {
    result.errors.push(redactSensitive(err?.message || String(err)));
    return result;
  }

  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    if (!/^(?:fix-)?bug-/i.test(dirent.name) && !bugByWorktreeKey.has(normalizeRepoLockKey(path.join(worktreesRoot, dirent.name)))) {
      continue;
    }

    const wtPath = path.resolve(worktreesRoot, dirent.name);
    if (!isPathInsideDir(worktreesRoot, wtPath)) continue;

    const wtKey = normalizeRepoLockKey(wtPath);
    if (activeWorktreeKeys.has(wtKey)) {
      result.skippedActiveWorktrees.push(wtPath);
      continue;
    }

    const linkedBug = bugByWorktreeKey.get(wtKey) || null;
    let ageRefMs = 0;
    if (linkedBug) {
      if (!TERMINAL_BUG_STATUSES.has(linkedBug.status)) {
        result.skippedActiveWorktrees.push(wtPath);
        continue;
      }
      ageRefMs =
        parseIsoOrMs(linkedBug.fixResult?.finishedAt) ||
        parseIsoOrMs(linkedBug.updatedAt) ||
        parseIsoOrMs(linkedBug.createdAt);
    }
    if (!ageRefMs) {
      try {
        ageRefMs = fs.statSync(wtPath).mtimeMs;
      } catch {
        continue;
      }
    }

    if (ageRefMs >= cutoffMs) {
      continue;
    }

    // Verify the worktree is completely clean before removal.
    let statusRes;
    try {
      statusRes = await execGit(['status', '--porcelain'], wtPath);
    } catch (err) {
      result.errors.push(`${dirent.name}: ${redactSensitive(err?.message || String(err))}`);
      continue;
    }
    if (statusRes.code !== 0) {
      continue;
    }
    if (String(statusRes.stdout || '').trim() !== '') {
      result.skippedDirtyWorktrees.push(wtPath);
      continue;
    }

    // Resolve parent git repo path without deleting the branch.
    let repoCwd = linkedBug?.repoPath && fs.existsSync(linkedBug.repoPath) ? linkedBug.repoPath : '';
    if (!repoCwd) {
      try {
        const commonRes = await execGit(['rev-parse', '--git-common-dir'], wtPath);
        if (commonRes.code === 0 && commonRes.stdout.trim()) {
          const commonDir = path.resolve(wtPath, commonRes.stdout.trim());
          repoCwd = path.dirname(commonDir);
        }
      } catch {
        // ignore
      }
    }
    if (!repoCwd || !fs.existsSync(repoCwd)) {
      continue;
    }

    try {
      const rmRes = await execGit(['worktree', 'remove', wtPath], repoCwd);
      if (rmRes.code === 0) {
        result.removedWorktrees.push(wtPath);
        logger?.info?.('已自动回收过期干净 worktree（保留 Git 分支）', { worktreePath: wtPath });
      } else {
        result.errors.push(
          `${dirent.name}: ${redactSensitive((rmRes.stderr || rmRes.stdout || '').trim())}`,
        );
      }
    } catch (err) {
      result.errors.push(`${dirent.name}: ${redactSensitive(err?.message || String(err))}`);
    }
  }

  return result;
}

export class AgyRunner {
  constructor(config, options = {}) {
    this.config = config;
    this.logger = options.logger || { info() {}, warn() {}, error() {}, debug() {} };
    this._hasCustomExecCommand = typeof options.execCommand === 'function';
    this._hasCustomHarnessRunner = typeof options.runHarnessTask === 'function';
    this.execCommand = options.execCommand || defaultExecCommand;
    this.runHarnessTaskImpl = options.runHarnessTask || runHarnessTask;
    this.defaultHarnessId = this._normalizeHarnessId(options.defaultHarnessId || config?.defaultHarness || 'agy') || 'agy';
    this.harnesses = Array.isArray(options.harnesses) ? options.harnesses.slice() : [];
    this.maxQueueLength =
      Number.isFinite(config?.maxQueueLength) && config.maxQueueLength > 0
        ? Math.floor(config.maxQueueLength)
        : 20;
    this.fastLaneConcurrency = Math.max(
      1,
      Number.isFinite(Number(options.fastLaneConcurrency ?? config?.fastLaneConcurrency))
        ? Math.floor(Number(options.fastLaneConcurrency ?? config?.fastLaneConcurrency))
        : 2,
    );
    this.heavyLaneConcurrency = Math.max(
      1,
      Number.isFinite(Number(options.heavyLaneConcurrency ?? config?.heavyLaneConcurrency))
        ? Math.floor(Number(options.heavyLaneConcurrency ?? config?.heavyLaneConcurrency))
        : 1,
    );
    this.queue = [];
    this.fastQueue = [];
    this._heavyActive = new Map();
    this._fastActive = new Map();
    this._lockedRepoPaths = new Set();
    this._taskSeq = 0;
    this.running = false;
    this.activeTaskLabel = '';
    this._activePids = new Set();
    this._activeChatPids = new Map();
    this.watchdog = options.watchdog || null;
    this.permissionGate = options.permissionGate || null;
    this.customStore = options.customStore || null;
  }

  _trackPid(pid, chatId = '') {
    if (!pid || pid <= 0) return;
    this._activePids.add(pid);
    if (chatId) {
      let set = this._activeChatPids.get(chatId);
      if (!set) {
        set = new Set();
        this._activeChatPids.set(chatId, set);
      }
      set.add(pid);
      this.watchdog?.attachPid?.(chatId, pid);
    }
  }

  _untrackPid(pid, chatId = '') {
    if (!pid || pid <= 0) return;
    this._activePids.delete(pid);
    if (chatId) {
      const set = this._activeChatPids.get(chatId);
      if (set) {
        set.delete(pid);
        if (set.size === 0) {
          this._activeChatPids.delete(chatId);
        }
      }
      this.watchdog?.detachPid?.(chatId, pid);
    }
  }

  _normalizeHarnessId(harnessId) {
    const raw = String(harnessId || '').trim().toLowerCase();
    if (!raw) return '';
    if (raw === 'doubao-ark') return 'ark-coding-plan';
    return raw;
  }

  setHarnesses(harnesses = [], defaultHarnessId = '') {
    this.harnesses = Array.isArray(harnesses) ? harnesses.slice() : [];
    if (defaultHarnessId) {
      this.defaultHarnessId = this._normalizeHarnessId(defaultHarnessId) || this.defaultHarnessId;
    }
  }

  setDefaultHarness(harnessId) {
    const normalized = this._normalizeHarnessId(harnessId);
    if (normalized) {
      this.defaultHarnessId = normalized;
    }
    return this.defaultHarnessId;
  }

  getHarnessInfo(harnessId) {
    const id = this._normalizeHarnessId(harnessId);
    if (!id) return null;
    return this.harnesses.find((item) => this._normalizeHarnessId(item?.id) === id) || null;
  }

  _shouldUseLegacyAgyExec(harnessId) {
    return harnessId === 'agy' && this._hasCustomExecCommand && !this._hasCustomHarnessRunner;
  }

  async _runViaHarness({
    harnessId,
    mode = 'chat',
    prompt = '',
    cwd = process.cwd(),
    nativeSessionId = '',
    model = '',
    effort = '',
    activeModel = '',
    activeEffort = '',
    previousModel = '',
    previousEffort = '',
    portableContext = '',
    timeoutStr = '180s',
    schemaPath = '',
    chatId = '',
    isGroup = false,
    allowEdits = undefined,
    onOutput = null,
    signal = null,
    attachments = [],
    strictReadonly = false,
  }) {
    const resolvedId = this._normalizeHarnessId(harnessId || this.defaultHarnessId) || 'agy';
    const info = this.getHarnessInfo(resolvedId);
    const descriptor = getHarnessDescriptor(resolvedId);
    const timeoutMs = parseTimeoutMs(timeoutStr, 180_000);

    let binaryPath = info?.binaryPath || '';
    if (!binaryPath && resolvedId === 'agy' && this.config?.agyBin) {
      binaryPath = resolveAgyExecutable(this.config.agyBin);
    }

    const explicitModel = String(model || activeModel || '').trim();
    const explicitEffort = String(effort || activeEffort || '').trim();
    const effectiveModel = explicitModel || (resolvedId === 'agy' ? this.config?.agyModel || '' : '');
    const effectiveEffort = explicitEffort || (resolvedId === 'agy' ? this.config?.agyEffort || '' : '');
    const carrier = resolvedId === 'ark-coding-plan' ? info?.arkCodingPlan?.carrier || '' : '';
    const extraEnv = typeof this.permissionGate?.getHookEnv === 'function' ? this.permissionGate.getHookEnv() : null;

    const result = await this.runHarnessTaskImpl({
      harnessId: resolvedId,
      mode,
      prompt,
      cwd,
      nativeSessionId: nativeSessionId || '',
      model: effectiveModel,
      effort: effectiveEffort,
      previousModel,
      previousEffort,
      portableContext,
      discoveredModels:
        Array.isArray(info?.availableModels) && info.availableModels.length > 0
          ? info.availableModels
          : Array.isArray(info?.models) && info.models.length > 0
            ? info.models
            : null,
      timeoutMs,
      schemaPath: descriptor?.capabilities?.jsonSchema ? schemaPath : '',
      binaryPath,
      carrier,
      dataDir: this.config?.dataDir || '',
      customStore: this.customStore,
      env: process.env,
      extraEnv,
      isGroup: Boolean(isGroup),
      allowEdits,
      signal,
      attachments: Array.isArray(attachments) ? attachments : [],
      strictReadonly: Boolean(strictReadonly),
      onSpawn: (pid) => this._trackPid(pid, chatId),
      onClose: (pid) => this._untrackPid(pid, chatId),
      onOutput: (chunk, stream) => {
        if (chatId) {
          this.watchdog?.touchOutput?.(chatId);
        }
        if (typeof onOutput === 'function') {
          onOutput(chunk, stream);
        }
      },
    });

    return {
      ok: Boolean(result?.ok),
      aborted: Boolean(result?.aborted),
      harnessId: resolvedId,
      text: typeof result?.text === 'string' ? result.text : '',
      structured: result?.structured ?? null,
      nativeSessionId: String(result?.nativeSessionId || '').trim(),
      quotaExhausted: Boolean(result?.quotaExhausted),
      authRequired: Boolean(result?.authRequired),
      error: redactSensitive(String(result?.error || '').trim()),
      usage: result?.usage ?? null,
      durationMs: result?.durationMs ?? 0,
    };
  }

  _syncRunningIndicators() {
    this.running = this._heavyActive.size > 0 || this._fastActive.size > 0;
    const firstHeavy = this._heavyActive.values().next().value;
    const firstFast = this._fastActive.values().next().value;
    this.activeTaskLabel = firstHeavy?.label || firstFast?.label || '';
  }

  getQueueStatus() {
    return {
      running: this.running,
      activeTask: this.activeTaskLabel || '空闲',
      queueLength: this.queue.length + this.fastQueue.length,
      heavyQueueLength: this.queue.length,
      fastQueueLength: this.fastQueue.length,
      heavyRunning: this._heavyActive.size,
      fastRunning: this._fastActive.size,
      fastLaneConcurrency: this.fastLaneConcurrency,
      maxQueueLength: this.maxQueueLength,
      activeWatchdogRuns: this.watchdog?.listActiveRuns?.().length || 0,
    };
  }

  getQueuePosition(runId) {
    const target = String(runId || '').trim();
    if (!target) return 0;
    const fastIdx = this.fastQueue.findIndex((item) => item.runId === target);
    if (fastIdx >= 0) return fastIdx + 1;
    const heavyIdx = this.queue.findIndex((item) => item.runId === target);
    if (heavyIdx >= 0) return heavyIdx + 1;
    return 0;
  }

  _evictQueuedTasks({ chatId = '', runId = '', senderOpenId = '' } = {}) {
    const cleanChatId = String(chatId || '').trim();
    const cleanRunId = String(runId || '').trim();
    const cleanSender = String(senderOpenId || '').trim();
    if (!cleanChatId && !cleanRunId) return 0;

    const matches = (item) => {
      if (cleanRunId) {
        return item.runId === cleanRunId;
      }
      if (cleanChatId && item.chatId !== cleanChatId) {
        return false;
      }
      if (cleanSender && item.senderOpenId && item.senderOpenId !== cleanSender) {
        return false;
      }
      return Boolean(cleanChatId);
    };

    let evicted = 0;
    for (const laneQueue of [this.fastQueue, this.queue]) {
      for (let i = laneQueue.length - 1; i >= 0; i -= 1) {
        const item = laneQueue[i];
        if (!matches(item)) continue;
        laneQueue.splice(i, 1);
        item.cancelled = true;
        evicted += 1;
        item.reject(createQueueAbortError('任务在排队期间已取消'));
      }
    }
    return evicted;
  }

  async cancelChat(chatId, runIdOrOptions = '') {
    const key = String(chatId || '').trim();
    const opts =
      typeof runIdOrOptions === 'string'
        ? { runId: runIdOrOptions }
        : runIdOrOptions && typeof runIdOrOptions === 'object'
          ? runIdOrOptions
          : {};
    const runId = String(opts.runId || '').trim();
    const senderOpenId = String(opts.senderOpenId || '').trim();

    const cancelledQueuedCount = this._evictQueuedTasks({
      chatId: key,
      runId,
      senderOpenId,
    });

    // If a specific runId was evicted while queued, short-circuit without killing unrelated active runs.
    if (runId && cancelledQueuedCount > 0) {
      const isRunningActive = this._fastActive.has(runId) || this._heavyActive.has(runId);
      if (!isRunningActive) {
        return { cancelledQueuedCount, stoppedActive: false };
      }
    }

    const tasks = [];
    if (this.watchdog) {
      if (runId && typeof this.watchdog.stopRunById === 'function') {
        tasks.push(this.watchdog.stopRunById(runId, { reason: '用户中止当前会话任务' }).catch(() => null));
      } else if (key && typeof this.watchdog.stopChatRun === 'function') {
        tasks.push(this.watchdog.stopChatRun(key, { reason: '用户中止当前会话任务' }).catch(() => null));
      }
    }
    if (key && this._activeChatPids.has(key)) {
      const pids = Array.from(this._activeChatPids.get(key));
      this._activeChatPids.delete(key);
      for (const pid of pids) {
        this._activePids.delete(pid);
        tasks.push(killProcessTree(pid));
      }
    }
    await Promise.all(tasks);
    return { cancelledQueuedCount, stoppedActive: tasks.length > 0 };
  }

  async killActiveProcesses() {
    for (const laneQueue of [this.fastQueue, this.queue]) {
      while (laneQueue.length > 0) {
        const item = laneQueue.shift();
        item.cancelled = true;
        item.reject(createQueueAbortError('服务关闭，排队任务已取消'));
      }
    }
    if (this.watchdog && typeof this.watchdog.stopAll === 'function') {
      await this.watchdog.stopAll('服务关闭，已停止运行中的后台任务').catch(() => {});
    }
    const pids = Array.from(this._activePids);
    this._activePids.clear();
    this._activeChatPids.clear();
    await Promise.all(pids.map((pid) => killProcessTree(pid)));
  }

  enqueue(label, taskFn, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const lane = opts.lane === 'fast' ? 'fast' : 'heavy';
    const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : null;
    const signal = opts.signal || null;

    if (isCancelled?.() || signal?.aborted) {
      return Promise.reject(createQueueAbortError('任务已取消，跳过入队'));
    }

    if (this.queue.length + this.fastQueue.length >= this.maxQueueLength) {
      const err = new Error(`当前排队已满（上限 ${this.maxQueueLength} 条），已归档待下一批次处理`);
      err.code = 'QUEUE_FULL';
      return Promise.reject(err);
    }

    this._taskSeq += 1;
    const runId = String(opts.runId || `q_${this._taskSeq}`).trim();
    const repoLockKey = lane === 'heavy' ? normalizeRepoLockKey(opts.repoPath) : '';

    return new Promise((resolve, reject) => {
      const entry = {
        runId,
        label: String(label || '任务'),
        lane,
        chatId: String(opts.chatId || '').trim(),
        senderOpenId: String(opts.senderOpenId || '').trim(),
        repoLockKey,
        isCancelled,
        signal,
        cancelled: false,
        taskFn,
        resolve,
        reject,
      };
      if (lane === 'fast') {
        this.fastQueue.push(entry);
        void this._drainFast();
      } else {
        this.queue.push(entry);
        void this._drainHeavy();
      }
    });
  }

  _isEntryCancelled(entry) {
    return Boolean(entry.cancelled || entry.isCancelled?.() || entry.signal?.aborted);
  }

  async _drainFast() {
    while (this._fastActive.size < this.fastLaneConcurrency && this.fastQueue.length > 0) {
      const next = this.fastQueue.shift();
      if (!next) break;
      if (this._isEntryCancelled(next)) {
        next.cancelled = true;
        next.reject(createQueueAbortError('任务出队前已取消'));
        continue;
      }

      this._fastActive.set(next.runId, next);
      this._syncRunningIndicators();

      void (async () => {
        try {
          if (this._isEntryCancelled(next)) {
            throw createQueueAbortError('任务执行前已取消');
          }
          const value = await next.taskFn();
          next.resolve(value);
        } catch (err) {
          next.reject(err);
        } finally {
          this._fastActive.delete(next.runId);
          this._syncRunningIndicators();
          if (this.fastQueue.length > 0) {
            void this._drainFast();
          }
        }
      })();
    }
  }

  async _drainHeavy() {
    while (this._heavyActive.size < this.heavyLaneConcurrency && this.queue.length > 0) {
      const nextIdx = this.queue.findIndex(
        (item) => !item.repoLockKey || !this._lockedRepoPaths.has(item.repoLockKey),
      );
      if (nextIdx < 0) break;

      const [next] = this.queue.splice(nextIdx, 1);
      if (!next) break;
      if (this._isEntryCancelled(next)) {
        next.cancelled = true;
        next.reject(createQueueAbortError('任务出队前已取消'));
        continue;
      }

      if (next.repoLockKey) {
        this._lockedRepoPaths.add(next.repoLockKey);
      }
      this._heavyActive.set(next.runId, next);
      this._syncRunningIndicators();

      void (async () => {
        try {
          if (this._isEntryCancelled(next)) {
            throw createQueueAbortError('任务执行前已取消');
          }
          const value = await next.taskFn();
          next.resolve(value);
        } catch (err) {
          next.reject(err);
        } finally {
          this._heavyActive.delete(next.runId);
          if (next.repoLockKey) {
            this._lockedRepoPaths.delete(next.repoLockKey);
          }
          this._syncRunningIndicators();
          if (this.queue.length > 0) {
            void this._drainHeavy();
          }
        }
      })();
    }
  }

  async _drain() {
    await Promise.all([this._drainFast(), this._drainHeavy()]);
  }

  async cleanupStaleWorktrees(options = {}) {
    return cleanupStaleWorktrees({
      dataDir: options.dataDir || this.config?.dataDir,
      store: options.store || null,
      retentionDays: options.retentionDays ?? 7,
      nowMs: options.nowMs ?? Date.now(),
      runGit: options.runGit || ((args, cwd) => this._runGit(args, cwd)),
      logger: options.logger || this.logger,
    });
  }

  async _runAgy(args, cwd, timeoutStr) {
    const agyBin = resolveAgyExecutable(this.config.agyBin || 'agy');
    // Add +15s hard kill buffer above agy's internal --print-timeout so agy can exit cleanly first.
    const timeoutMs = parseTimeoutMs(timeoutStr, 180_000) + 15_000;
    const agyEnv = buildOverseasCliProxyEnv({
      baseEnv: buildSanitizedChildEnv(process.env),
      useSystemProxy: this.config?.useSystemProxy !== false,
    }).env;
    const res = await this.execCommand(agyBin, args, {
      cwd,
      timeoutMs,
      env: agyEnv,
      onSpawn: (pid) => this._activePids.add(pid),
      onClose: (pid) => this._activePids.delete(pid),
    });
    if (res.code !== 0) {
      const detail = redactSensitive((res.stderr || res.stdout || '').trim().slice(0, 600));
      throw new Error(`agy 退出码 ${res.code}：${detail || '无详细信息'}`);
    }
    const parsed = parseAgyJsonOutput(res.stdout, res.stderr);
    if (parsed.status && parsed.status.toUpperCase() !== 'SUCCESS') {
      throw new Error(
        `agy 返回异常状态 ${parsed.status}：${redactSensitive(parsed.response.slice(0, 400))}`,
      );
    }
    return parsed;
  }

  async _runGit(args, cwd) {
    assertSafeGitArgs(args);
    const res = await this.execCommand('git', args, {
      cwd,
      timeoutMs: 30_000,
      env: buildSanitizedChildEnv(process.env),
      onSpawn: (pid) => this._activePids.add(pid),
      onClose: (pid) => this._activePids.delete(pid),
    });
    return res;
  }

  async isGitRepo(repoPath) {
    if (!repoPath || !fs.existsSync(repoPath)) return false;
    const res = await this._runGit(['rev-parse', '--is-inside-work-tree'], repoPath);
    return res.code === 0 && res.stdout.trim() === 'true';
  }

  async _captureGitStatus(repoPath) {
    const res = await this._runGit(['status', '--porcelain'], repoPath);
    return res.code === 0 ? res.stdout : null;
  }

  async _getCurrentBranch(repoPath) {
    try {
      const res = await this._runGit(['branch', '--show-current'], repoPath);
      return res.code === 0 ? res.stdout.trim() : '';
    } catch {
      return '';
    }
  }

  async createFixWorktree(bug) {
    const repoPath = bug.repoPath;
    if (!repoPath || !fs.existsSync(repoPath)) {
      throw new Error(
        `当前未指定有效的 Git 代码仓库（${repoPath || '未设置'}），请先用 /repo <仓库路径> 指定一个 Git 代码仓库再自动改代码。`,
      );
    }

    const isGit = await this.isGitRepo(repoPath);
    if (!isGit) {
      if (!this.config.allowNonGitFix) {
        throw new Error(
          `当前目录不是 Git 仓库（${repoPath}），请先用 /repo <仓库路径> 指定一个 Git 代码仓库再自动改代码。`,
        );
      }
      return { isGit: false, branch: '', worktreePath: repoPath };
    }

    const slug = String(bug.id || 'bug').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'bug';
    const ts = formatBranchTimestamp(new Date());
    const branch = `fix/${slug}-${ts}`;
    const worktreesRoot = path.resolve(this.config.dataDir, 'worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const worktreePath = path.resolve(worktreesRoot, `fix-${slug}-${ts}`);
    const rel = path.relative(worktreesRoot, worktreePath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`安全拦截：worktree 路径越界 (${worktreePath})`);
    }

    const addRes = await this._runGit(['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], repoPath);
    if (addRes.code !== 0) {
      throw new Error(
        `准备独立修改目录失败（分支 ${branch}）：${redactSensitive((addRes.stderr || addRes.stdout).trim())}`,
      );
    }

    return { isGit: true, branch, worktreePath };
  }

  async collectGitResult(worktreePath, isGit) {
    if (!isGit) {
      return { changedFiles: [], diffStat: '', rawDiff: '' };
    }
    const statusRes = await this._runGit(['status', '--short'], worktreePath);
    const diffRes = await this._runGit(['diff', '--stat'], worktreePath);
    const fullDiffRes = await this._runGit(['diff'], worktreePath).catch(() => ({ code: 1, stdout: '' }));
    const changedFiles = statusRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return {
      changedFiles,
      diffStat: diffRes.stdout.trim(),
      rawDiff: fullDiffRes.code === 0 ? fullDiffRes.stdout : '',
    };
  }

  buildAnalyzePrompt(bug) {
    const attachmentSection =
      Array.isArray(bug.imagePaths) && bug.imagePaths.length > 0
        ? `\n附带截图/文件附件本地路径（可读取查看）：\n${bug.imagePaths.map((p) => `- ${p}`).join('\n')}\n`
        : '';

    return [
      `你是本机代码库的分析助手。现在处于严格只读分析阶段（Bug 编号：${bug.id}）。`,
      '绝对禁止修改、创建或删除目标仓库中的任何文件，禁止执行 git 提交/推送/重置，禁止读取或回显 .env 密钥内容。',
      '请先阅读仓库相关代码核实真实根因，再严格按 JSON Schema 输出中文分析方案：',
      '- summary：一句话概括问题',
      '- rootCause：结合具体文件路径和代码位置说明根因',
      '- fixPlan：具体可执行的修改步骤与验证方式',
      '- files：预计需要修改的相对文件路径数组（严禁包含 .env 或 .. 越界路径）',
      '- risk：风险等级（low / medium / high）',
      '',
      `用户反馈内容：\n${bug.rawText}`,
      attachmentSection,
    ]
      .filter(Boolean)
      .join('\n');
  }

  buildFixResumePrompt(bug, worktreePath, branch) {
    return [
      `负责人已批准修复 ${bug.id}。`,
      `你现在位于独立隔离的 git worktree：${worktreePath}（新分支：${branch || '非 Git 目录'}）。`,
      '请严格按照先前分析方案实施修改，并遵守安全红线：',
      '1. 只修改当前工作目录中的代码，绝不触碰主分支（main/master/release/*）。',
      '2. 绝对禁止执行 git push --force、git push -f、自动合并主分支、git reset --hard、git clean -fdx。',
      '3. 禁止读取、修改或回显任何 .env 密钥文件。',
      '4. 改完后做必要的语法检查或轻量验证，最后用简洁中文汇报改了什么、验证结果和注意事项。',
    ].join('\n');
  }

  buildFixStandalonePrompt(bug, worktreePath, branch) {
    const plan = bug.plan || {};
    const attachmentSection =
      Array.isArray(bug.imagePaths) && bug.imagePaths.length > 0
        ? `\n附带截图/文件附件本地路径：\n${bug.imagePaths.map((p) => `- ${p}`).join('\n')}\n`
        : '';

    return [
      `负责人已批准修复 ${bug.id}。`,
      `当前工作目录为独立隔离的 git worktree：${worktreePath}（新分支：${branch || '非 Git 目录'}）。`,
      '安全红线：绝对禁止 git push --force、禁止合并主分支、禁止 git reset --hard、禁止触碰 .env 密钥文件。',
      '',
      `原始问题：\n${bug.rawText}`,
      attachmentSection,
      `已确认摘要：${plan.summary || ''}`,
      `根因判断：${plan.rootCause || ''}`,
      `批准的修改方案：${plan.fixPlan || ''}`,
      `预计涉及文件：${Array.isArray(plan.files) ? plan.files.join(', ') : ''}`,
      '',
      '请按上述方案完成修复并做轻量验证，最后用简洁中文总结改动与验证结果。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  _resolveSafeWorkDir(preferredPath = '') {
    if (preferredPath && fs.existsSync(preferredPath) && fs.statSync(preferredPath).isDirectory()) {
      return preferredPath;
    }
    if (
      this.config?.defaultWorkDir &&
      fs.existsSync(this.config.defaultWorkDir) &&
      fs.statSync(this.config.defaultWorkDir).isDirectory()
    ) {
      return this.config.defaultWorkDir;
    }
    return resolveDefaultWorkDir();
  }

  async analyzeBug(bug, options = {}) {
    const harnessId = this._normalizeHarnessId(options.harnessId || bug?.harnessId || this.defaultHarnessId) || 'agy';
    return this.enqueue(
      `只读分析 ${bug.id} (${harnessId})`,
      async () => {
        if (bug.repoPath && !fs.existsSync(bug.repoPath)) {
          throw new Error(`目标仓库路径不存在：${bug.repoPath}`);
        }
        const cwd = bug.repoPath || this._resolveSafeWorkDir();
        const isGit = await this.isGitRepo(cwd);
        const beforeStatus = isGit ? await this._captureGitStatus(cwd) : null;

        const prompt = this.buildAnalyzePrompt(bug);
        this.logger.info('开始只读分析 Bug', { bugId: bug.id, repoPath: cwd, harnessId });

      let parsed;
      if (this._shouldUseLegacyAgyExec(harnessId)) {
        const args = buildPlanArgs(prompt, this.config);
        parsed = await this._runAgy(args, cwd, this.config.agyPlanTimeout);
      } else {
        const res = await this._runViaHarness({
          harnessId,
          mode: 'plan',
          prompt,
          cwd,
          model: options.model || options.activeModel || '',
          effort: options.effort || options.activeEffort || '',
          chatId: bug.sourceChatId || options.chatId || '',
          timeoutStr: this.config.agyPlanTimeout,
          schemaPath: this.config.planSchemaPath,
        });
        if (!res.ok) {
          const err = new Error(res.error || `${harnessId} 只读分析失败`);
          err.quotaExhausted = res.quotaExhausted;
          err.authRequired = res.authRequired;
          err.harnessId = harnessId;
          throw err;
        }
        parsed = {
          conversationId: res.nativeSessionId,
          status: 'SUCCESS',
          response: res.text,
          structuredOutput: res.structured,
          usage: res.usage,
        };
      }

      if (isGit && beforeStatus !== null) {
        const afterStatus = await this._captureGitStatus(cwd);
        if (afterStatus !== null && afterStatus !== beforeStatus) {
          this.logger.error('安全违规：阶段一只读规划后目标仓库 git status 发生变化', {
            bugId: bug.id,
            repoPath: cwd,
            harnessId,
          });
          throw new Error('安全违规：阶段一只读分析后目标仓库文件发生变化，已拦截该方案');
        }
      }

      const plan = extractStructuredPlan(parsed, bug.rawText);
      this.logger.info('只读分析完成', {
        bugId: bug.id,
        harnessId,
        conversationId: parsed.conversationId,
        risk: plan.risk,
      });
      return {
        plan,
        conversationId: parsed.conversationId,
        rawResponse: parsed.response,
        usage: parsed.usage,
        harnessId,
      };
    },
    {
      lane: 'heavy',
      runId: options.runId || '',
      chatId: bug.sourceChatId || options.chatId || '',
      repoPath: bug.repoPath || '',
      isCancelled: options.isCancelled || null,
    });
  }

  async fixBug(bug, options = {}) {
    const harnessId = this._normalizeHarnessId(options.harnessId || bug?.harnessId || this.defaultHarnessId) || 'agy';
    return this.enqueue(
      `分支修复 ${bug.id} (${harnessId})`,
      async () => {
        this.logger.info('开始执行代码修复', { bugId: bug.id, repoPath: bug.repoPath, harnessId });
        if (bug.plan) {
          validatePlanSafety(bug.plan);
        }
        const mainBranchBefore = await this._getCurrentBranch(bug.repoPath);
        const { isGit, branch, worktreePath } = await this.createFixWorktree(bug);

      const canAttemptResume =
        Boolean(bug.agyConversationId) &&
        (!bug.harnessId || this._normalizeHarnessId(bug.harnessId) === harnessId);

      let parsed;
      if (this._shouldUseLegacyAgyExec(harnessId)) {
        if (canAttemptResume) {
          try {
            const resumePrompt = this.buildFixResumePrompt(bug, worktreePath, branch);
            const resumeArgs = buildFixArgs(resumePrompt, this.config, bug.agyConversationId);
            parsed = await this._runAgy(resumeArgs, worktreePath, this.config.agyFixTimeout);
          } catch (resumeErr) {
            this.logger.warn('跨 worktree 恢复会话失败，降级为带完整方案的新会话执行修复', {
              bugId: bug.id,
              harnessId,
              error: redactSensitive(resumeErr?.message || String(resumeErr)),
            });
          }
        }

        if (!parsed) {
          const standalonePrompt = this.buildFixStandalonePrompt(bug, worktreePath, branch);
          const freshArgs = buildFixArgs(standalonePrompt, this.config, '');
          parsed = await this._runAgy(freshArgs, worktreePath, this.config.agyFixTimeout);
        }
      } else {
        if (canAttemptResume) {
          const resumePrompt = this.buildFixResumePrompt(bug, worktreePath, branch);
          const resumeRes = await this._runViaHarness({
            harnessId,
            mode: 'edit',
            prompt: resumePrompt,
            cwd: worktreePath,
            nativeSessionId: bug.agyConversationId,
            model: options.model || options.activeModel || '',
            effort: options.effort || options.activeEffort || '',
            chatId: bug.sourceChatId || options.chatId || '',
            timeoutStr: this.config.agyFixTimeout,
          });
          if (resumeRes.ok) {
            parsed = {
              conversationId: resumeRes.nativeSessionId,
              response: resumeRes.text,
              usage: resumeRes.usage,
            };
          } else if (resumeRes.quotaExhausted || resumeRes.authRequired) {
            const err = new Error(resumeRes.error || `${harnessId} 修复调用受限`);
            err.quotaExhausted = resumeRes.quotaExhausted;
            err.authRequired = resumeRes.authRequired;
            err.harnessId = harnessId;
            throw err;
          } else {
            this.logger.warn('跨 worktree 恢复会话失败，降级为带完整方案的新会话执行修复', {
              bugId: bug.id,
              harnessId,
              error: resumeRes.error,
            });
          }
        }

        if (!parsed) {
          const standalonePrompt = this.buildFixStandalonePrompt(bug, worktreePath, branch);
          const freshRes = await this._runViaHarness({
            harnessId,
            mode: 'edit',
            prompt: standalonePrompt,
            cwd: worktreePath,
            nativeSessionId: '',
            model: options.model || options.activeModel || '',
            effort: options.effort || options.activeEffort || '',
            chatId: bug.sourceChatId || options.chatId || '',
            timeoutStr: this.config.agyFixTimeout,
          });
          if (!freshRes.ok) {
            const err = new Error(freshRes.error || `${harnessId} 代码修复执行失败`);
            err.quotaExhausted = freshRes.quotaExhausted;
            err.authRequired = freshRes.authRequired;
            err.harnessId = harnessId;
            throw err;
          }
          parsed = {
            conversationId: freshRes.nativeSessionId,
            response: freshRes.text,
            usage: freshRes.usage,
          };
        }
      }

      if (isGit && mainBranchBefore) {
        const mainBranchAfter = await this._getCurrentBranch(bug.repoPath);
        if (mainBranchAfter && mainBranchAfter !== mainBranchBefore) {
          throw new Error(
            `安全告警：主仓库分支在修复期间从 ${mainBranchBefore} 变更为 ${mainBranchAfter}`,
          );
        }
      }

      const gitResult = await this.collectGitResult(worktreePath, isGit);
      this.logger.info('代码修复完成', {
        bugId: bug.id,
        harnessId,
        branch,
        changedCount: gitResult.changedFiles.length,
      });

      return {
        branch,
        worktreePath,
        changedFiles: gitResult.changedFiles,
        diffStat: gitResult.diffStat,
        rawDiff: gitResult.rawDiff || '',
        responseSummary: redactSensitive(parsed.response.trim()),
        conversationId: parsed.conversationId || bug.agyConversationId || '',
        harnessId,
        usage: parsed.usage,
        finishedAt: new Date().toISOString(),
      };
    },
    {
      lane: 'heavy',
      runId: options.runId || '',
      chatId: bug.sourceChatId || options.chatId || '',
      repoPath: bug.repoPath || '',
      isCancelled: options.isCancelled || null,
    });
  }

  async chat({
    prompt,
    repoPath = '',
    conversationId = '',
    imagePaths = [],
    allowEdits,
    harnessId = '',
    model = '',
    effort = '',
    activeModel = '',
    activeEffort = '',
    chatId = '',
    sessionKey = '',
    requesterOpenId = '',
    senderOpenId = '',
    runId = '',
    isCancelled = null,
    suppressStopCard = false,
    hasProgressCard = false,
    isGroup = false,
    stopButtonDelayMs,
    onDelta = null,
    signal = null,
    skipFeishuPromptHint = false,
    strictReadonly = false,
  } = {}) {
    const effectiveHarness = this._normalizeHarnessId(harnessId || this.defaultHarnessId) || 'agy';
    // 进程跟踪、看门狗锁按「记忆键」区分：同一个群里不同人的任务互不误杀；不传时等同 chatId。
    const lockKey = String(sessionKey || chatId || '').trim();
    const effectiveModel = String(model || activeModel || '').trim();
    const effectiveEffort = String(effort || activeEffort || '').trim();
    const effectiveAllowEdits =
      typeof allowEdits === 'boolean' ? allowEdits : Boolean(this.config.chatAllowEdits);
    const lane = effectiveAllowEdits ? 'heavy' : 'fast';
    const resolvedWorkDir = this._resolveSafeWorkDir(repoPath);

    const executeChatTask = async (lockSignal = null) => {
      if (isCancelled?.() || lockSignal?.aborted || signal?.aborted) {
        throw createQueueAbortError('对话任务执行前已取消');
      }
      const cwd = this._resolveSafeWorkDir(repoPath);
      const attachmentPart =
        Array.isArray(imagePaths) && imagePaths.length > 0
          ? `\n附带图片/文件附件本地路径：\n${imagePaths.map((p) => `- ${p}`).join('\n')}`
          : '';
      // Wrap prompt so user messages never start with '/' and respect configured safety mode.
      const sourceLabel = skipFeishuPromptHint ? '以下是用户发来的消息' : '以下是用户在飞书直接发来的消息';
      const baseInstruction = effectiveAllowEdits
        ? sourceLabel + '（已开启允许编辑模式，如需修改文件请说明改动内容，严禁读取或回显 .env 密钥），请用自然清晰的中文直接回复：'
        : sourceLabel + '（当前为只读对话模式，不要修改文件，也不要回显 .env 密钥），请用自然清晰的中文直接回复：';
      const instruction = skipFeishuPromptHint
        ? baseInstruction
        : `${FEISHU_ASSISTANT_CONTEXT_HINT}\n${baseInstruction}`;
      const wrappedPrompt = [
        instruction,
        '',
        String(prompt || '').trim(),
        attachmentPart,
      ]
        .filter(Boolean)
        .join('\n');

      if (this._shouldUseLegacyAgyExec(effectiveHarness)) {
        const legacyConfig =
          effectiveModel || effectiveEffort
            ? {
                ...this.config,
                ...(effectiveModel ? { agyModel: effectiveModel } : {}),
                ...(effectiveEffort ? { agyEffort: effectiveEffort } : {}),
              }
            : this.config;
        const args = buildChatArgs(wrappedPrompt, legacyConfig, conversationId, {
          allowEdits: effectiveAllowEdits,
        });
        const parsed = await this._runAgy(args, cwd, this.config.agyChatTimeout);
        return {
          ok: true,
          quotaExhausted: false,
          authRequired: false,
          harnessId: effectiveHarness,
          reply: redactSensitive(parsed.response.trim()) || '（Antigravity 未返回文本内容）',
          conversationId: parsed.conversationId || conversationId,
          usage: parsed.usage,
        };
      }

      const res = await this._runViaHarness({
        harnessId: effectiveHarness,
        mode: effectiveAllowEdits ? 'edit' : 'chat',
        prompt: wrappedPrompt,
        cwd,
        nativeSessionId: conversationId,
        model: effectiveModel,
        effort: effectiveEffort,
        chatId: lockKey,
        isGroup: Boolean(isGroup),
        allowEdits: effectiveAllowEdits,
        signal: lockSignal || signal,
        attachments: Array.isArray(imagePaths) ? imagePaths : [],
        strictReadonly: Boolean(strictReadonly) && !effectiveAllowEdits,
        onOutput: typeof onDelta === 'function' ? (chunk, stream) => {
          if (stream === 'stdout' && chunk) {
            onDelta(chunk);
          }
        } : null,
        timeoutStr: this.config.agyChatTimeout,
      });

      if (res.quotaExhausted) {
        return {
          ok: false,
          quotaExhausted: true,
          authRequired: false,
          harnessId: effectiveHarness,
          error: res.error || `${effectiveHarness} 额度已耗尽或触发限流`,
          reply: '',
          conversationId: '',
          usage: res.usage,
        };
      }

      if (res.authRequired) {
        return {
          ok: false,
          quotaExhausted: false,
          authRequired: true,
          harnessId: effectiveHarness,
          error: res.error || `${effectiveHarness} 未登录或认证已失效`,
          reply: '',
          conversationId: '',
          usage: res.usage,
        };
      }

      if (!res.ok) {
        const err = new Error(res.error || `${effectiveHarness} 调用失败`);
        err.harnessId = effectiveHarness;
        err.quotaExhausted = false;
        err.aborted = Boolean(res.aborted);
        err.resumeFailed = Boolean(conversationId);
        throw err;
      }

      return {
        ok: true,
        quotaExhausted: false,
        authRequired: false,
        harnessId: effectiveHarness,
        reply: redactSensitive(res.text.trim()) || '（这次 AI 没有返回文字内容，请再发一次试试）',
        conversationId: res.nativeSessionId || conversationId,
        usage: res.usage,
      };
    };

    return this.enqueue(
      `飞书直接对话 (${effectiveHarness})`,
      async () => {
        if (isCancelled?.() || signal?.aborted) {
          throw createQueueAbortError('对话任务出队前已取消');
        }
        if (this.watchdog && lockKey && !this.watchdog.isChatBusy(lockKey)) {
          return this.watchdog.withSessionLock(
            lockKey,
            {
              runId: runId || undefined,
              notifyChatId: chatId || lockKey,
              label: `飞书对话 (${effectiveHarness})`,
              requesterOpenId: requesterOpenId || senderOpenId,
              suppressStopCard: Boolean(suppressStopCard || hasProgressCard || stopButtonDelayMs === 0),
            },
            async (lockCtx) => executeChatTask(lockCtx.signal),
          );
        }
        return executeChatTask(signal);
      },
      {
        lane,
        runId,
        chatId: lockKey,
        senderOpenId: senderOpenId || requesterOpenId,
        repoPath: effectiveAllowEdits ? resolvedWorkDir : '',
        isCancelled,
        signal,
      },
    );
  }
}
