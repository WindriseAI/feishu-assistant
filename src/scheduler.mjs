import fs from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';
import { TERMINAL_BUG_STATUSES, cleanupStaleWorktrees } from './agy-runner.mjs';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateDayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function normalizeComparePath(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sanitizeAttachmentFolderKey(raw) {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
}

function getLatestEntryMtimeMs(targetPath) {
  let latest = 0;
  try {
    const stat = fs.statSync(targetPath);
    latest = stat.mtimeMs;
    if (stat.isDirectory()) {
      const children = fs.readdirSync(targetPath, { withFileTypes: true });
      for (const child of children) {
        const childPath = path.join(targetPath, child.name);
        try {
          const childStat = fs.statSync(childPath);
          if (childStat.mtimeMs > latest) latest = childStat.mtimeMs;
        } catch {
          // ignore unreadable child
        }
      }
    }
  } catch {
    return 0;
  }
  return latest;
}

/**
 * Lightweight TTL storage garbage collector:
 * 1. Removes stale `data/attachments/*` and `unpacked/*` older than `retentionDays`
 *    when not referenced by any active (non-terminal) bug.
 * 2. Removes clean, stale `data/worktrees/*` via `git worktree remove` while keeping branches.
 * 3. Prunes archived terminal bugs exceeding `maxTerminalBugs` (default 500) and old digests.
 */
export async function runStorageGarbageCollection({
  dataDir,
  store = null,
  runner = null,
  retentionDays = 7,
  maxTerminalBugs = 500,
  digestRetentionDays = 30,
  nowMs = Date.now(),
  logger = null,
  runGit = null,
} = {}) {
  const summary = {
    ok: true,
    removedAttachments: [],
    removedUnpacked: [],
    removedWorktrees: [],
    skippedDirtyWorktrees: [],
    prunedBugs: 0,
    prunedDigests: 0,
    errors: [],
  };

  const resolvedDataDir = dataDir ? path.resolve(dataDir) : store?.dataDir ? path.resolve(store.dataDir) : '';
  const safeRetentionDays = Math.max(1, Number(retentionDays) || 7);
  const cutoffMs = nowMs - safeRetentionDays * 24 * 60 * 60 * 1000;

  const activeFolderNames = new Set();
  const activeFilePaths = new Set();
  const bugs = typeof store?.listBugs === 'function' ? store.listBugs() : [];
  for (const bug of bugs) {
    if (TERMINAL_BUG_STATUSES.has(bug.status)) continue;
    if (bug.id) activeFolderNames.add(sanitizeAttachmentFolderKey(bug.id).toLowerCase());
    if (bug.sourceMessageId) {
      activeFolderNames.add(sanitizeAttachmentFolderKey(bug.sourceMessageId).toLowerCase());
    }
    for (const p of Array.isArray(bug.imagePaths) ? bug.imagePaths : []) {
      if (p) activeFilePaths.add(normalizeComparePath(p));
    }
  }

  const isPathProtectedByActiveBug = (entryPath, entryName) => {
    if (activeFolderNames.has(String(entryName || '').toLowerCase())) return true;
    const normEntry = normalizeComparePath(entryPath);
    for (const activePath of activeFilePaths) {
      if (
        activePath === normEntry ||
        activePath.startsWith(`${normEntry}${path.sep}`) ||
        activePath.startsWith(`${normEntry}/`)
      ) {
        return true;
      }
    }
    return false;
  };

  if (resolvedDataDir) {
    // 1a. Clean expired data/attachments/* and nested unpacked/*
    const attachmentsRoot = path.join(resolvedDataDir, 'attachments');
    if (fs.existsSync(attachmentsRoot)) {
      try {
        const entries = fs.readdirSync(attachmentsRoot, { withFileTypes: true });
        for (const dirent of entries) {
          const entryPath = path.resolve(attachmentsRoot, dirent.name);
          const rel = path.relative(attachmentsRoot, entryPath);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;

          if (isPathProtectedByActiveBug(entryPath, dirent.name)) {
            continue;
          }

          const latestMtime = getLatestEntryMtimeMs(entryPath);
          const nestedUnpacked = dirent.isDirectory() ? path.join(entryPath, 'unpacked') : '';
          const hasNestedUnpacked = Boolean(nestedUnpacked && fs.existsSync(nestedUnpacked));

          if (latestMtime > 0 && latestMtime < cutoffMs) {
            try {
              fs.rmSync(entryPath, { recursive: true, force: true });
              summary.removedAttachments.push(entryPath);
              if (hasNestedUnpacked) {
                summary.removedUnpacked.push(nestedUnpacked);
              }
            } catch (err) {
              summary.errors.push(`attachment:${dirent.name}: ${err?.message || String(err)}`);
            }
            continue;
          }

          if (hasNestedUnpacked) {
            const unpackedMtime = getLatestEntryMtimeMs(nestedUnpacked);
            if (unpackedMtime > 0 && unpackedMtime < cutoffMs) {
              try {
                fs.rmSync(nestedUnpacked, { recursive: true, force: true });
                summary.removedUnpacked.push(nestedUnpacked);
              } catch (err) {
                summary.errors.push(`unpacked:${dirent.name}: ${err?.message || String(err)}`);
              }
            }
          }
        }
      } catch (err) {
        summary.errors.push(`attachments: ${err?.message || String(err)}`);
      }
    }

    // 1b. Clean standalone data/unpacked/* if present
    const standaloneUnpackedRoot = path.join(resolvedDataDir, 'unpacked');
    if (fs.existsSync(standaloneUnpackedRoot)) {
      try {
        const entries = fs.readdirSync(standaloneUnpackedRoot, { withFileTypes: true });
        for (const dirent of entries) {
          const entryPath = path.resolve(standaloneUnpackedRoot, dirent.name);
          const rel = path.relative(standaloneUnpackedRoot, entryPath);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
          if (isPathProtectedByActiveBug(entryPath, dirent.name)) continue;

          const latestMtime = getLatestEntryMtimeMs(entryPath);
          if (latestMtime > 0 && latestMtime < cutoffMs) {
            try {
              fs.rmSync(entryPath, { recursive: true, force: true });
              summary.removedUnpacked.push(entryPath);
            } catch (err) {
              summary.errors.push(`unpacked:${dirent.name}: ${err?.message || String(err)}`);
            }
          }
        }
      } catch (err) {
        summary.errors.push(`unpacked: ${err?.message || String(err)}`);
      }
    }

    // 2. Clean stale clean git worktrees (keep branches intact)
    try {
      const wtResult =
        runner && typeof runner.cleanupStaleWorktrees === 'function'
          ? await runner.cleanupStaleWorktrees({
              dataDir: resolvedDataDir,
              store,
              retentionDays: safeRetentionDays,
              nowMs,
              runGit,
              logger,
            })
          : await cleanupStaleWorktrees({
              dataDir: resolvedDataDir,
              store,
              retentionDays: safeRetentionDays,
              nowMs,
              runGit,
              logger,
            });
      summary.removedWorktrees = wtResult.removedWorktrees || [];
      summary.skippedDirtyWorktrees = wtResult.skippedDirtyWorktrees || [];
      if (Array.isArray(wtResult.errors) && wtResult.errors.length > 0) {
        summary.errors.push(...wtResult.errors);
      }
    } catch (err) {
      summary.errors.push(`worktrees: ${err?.message || String(err)}`);
    }
  }

  // 3. Prune > 500 historical terminal bugs and expired digests in store
  if (store && typeof store.pruneHistory === 'function') {
    try {
      const pruned = store.pruneHistory({ maxTerminalBugs, digestRetentionDays, nowMs });
      summary.prunedBugs = pruned.prunedBugs || 0;
      summary.prunedDigests = pruned.prunedDigests || 0;
    } catch (err) {
      summary.errors.push(`store: ${err?.message || String(err)}`);
    }
  }

  logger?.info?.('已完成磁盘与历史记录自动清理', {
    removedAttachments: summary.removedAttachments.length,
    removedUnpacked: summary.removedUnpacked.length,
    removedWorktrees: summary.removedWorktrees.length,
    skippedDirtyWorktrees: summary.skippedDirtyWorktrees.length,
    prunedBugs: summary.prunedBugs,
    prunedDigests: summary.prunedDigests,
  });

  return summary;
}

export function formatSlotKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function parseReportTimes(timesStr) {
  const result = [];
  const seen = new Set();
  for (const token of String(timesStr || '').split(',')) {
    const cleaned = token.trim();
    const match = /^(\d{1,2}):(\d{2})$/.exec(cleaned);
    if (!match) continue;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
    const key = `${pad2(hour)}:${pad2(minute)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ hour, minute, label: key });
  }
  result.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
  return result;
}

export function parseReportWeekdays(weekdaysStr) {
  const cleaned = String(weekdaysStr ?? '').trim();
  if (!cleaned) return new Set([0, 1, 2, 3, 4, 5, 6]);

  const set = new Set();
  for (const token of cleaned.split(',')) {
    const n = Number(token.trim());
    if (!Number.isInteger(n)) continue;
    if (n === 7) {
      set.add(0);
    } else if (n >= 0 && n <= 6) {
      set.add(n);
    }
  }
  return set.size > 0 ? set : new Set([0, 1, 2, 3, 4, 5, 6]);
}

export function buildReportCronExpressions(timesStr = '10:00,18:00', weekdaysStr = '1,2,3,4,5') {
  const times = parseReportTimes(timesStr);
  const weekdays = Array.from(parseReportWeekdays(weekdaysStr)).sort((a, b) => a - b);
  if (times.length === 0) return [];
  const dowExpr = weekdays.length === 7 ? '*' : weekdays.join(',');
  return times.map((slot) => `${slot.minute} ${slot.hour} * * ${dowExpr}`);
}

export function getNextReportTime(now = new Date(), timesStr = '10:00,18:00', weekdaysStr = '1,2,3,4,5', timezone) {
  const expressions = buildReportCronExpressions(timesStr, weekdaysStr);
  if (expressions.length === 0) return null;

  let earliest = null;
  const cronOpts = timezone ? { timezone, paused: true } : { paused: true };
  for (const expr of expressions) {
    try {
      const job = new Cron(expr, cronOpts);
      const candidate = job.nextRun(now);
      job.stop();
      if (candidate && (!earliest || candidate.getTime() < earliest.getTime())) {
        earliest = candidate;
      }
    } catch {
      // ignore invalid expression
    }
  }
  return earliest;
}

export class ReportScheduler {
  constructor(options = {}) {
    this.timesStr = options.reportTimes || '10:00,18:00';
    this.weekdaysStr = options.reportWeekdays ?? '1,2,3,4,5';
    this.timezone = options.timezone || undefined;
    this.times = parseReportTimes(this.timesStr);
    this.weekdays = parseReportWeekdays(this.weekdaysStr);
    this.cronExpressions = buildReportCronExpressions(this.timesStr, this.weekdaysStr);
    this.intervalMs = options.intervalMs || 20_000;
    this.getLastSlot = options.getLastSlot || (() => this._lastSlot);
    this.setLastSlot = options.setLastSlot || ((slot) => { this._lastSlot = slot; });
    this.onTrigger = options.onTrigger || (async () => {});
    this.bitablePollMinutes =
      Number.isFinite(Number(options.bitablePollMinutes)) && Number(options.bitablePollMinutes) > 0
        ? Number(options.bitablePollMinutes)
        : 0;
    this.onBitablePoll = typeof options.onBitablePoll === 'function' ? options.onBitablePoll : null;
    this.pollBitableOnStart = options.pollBitableOnStart !== false;
    this.cronManager = options.cronManager || null;
    this.longTaskNotifier = options.longTaskNotifier || null;
    this.dataDir = options.dataDir || '';
    this.store = options.store || null;
    this.runner = options.runner || null;
    this.gcRetentionDays = Math.max(1, Number(options.gcRetentionDays ?? 7) || 7);
    this.enableStorageGc = options.enableStorageGc ?? Boolean(this.dataDir || this.store);
    this.logger = options.logger || { info() {}, warn() {}, error() {}, debug() {} };
    this._lastSlot = '';
    this._lastGcDay = '';
    this._reportCronJobs = [];
    this._bitableCronJob = null;
    this._gcCronJob = null;
    this._running = false;
    this._pollingBitable = false;
    this._runningGc = false;
  }

  shouldTrigger(now = new Date()) {
    if (this.times.length === 0) return null;
    if (!this.weekdays.has(now.getDay())) return null;

    const hour = now.getHours();
    const minute = now.getMinutes();
    const matched = this.times.some((t) => t.hour === hour && t.minute === minute);
    if (!matched) return null;

    const slotKey = formatSlotKey(now);
    if (this.getLastSlot() === slotKey) return null;
    return slotKey;
  }

  async runStorageGcOnce(now = new Date(), { force = false } = {}) {
    if (!this.enableStorageGc || this._runningGc) return null;
    const dayKey = formatDateDayKey(now);
    if (!force && this._lastGcDay === dayKey) return null;

    this._runningGc = true;
    this._lastGcDay = dayKey;
    try {
      return await runStorageGarbageCollection({
        dataDir: this.dataDir,
        store: this.store,
        runner: this.runner,
        retentionDays: this.gcRetentionDays,
        nowMs: now.getTime(),
        logger: this.logger,
      });
    } catch (err) {
      this.logger.error('每日存储垃圾回收失败', { error: err?.message || String(err) });
      return null;
    } finally {
      this._runningGc = false;
    }
  }

  async tick(now = new Date()) {
    if (this._running) return false;
    const slotKey = this.shouldTrigger(now);
    if (!slotKey) return false;

    this._running = true;
    this.setLastSlot(slotKey);
    try {
      await this.onTrigger(slotKey);
      if (this.enableStorageGc) {
        await this.runStorageGcOnce(now);
      }
      return true;
    } catch (err) {
      this.logger.error('定时汇总触发失败', { slotKey, error: err?.message || String(err) });
      return false;
    } finally {
      this._running = false;
    }
  }

  async pollBitableOnce() {
    if (!this.onBitablePoll || this._pollingBitable) return false;
    this._pollingBitable = true;
    try {
      await this.onBitablePoll();
      return true;
    } catch (err) {
      this.logger.error('多维表格定时轮询失败', { error: err?.message || String(err) });
      return false;
    } finally {
      this._pollingBitable = false;
    }
  }

  start() {
    if (this._reportCronJobs.length === 0) {
      if (this.cronExpressions.length === 0) {
        this.logger.warn('未配置有效的 REPORT_TIMES，定时汇总未启用');
      } else {
        const cronOpts = {
          protect: true,
          unref: true,
          ...(this.timezone ? { timezone: this.timezone } : {}),
          catch: (err) => {
            this.logger.error('定时汇总 Cron 触发异常', { error: err?.message || String(err) });
          },
        };
        for (const expr of this.cronExpressions) {
          const job = new Cron(expr, cronOpts, async () => {
            await this.tick(new Date());
          });
          this._reportCronJobs.push(job);
        }
        this.logger.info('定时汇总调度器已启动（croner 防重入驱动）', {
          reportTimes: this.times.map((t) => t.label),
          cronExpressions: this.cronExpressions,
          nextRun: this.getNextRunLabel(),
        });
      }
    }

    if (!this._bitableCronJob && this.bitablePollMinutes > 0 && this.onBitablePoll) {
      const intervalSeconds = Math.max(1, Math.round(this.bitablePollMinutes * 60));
      this.logger.info('多维表格轮询调度器已启动（croner 防重入驱动）', {
        intervalMinutes: this.bitablePollMinutes,
        intervalSeconds,
      });
      if (this.pollBitableOnStart) {
        void this.pollBitableOnce();
      }
      this._bitableCronJob = new Cron(
        '* * * * * *',
        {
          interval: intervalSeconds,
          protect: true,
          unref: true,
          ...(this.timezone ? { timezone: this.timezone } : {}),
          catch: (err) => {
            this.logger.error('多维表格 Cron 轮询异常', { error: err?.message || String(err) });
          },
        },
        async () => {
          await this.pollBitableOnce();
        },
      );
    }

    if (!this._gcCronJob && this.enableStorageGc && (this.dataDir || this.store)) {
      this._gcCronJob = new Cron(
        '0 4 * * *',
        {
          protect: true,
          unref: true,
          ...(this.timezone ? { timezone: this.timezone } : {}),
          catch: (err) => {
            this.logger.error('每日磁盘清理 Cron 触发异常', { error: err?.message || String(err) });
          },
        },
        async () => {
          await this.runStorageGcOnce(new Date());
        },
      );
    }

    if (this.cronManager && typeof this.cronManager.start === 'function') {
      void this.cronManager.start();
    }
  }

  stop() {
    for (const job of this._reportCronJobs) {
      job.stop();
    }
    this._reportCronJobs = [];

    if (this._bitableCronJob) {
      this._bitableCronJob.stop();
      this._bitableCronJob = null;
    }

    if (this._gcCronJob) {
      this._gcCronJob.stop();
      this._gcCronJob = null;
    }

    if (this.cronManager && typeof this.cronManager.stop === 'function') {
      this.cronManager.stop();
    }
  }

  getNextRunLabel(now = new Date()) {
    const next = getNextReportTime(now, this.timesStr, this.weekdaysStr, this.timezone);
    return next ? formatSlotKey(next) : '未配置';
  }

  getStatus(now = new Date()) {
    return {
      engine: 'croner',
      reportJobCount: this._reportCronJobs.length,
      bitablePollActive: Boolean(this._bitableCronJob && this._bitableCronJob.isRunning()),
      nextReportRun: this.getNextRunLabel(now),
      managedCronJobs: this.cronManager?.listJobs ? this.cronManager.listJobs().length : 0,
    };
  }
}
