import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';
import { createNoopLogger, redactSensitive } from '../logger.mjs';

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_MISFIRE_GRACE_MS = 10 * 60_000;
export const DEFAULT_LONG_TASK_THRESHOLD_MS = 45_000;

export const NOTIFY_MODES = Object.freeze({
  ANOMALY_ONLY: 'anomaly_only',
  ALWAYS: 'always',
});

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function validateCronExpression(expression, timezone = DEFAULT_TIMEZONE) {
  const expr = String(expression || '').trim();
  if (!expr) {
    throw new Error('Cron 表达式不能为空');
  }
  const probe = new Cron(expr, { timezone, paused: true });
  const next = probe.nextRun();
  probe.stop();
  return { expression: expr, nextRun: next };
}

function formatDateTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '未知';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function buildCronAlertCard(job, result) {
  const isError = result?.status === 'error';
  const title = result?.title || (isError ? `巡检异常报错 · ${job.name}` : `巡检发现异常 · ${job.name}`);
  const summary = redactSensitive(String(result?.summary || '检测到需要关注的异常状态'));
  const details = result?.details ? `\n\n${redactSensitive(String(result.details).slice(0, 1200))}` : '';
  const durationSec = Math.max(0.1, Number(((result?.durationMs || 0) / 1000).toFixed(1)));

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: isError ? 'red' : 'orange',
      title: { tag: 'plain_text', content: title.slice(0, 140) },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'small',
      elements: [
        {
          tag: 'markdown',
          content: [
            `**巡检任务**：${job.name}（\`${job.expression}\`）`,
            `**执行结果**：${isError ? '执行失败' : '发现异常'} · 耗时 ${durationSec}s`,
            `**摘要**：${summary}${details}`,
          ].join('\n'),
        },
      ],
    },
  };
}

export function buildCronManageCard(jobs = []) {
  const elements = [];
  if (jobs.length === 0) {
    elements.push({
      tag: 'markdown',
      content: '当前还没有配置持久化定时巡检任务。巡检任务默认只在发现异常时发卡片，正常时保持安静。',
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: `共 **${jobs.length}** 个持久化巡检任务（已启用防重入锁与防漏跑恢复，默认正常静默、异常推送）。`,
    });

    for (const job of jobs.slice(0, 10)) {
      const stateLabel = job.enabled ? '运行中' : '已暂停';
      const nextLabel = job.nextRun ? formatDateTime(new Date(job.nextRun)) : '已暂停';
      const lastLabel = job.lastStatus === 'never' ? '尚未运行' : `${job.lastStatus} (${job.lastSummary || '无摘要'})`;
      const safeId = String(job.id).replace(/[^a-zA-Z0-9_]/g, '').slice(0, 8);

      elements.push({
        tag: 'markdown',
        content: [
          `**${job.name}** · ${stateLabel}`,
          `计划：\`${job.expression}\` (${job.timezone}) · 下次：\`${nextLabel}\``,
          `最近：${redactSensitive(String(lastLabel).slice(0, 120))}`,
        ].join('\n'),
      });

      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                element_id: `cron_tgl_${safeId}`,
                type: job.enabled ? 'default' : 'primary',
                text: { tag: 'plain_text', content: job.enabled ? '暂停' : '恢复' },
                behaviors: [{ type: 'callback', value: { action: 'cron_toggle', jobId: job.id } }],
              },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                element_id: `cron_run_${safeId}`,
                type: 'default',
                text: { tag: 'plain_text', content: '立即巡检' },
                behaviors: [{ type: 'callback', value: { action: 'cron_run_now', jobId: job.id } }],
              },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                element_id: `cron_del_${safeId}`,
                type: 'danger',
                text: { tag: 'plain_text', content: '删除' },
                behaviors: [{ type: 'callback', value: { action: 'cron_delete', jobId: job.id } }],
              },
            ],
          },
        ],
      });
    }
  }

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '定时巡检任务管理' },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements,
    },
  };
}

export function buildLongTaskDoneCard({
  taskLabel = '后台长任务',
  durationMs = 0,
  status = 'succeeded',
  summary = '',
  chatType = 'p2p',
  requesterOpenId = '',
} = {}) {
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  const ok = status !== 'failed' && status !== 'error';
  const mentionLine =
    chatType === 'group' && requesterOpenId ? `<at id=${requesterOpenId}></at> 你发起的长任务已完成。\n` : '';
  const safeSummary = redactSensitive(String(summary || (ok ? '任务已顺利执行完成。' : '任务执行异常，请查看详情。')).slice(0, 1200));

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: ok ? 'green' : 'red',
      title: {
        tag: 'plain_text',
        content: ok ? `长任务已完成（耗时 ${seconds} 秒）` : `长任务执行失败（耗时 ${seconds} 秒）`,
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'small',
      elements: [
        {
          tag: 'markdown',
          content: `${mentionLine}**任务**：${redactSensitive(String(taskLabel).slice(0, 120))}\n**耗时**：${seconds} 秒\n**结果摘要**：${safeSummary}`,
        },
      ],
    },
  };
}

export class LongTaskNotifier {
  constructor(options = {}) {
    this.thresholdMs = Math.max(1_000, Number(options.thresholdMs ?? DEFAULT_LONG_TASK_THRESHOLD_MS));
    this.sendCard = typeof options.sendCard === 'function' ? options.sendCard : null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.logger = options.logger || createNoopLogger();
  }

  async notifyIfLongTask({
    chatId,
    chatType = 'p2p',
    requesterOpenId = '',
    taskLabel = '后台任务',
    durationMs = 0,
    status = 'succeeded',
    summary = '',
    thresholdMs,
  } = {}) {
    const limit = Math.max(1, Number(thresholdMs ?? this.thresholdMs));
    if (!chatId || durationMs < limit) {
      return { notified: false, reason: !chatId ? 'missing_chat_id' : 'below_threshold', durationMs };
    }

    const card = buildLongTaskDoneCard({
      taskLabel,
      durationMs,
      status,
      summary,
      chatType,
      requesterOpenId,
    });

    if (this.sendCard) {
      await this.sendCard(chatId, card, { chatId, chatType, requesterOpenId, taskLabel, durationMs, status });
    }
    return { notified: true, card, durationMs };
  }

  async track(meta = {}, taskFn) {
    if (typeof taskFn !== 'function') {
      throw new Error('LongTaskNotifier.track 需要传入异步任务函数');
    }
    const startedAt = this.now();
    let status = 'succeeded';
    let summary = '';
    try {
      const value = await taskFn();
      if (typeof meta.summarize === 'function') {
        summary = String(meta.summarize(value) || '');
      } else if (typeof value === 'string') {
        summary = value;
      } else if (value && typeof value.summary === 'string') {
        summary = value.summary;
      }
      return value;
    } catch (err) {
      status = 'failed';
      summary = err?.message || String(err);
      throw err;
    } finally {
      const durationMs = Math.max(0, this.now() - startedAt);
      await this.notifyIfLongTask({
        ...meta,
        durationMs,
        status,
        summary,
      }).catch((err) => {
        this.logger.warn('长任务完成提醒发送失败', { error: redactSensitive(err?.message || String(err)) });
      });
    }
  }
}

export class CronManager {
  constructor(options = {}) {
    this.storeFilePath = options.storeFilePath || path.resolve(process.cwd(), 'data', 'cron-jobs.json');
    this.defaultTimezone = options.timezone || DEFAULT_TIMEZONE;
    this.defaultMisfireGraceMs = Math.max(0, Number(options.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS));
    this.executor = typeof options.executor === 'function' ? options.executor : async () => ({ status: 'ok', summary: '正常' });
    this.sendCard = typeof options.sendCard === 'function' ? options.sendCard : null;
    this.logger = options.logger || createNoopLogger();
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.longTaskNotifier =
      options.longTaskNotifier ||
      new LongTaskNotifier({
        thresholdMs: options.longTaskThresholdMs ?? DEFAULT_LONG_TASK_THRESHOLD_MS,
        sendCard: this.sendCard,
        now: this.now,
        logger: this.logger,
      });

    this._jobs = new Map();
    this._cronHandles = new Map();
    this._runningJobIds = new Set();
    this._coalescedPending = new Set();
    this._started = false;

    this._loadFromDisk();
  }

  _loadFromDisk() {
    if (!fs.existsSync(this.storeFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storeFilePath, 'utf8'));
      const list = Array.isArray(raw?.jobs) ? raw.jobs : Array.isArray(raw) ? raw : [];
      for (const item of list) {
        if (!item?.id || !item?.expression) continue;
        this._jobs.set(String(item.id), this._normalizeJobRecord(item));
      }
    } catch (err) {
      this.logger.error('读取持久化定时巡检文件失败', {
        storeFilePath: this.storeFilePath,
        error: redactSensitive(err?.message || String(err)),
      });
    }
  }

  _saveToDisk() {
    const payload = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      jobs: Array.from(this._jobs.values()),
    };
    atomicWriteJson(this.storeFilePath, payload);
  }

  _normalizeJobRecord(raw) {
    const nowIso = new Date(this.now()).toISOString();
    return {
      id: String(raw.id || `cron_${crypto.randomBytes(4).toString('hex')}`),
      name: String(raw.name || '未命名巡检').trim(),
      expression: String(raw.expression || '').trim(),
      timezone: String(raw.timezone || this.defaultTimezone),
      chatId: String(raw.chatId || ''),
      creatorOpenId: String(raw.creatorOpenId || ''),
      prompt: String(raw.prompt || ''),
      handlerKey: String(raw.handlerKey || ''),
      enabled: raw.enabled !== false,
      notifyMode: raw.notifyMode === NOTIFY_MODES.ALWAYS ? NOTIFY_MODES.ALWAYS : NOTIFY_MODES.ANOMALY_ONLY,
      misfireGraceMs: Math.max(0, Number(raw.misfireGraceMs ?? this.defaultMisfireGraceMs)),
      coalesceMissedRun: raw.coalesceMissedRun !== false,
      createdAt: raw.createdAt || nowIso,
      updatedAt: raw.updatedAt || nowIso,
      lastRunAt: raw.lastRunAt || null,
      lastStatus: raw.lastStatus || 'never',
      lastSummary: String(raw.lastSummary || ''),
      lastDurationMs: Number(raw.lastDurationMs || 0),
      runCount: Number(raw.runCount || 0),
      anomalyCount: Number(raw.anomalyCount || 0),
      skippedBusyCount: Number(raw.skippedBusyCount || 0),
    };
  }

  addJob(input = {}) {
    const timezone = String(input.timezone || this.defaultTimezone);
    const { expression } = validateCronExpression(input.expression, timezone);
    const job = this._normalizeJobRecord({
      ...input,
      expression,
      timezone,
    });
    this._jobs.set(job.id, job);
    this._saveToDisk();
    if (this._started) {
      this._scheduleHandle(job);
    }
    return this.getJob(job.id);
  }

  getJob(jobId) {
    const job = this._jobs.get(String(jobId || ''));
    if (!job) return null;
    const handle = this._cronHandles.get(job.id);
    let nextRun = null;
    if (job.enabled) {
      if (handle) {
        nextRun = handle.nextRun()?.toISOString() || null;
      } else {
        try {
          const probe = new Cron(job.expression, { timezone: job.timezone, paused: true });
          nextRun = probe.nextRun()?.toISOString() || null;
          probe.stop();
        } catch {
          nextRun = null;
        }
      }
    }
    return {
      ...job,
      busy: this._runningJobIds.has(job.id),
      nextRun,
    };
  }

  listJobs() {
    return Array.from(this._jobs.keys()).map((id) => this.getJob(id));
  }

  pauseJob(jobId) {
    const job = this._jobs.get(String(jobId || ''));
    if (!job) return null;
    job.enabled = false;
    job.updatedAt = new Date(this.now()).toISOString();
    this._cronHandles.get(job.id)?.pause();
    this._saveToDisk();
    return this.getJob(job.id);
  }

  resumeJob(jobId) {
    const job = this._jobs.get(String(jobId || ''));
    if (!job) return null;
    job.enabled = true;
    job.updatedAt = new Date(this.now()).toISOString();
    const handle = this._cronHandles.get(job.id);
    if (handle && !handle.isStopped()) {
      handle.resume();
    } else if (this._started) {
      this._scheduleHandle(job);
    }
    this._saveToDisk();
    return this.getJob(job.id);
  }

  removeJob(jobId) {
    const id = String(jobId || '');
    const job = this._jobs.get(id);
    if (!job) return false;
    const handle = this._cronHandles.get(id);
    if (handle) {
      handle.stop();
      this._cronHandles.delete(id);
    }
    this._jobs.delete(id);
    this._coalescedPending.delete(id);
    this._saveToDisk();
    return true;
  }

  _scheduleHandle(job) {
    const existing = this._cronHandles.get(job.id);
    if (existing) {
      existing.stop();
      this._cronHandles.delete(job.id);
    }

    const handle = new Cron(
      job.expression,
      {
        timezone: job.timezone,
        paused: !job.enabled,
        unref: true,
        protect: () => {
          job.skippedBusyCount += 1;
          if (job.coalesceMissedRun) {
            this._coalescedPending.add(job.id);
          }
          this.logger.warn('定时巡检上次任务尚未结束，防重入保护已拦截并发重叠', {
            jobId: job.id,
            name: job.name,
            skippedBusyCount: job.skippedBusyCount,
          });
        },
        catch: (err) => {
          this.logger.error('Croner 调度回调异常', {
            jobId: job.id,
            error: redactSensitive(err?.message || String(err)),
          });
        },
      },
      async () => {
        await this.runJobNow(job.id, { trigger: 'schedule' });
      },
    );

    this._cronHandles.set(job.id, handle);
    return handle;
  }

  async runJobNow(jobId, options = {}) {
    const job = this._jobs.get(String(jobId || ''));
    if (!job) {
      return { ok: false, skipped: true, reason: 'job_not_found' };
    }

    if (this._runningJobIds.has(job.id)) {
      job.skippedBusyCount += 1;
      if (job.coalesceMissedRun) {
        this._coalescedPending.add(job.id);
      }
      this._saveToDisk();
      return { ok: false, skipped: true, reason: 'already_running' };
    }

    this._runningJobIds.add(job.id);
    const startedAt = this.now();
    let normalizedResult;
    let notified = false;

    try {
      const rawRes = await this.executor(
        { ...job },
        { trigger: options.trigger || 'manual', startedAt },
      );
      const status =
        rawRes?.status === 'anomaly' || rawRes?.anomaly === true
          ? 'anomaly'
          : rawRes?.status === 'error'
            ? 'error'
            : 'ok';
      normalizedResult = {
        status,
        summary: String(rawRes?.summary || (status === 'ok' ? '巡检正常' : '发现异常')),
        details: rawRes?.details ? String(rawRes.details) : '',
        title: rawRes?.title ? String(rawRes.title) : '',
        durationMs: Math.max(0, this.now() - startedAt),
      };
    } catch (err) {
      normalizedResult = {
        status: 'error',
        summary: err?.message || String(err),
        details: '',
        title: '',
        durationMs: Math.max(0, this.now() - startedAt),
      };
    } finally {
      this._runningJobIds.delete(job.id);
    }

    job.lastRunAt = new Date(startedAt).toISOString();
    job.lastStatus = normalizedResult.status;
    job.lastSummary = normalizedResult.summary.slice(0, 300);
    job.lastDurationMs = normalizedResult.durationMs;
    job.runCount += 1;
    if (normalizedResult.status === 'anomaly' || normalizedResult.status === 'error') {
      job.anomalyCount += 1;
    }
    job.updatedAt = new Date(this.now()).toISOString();
    this._saveToDisk();

    const shouldNotify =
      job.notifyMode === NOTIFY_MODES.ALWAYS ||
      normalizedResult.status === 'anomaly' ||
      normalizedResult.status === 'error';

    if (shouldNotify && this.sendCard && job.chatId) {
      const card = buildCronAlertCard(job, normalizedResult);
      await Promise.resolve(this.sendCard(job.chatId, card, { job: { ...job }, result: normalizedResult })).catch(
        (err) => {
          this.logger.warn('发送定时巡检告警卡片失败', {
            jobId: job.id,
            error: redactSensitive(err?.message || String(err)),
          });
        },
      );
      notified = true;
    }

    if (this._coalescedPending.delete(job.id) && job.enabled && this._jobs.has(job.id)) {
      queueMicrotask(() => {
        void this.runJobNow(job.id, { trigger: 'coalesced_misfire' });
      });
    }

    return {
      ok: normalizedResult.status !== 'error',
      skipped: false,
      notified,
      result: normalizedResult,
      job: this.getJob(job.id),
    };
  }

  async recoverMissedRuns(referenceNow = new Date(this.now())) {
    const recovered = [];
    for (const job of this._jobs.values()) {
      if (!job.enabled || !job.lastRunAt || job.misfireGraceMs <= 0) continue;
      const lastRunMs = Date.parse(job.lastRunAt);
      if (!Number.isFinite(lastRunMs)) continue;

      let prevRuns = [];
      try {
        const probe = new Cron(job.expression, { timezone: job.timezone, paused: true });
        prevRuns = probe.previousRuns(1, referenceNow);
        probe.stop();
      } catch {
        continue;
      }

      const lastExpected = prevRuns[0];
      if (!lastExpected) continue;
      const expectedMs = lastExpected.getTime();
      const lagMs = referenceNow.getTime() - expectedMs;
      if (expectedMs > lastRunMs && lagMs >= 0 && lagMs <= job.misfireGraceMs) {
        const res = await this.runJobNow(job.id, { trigger: 'misfire_recovery' });
        recovered.push({ jobId: job.id, expectedAt: lastExpected.toISOString(), res });
      }
    }
    return recovered;
  }

  async start({ recoverMisfires = true } = {}) {
    if (this._started) return [];
    this._started = true;
    for (const job of this._jobs.values()) {
      this._scheduleHandle(job);
    }
    if (recoverMisfires) {
      return this.recoverMissedRuns(new Date(this.now()));
    }
    return [];
  }

  stop() {
    this._started = false;
    for (const handle of this._cronHandles.values()) {
      handle.stop();
    }
    this._cronHandles.clear();
    this._coalescedPending.clear();
  }
}

export function createCronManagerPlugin({
  cronManager,
  isUserAllowed = () => true,
  adminUserIds = [],
  ownerAccess = null,
} = {}) {
  const adminSet = new Set((Array.isArray(adminUserIds) ? adminUserIds : []).filter(Boolean));

  function canManage(operatorOpenId, job = null) {
    const op = String(operatorOpenId || '').trim();
    if (!op) return false;
    const isDynamicAdmin =
      adminSet.has(op) ||
      Boolean(ownerAccess?.isCodeApprover?.(op)) ||
      Boolean(ownerAccess?.isOwner?.(op));
    if (isDynamicAdmin) return true;
    if (!isUserAllowed(op)) return false;
    if (job?.creatorOpenId && job.creatorOpenId !== op) return false;
    return true;
  }

  return {
    commands: {
      '/cron': async ({ args = '', senderOpenId = '' }) => {
        if (!canManage(senderOpenId)) {
          return { ok: false, denied: true, text: '你不在允许管理定时巡检的成员名单中。' };
        }
        const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || '').toLowerCase();
        const targetId = parts[1] || '';

        if (sub === 'pause' && targetId) {
          const updated = cronManager.pauseJob(targetId);
          return updated
            ? { ok: true, text: `已暂停巡检任务：${updated.name}`, card: buildCronManageCard(cronManager.listJobs()) }
            : { ok: false, text: `未找到巡检任务：${targetId}` };
        }
        if (sub === 'resume' && targetId) {
          const updated = cronManager.resumeJob(targetId);
          return updated
            ? { ok: true, text: `已恢复巡检任务：${updated.name}`, card: buildCronManageCard(cronManager.listJobs()) }
            : { ok: false, text: `未找到巡检任务：${targetId}` };
        }
        if ((sub === 'delete' || sub === 'remove') && targetId) {
          const removed = cronManager.removeJob(targetId);
          return removed
            ? { ok: true, text: `已删除巡检任务：${targetId}`, card: buildCronManageCard(cronManager.listJobs()) }
            : { ok: false, text: `未找到巡检任务：${targetId}` };
        }

        return {
          ok: true,
          card: buildCronManageCard(cronManager.listJobs()),
        };
      },
    },
    cardActions: {
      cron_toggle: (act) => {
        const jobId = act?.value?.jobId;
        const job = cronManager.getJob(jobId);
        if (!job) {
          return { toast: { type: 'info', content: '该巡检任务不存在或已删除' } };
        }
        if (!canManage(act?.operatorOpenId, job)) {
          return { toast: { type: 'warning', content: '无权操作该定时巡检任务' } };
        }
        const updated = job.enabled ? cronManager.pauseJob(jobId) : cronManager.resumeJob(jobId);
        return {
          toast: { type: 'success', content: updated?.enabled ? '已恢复定时巡检' : '已暂停定时巡检' },
          card: { type: 'raw', data: buildCronManageCard(cronManager.listJobs()) },
        };
      },
      cron_run_now: async (act) => {
        const jobId = act?.value?.jobId;
        const job = cronManager.getJob(jobId);
        if (!job) {
          return { toast: { type: 'info', content: '该巡检任务不存在或已删除' } };
        }
        if (!canManage(act?.operatorOpenId, job)) {
          return { toast: { type: 'warning', content: '无权触发该定时巡检任务' } };
        }
        const res = await cronManager.runJobNow(jobId, { trigger: 'card_manual' });
        return {
          toast: {
            type: res.skipped ? 'warning' : 'success',
            content: res.skipped ? '该任务正在运行中，已跳过重复触发' : `立即巡检完成（状态：${res.result?.status}）`,
          },
          card: { type: 'raw', data: buildCronManageCard(cronManager.listJobs()) },
        };
      },
      cron_delete: (act) => {
        const jobId = act?.value?.jobId;
        const job = cronManager.getJob(jobId);
        if (!job) {
          return { toast: { type: 'info', content: '该巡检任务已删除' } };
        }
        if (!canManage(act?.operatorOpenId, job)) {
          return { toast: { type: 'warning', content: '无权删除该定时巡检任务' } };
        }
        cronManager.removeJob(jobId);
        return {
          toast: { type: 'success', content: `已删除巡检任务：${job.name}` },
          card: { type: 'raw', data: buildCronManageCard(cronManager.listJobs()) },
        };
      },
    },
    hooks: {
      trackLongTask: (meta, fn) => cronManager.longTaskNotifier.track(meta, fn),
      notifyIfLongTask: (payload) => cronManager.longTaskNotifier.notifyIfLongTask(payload),
    },
  };
}
