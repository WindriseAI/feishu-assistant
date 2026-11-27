import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import treeKill from 'tree-kill';
import { createNoopLogger, redactSensitive } from '../logger.mjs';

export const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_STOP_BUTTON_DELAY_MS = 15_000;
export const DEFAULT_KILL_GRACE_MS = 1_500;

export const RUN_STATES = Object.freeze({
  RUNNING: 'running',
  STOPPING: 'stopping',
  FINISHED: 'finished',
  KILLED: 'killed',
  IDLE_TIMEOUT: 'idle_timeout',
  FAILED: 'failed',
});

export const WS_HEALTH_STATES = Object.freeze({
  HEALTHY: 'healthy',
  SUSPECT: 'suspect',
  ZOMBIE: 'zombie',
  RECOVERING: 'recovering',
});

function isPositiveSafePid(pid) {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function runHiddenTaskkill(pid, spawnFn = spawn) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, code = 0, error = null) => {
      if (settled) return;
      settled = true;
      resolve({ ok, code, error, method: 'taskkill-hidden' });
    };

    try {
      const killer = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', (err) => finish(false, -1, err?.message || String(err)));
      killer.once('close', (code) => {
        const numericCode = Number.isInteger(code) ? code : 0;
        const ok = numericCode === 0 || numericCode === 128 || !isProcessAlive(pid);
        finish(ok, numericCode, ok ? null : `taskkill exited with code ${numericCode}`);
      });
    } catch (err) {
      finish(false, -1, err?.message || String(err));
    }
  });
}

function runTreeKill(pid, signal, treeKillFn = treeKill) {
  return new Promise((resolve) => {
    try {
      treeKillFn(pid, signal, (err) => {
        if (!err || err.code === 'ESRCH' || !isProcessAlive(pid)) {
          resolve({ ok: true, error: null, method: 'tree-kill' });
          return;
        }
        resolve({ ok: false, error: err?.message || String(err), method: 'tree-kill' });
      });
    } catch (err) {
      if (err?.code === 'ESRCH' || !isProcessAlive(pid)) {
        resolve({ ok: true, error: null, method: 'tree-kill' });
        return;
      }
      resolve({ ok: false, error: err?.message || String(err), method: 'tree-kill' });
    }
  });
}

function waitMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function killProcessTreeSafe(pid, options = {}) {
  const numericPid = Number(pid);
  if (!isPositiveSafePid(numericPid)) {
    return {
      pid: numericPid,
      ok: false,
      alreadyExited: false,
      skipped: true,
      reason: 'invalid_or_self_pid',
      method: 'none',
    };
  }

  const platform = options.platform || process.platform;
  const signal = options.signal || 'SIGTERM';
  const graceMs = Math.max(0, Number(options.graceMs ?? DEFAULT_KILL_GRACE_MS));
  const customTreeKill = typeof options.treeKillFn === 'function' ? options.treeKillFn : null;

  if (!customTreeKill && !isProcessAlive(numericPid)) {
    return {
      pid: numericPid,
      ok: true,
      alreadyExited: true,
      skipped: false,
      method: 'noop-exited',
    };
  }

  if (customTreeKill) {
    const first = await runTreeKill(numericPid, signal, customTreeKill);
    return {
      pid: numericPid,
      ok: first.ok,
      alreadyExited: false,
      skipped: false,
      method: first.method,
      error: first.error,
    };
  }

  if (platform === 'win32') {
    const winRes = await runHiddenTaskkill(numericPid, options.spawnFn || spawn);
    return {
      pid: numericPid,
      ok: winRes.ok,
      alreadyExited: !isProcessAlive(numericPid),
      skipped: false,
      method: winRes.method,
      error: winRes.error,
    };
  }

  const first = await runTreeKill(numericPid, signal, treeKill);
  if (signal !== 'SIGKILL' && isProcessAlive(numericPid)) {
    if (graceMs > 0) {
      await waitMs(Math.min(graceMs, 5_000));
    }
    if (isProcessAlive(numericPid)) {
      const escalated = await runTreeKill(numericPid, 'SIGKILL', treeKill);
      return {
        pid: numericPid,
        ok: escalated.ok || !isProcessAlive(numericPid),
        alreadyExited: false,
        skipped: false,
        escalated: true,
        method: escalated.method,
        error: escalated.error,
      };
    }
  }

  return {
    pid: numericPid,
    ok: first.ok || !isProcessAlive(numericPid),
    alreadyExited: false,
    skipped: false,
    method: first.method,
    error: first.error,
  };
}

export function buildStopRunButton({ runId, chatId, label = '停止本次运行' }) {
  return {
    tag: 'button',
    element_id: `btn_stop_${String(runId || 'run').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 10) || 'active'}`,
    type: 'danger',
    text: { tag: 'plain_text', content: label },
    behaviors: [
      {
        type: 'callback',
        value: {
          action: 'runtime_stop_run',
          runId: String(runId || ''),
          chatId: String(chatId || ''),
        },
      },
    ],
  };
}

export function buildStopRunCard({ runId, chatId, label = '', elapsedMs = 0 }) {
  const seconds = Math.max(1, Math.round(elapsedMs / 1000));
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'wathet',
      title: { tag: 'plain_text', content: `任务执行中（已运行 ${seconds} 秒）` },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements: [
        {
          tag: 'markdown',
          content: label
            ? `当前任务：**${String(label).slice(0, 120)}**\n如需立即中断并释放会话队列，可点击下方按钮或发送 \`/stop\`。`
            : '任务正在后台执行。如需立即中断并释放会话队列，可点击下方按钮或发送 `/stop`。',
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [buildStopRunButton({ runId, chatId })],
            },
          ],
        },
      ],
    },
  };
}

export function buildStopRunSettledCard({
  label = '',
  state = RUN_STATES.FINISHED,
  elapsedMs = 0,
  reason = '',
} = {}) {
  const seconds = Math.max(1, Math.round(Math.max(0, elapsedMs) / 1000));
  const safeLabel = String(label || '当前任务').slice(0, 120);

  let template = 'green';
  let title = `任务已完成（耗时 ${seconds} 秒）`;
  let body = `任务 **${safeLabel}** 已执行完成。`;

  if (state === RUN_STATES.KILLED || state === RUN_STATES.STOPPING) {
    template = 'grey';
    title = '任务已中止并释放队列';
    body = `任务 **${safeLabel}** 已手动停止，现在可以直接发送新消息。`;
  } else if (state === RUN_STATES.IDLE_TIMEOUT) {
    template = 'orange';
    title = `任务超时已中止（耗时 ${seconds} 秒）`;
    body = `任务 **${safeLabel}** 长时间无输出，已自动清理进程并释放队列。`;
  } else if (state === RUN_STATES.FAILED) {
    template = 'red';
    title = `任务执行结束（耗时 ${seconds} 秒）`;
    body = reason
      ? `任务 **${safeLabel}** 未能完成：${redactSensitive(String(reason)).slice(0, 200)}`
      : `任务 **${safeLabel}** 执行未成功，会话队列已释放。`;
  }

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template,
      title: { tag: 'plain_text', content: title },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements: [
        {
          tag: 'markdown',
          content: body,
        },
      ],
    },
  };
}

function extractMessageIdFromCardResult(res) {
  if (!res) return '';
  if (typeof res === 'string') return res.trim();
  if (typeof res === 'object') {
    return String(res.messageId || res.message_id || res.data?.message_id || '').trim();
  }
  return '';
}

export class ProcessWatchdog {
  constructor(options = {}) {
    this.idleTimeoutMs = Math.max(50, Number(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    this.stopButtonDelayMs = Math.max(0, Number(options.stopButtonDelayMs ?? DEFAULT_STOP_BUTTON_DELAY_MS));
    this.killGraceMs = Math.max(0, Number(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS));
    this.logger = options.logger || createNoopLogger();
    this.killTree =
      typeof options.killTree === 'function'
        ? options.killTree
        : (pid, killOpts) => killProcessTreeSafe(pid, { graceMs: this.killGraceMs, ...killOpts });
    this.onStopButtonReady = typeof options.onStopButtonReady === 'function' ? options.onStopButtonReady : null;
    this.onIdleTimeout = typeof options.onIdleTimeout === 'function' ? options.onIdleTimeout : null;
    this.onRunSettled = typeof options.onRunSettled === 'function' ? options.onRunSettled : null;
    this.patchCard = typeof options.patchCard === 'function' ? options.patchCard : null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this._activeByChat = new Map();
    this._activeByRunId = new Map();
  }

  isChatBusy(chatId) {
    return this._activeByChat.has(String(chatId || ''));
  }

  getActiveRun(chatId) {
    const entry = this._activeByChat.get(String(chatId || ''));
    return entry ? this._snapshot(entry) : null;
  }

  listActiveRuns() {
    return Array.from(this._activeByChat.values()).map((entry) => this._snapshot(entry));
  }

  _snapshot(entry) {
    return {
      runId: entry.runId,
      chatId: entry.chatId,
      label: entry.label,
      requesterOpenId: entry.requesterOpenId,
      state: entry.state,
      pids: Array.from(entry.pids),
      startedAt: entry.startedAt,
      lastOutputAt: entry.lastOutputAt,
      elapsedMs: Math.max(0, this.now() - entry.startedAt),
      stopButtonRevealed: entry.stopButtonRevealed,
      stopCardMessageId: entry.stopCardMessageId || '',
      reason: entry.reason,
    };
  }

  setStopCardMessageId(runId, messageId) {
    const entry = this._activeByRunId.get(String(runId || '').trim());
    const cleanMsgId = String(messageId || '').trim();
    if (!entry || !cleanMsgId) return false;
    entry.stopCardMessageId = cleanMsgId;
    return true;
  }

  _clearTimers(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.stopButtonTimer) {
      clearTimeout(entry.stopButtonTimer);
      entry.stopButtonTimer = null;
    }
  }

  _armIdleTimer(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.state !== RUN_STATES.RUNNING || entry.idleTimeoutMs <= 0) return;

    entry.idleTimer = setTimeout(() => {
      if (entry.state !== RUN_STATES.RUNNING) return;
      void this._handleIdleTimeout(entry);
    }, entry.idleTimeoutMs);
  }

  async _handleIdleTimeout(entry) {
    if (entry.state !== RUN_STATES.RUNNING) return;
    entry.state = RUN_STATES.IDLE_TIMEOUT;
    entry.reason = `无输出空闲超过 ${entry.idleTimeoutMs}ms，已自动强杀进程树并释放会话锁`;
    this._clearTimers(entry);
    entry.abortController.abort(new Error(entry.reason));

    const killResults = await this._killEntryPids(entry);
    this.logger.warn('子进程无输出超时，已强杀整棵进程树', {
      runId: entry.runId,
      chatId: entry.chatId,
      pids: Array.from(entry.pids),
      idleTimeoutMs: entry.idleTimeoutMs,
    });
    if (this.onIdleTimeout) {
      try {
        await this.onIdleTimeout({ ...this._snapshot(entry), killResults });
      } catch (err) {
        this.logger.warn('空闲超时回调执行失败', { error: redactSensitive(err?.message || String(err)) });
      }
    }
  }

  async _killEntryPids(entry) {
    const pids = Array.from(entry.pids);
    const results = [];
    for (const pid of pids) {
      results.push(await this.killTree(pid));
    }
    return results;
  }

  attachPid(chatId, pid) {
    const entry = this._activeByChat.get(String(chatId || ''));
    const numericPid = Number(pid);
    if (!entry || !isPositiveSafePid(numericPid)) return false;
    entry.pids.add(numericPid);
    if (entry.state === RUN_STATES.STOPPING || entry.state === RUN_STATES.KILLED || entry.state === RUN_STATES.IDLE_TIMEOUT) {
      void this.killTree(numericPid);
    }
    return true;
  }

  detachPid(chatId, pid) {
    const entry = this._activeByChat.get(String(chatId || ''));
    if (!entry) return false;
    return entry.pids.delete(Number(pid));
  }

  touchOutput(chatId) {
    const entry = this._activeByChat.get(String(chatId || ''));
    if (!entry || entry.state !== RUN_STATES.RUNNING) return false;
    entry.lastOutputAt = this.now();
    this._armIdleTimer(entry);
    return true;
  }

  spawnGuardedChild(chatId, command, args = [], spawnOptions = {}) {
    const normalizedOptions = {
      ...spawnOptions,
      windowsHide: true,
    };
    const child = spawn(command, args, normalizedOptions);
    if (child?.pid) {
      this.attachPid(chatId, child.pid);
    }
    child.stdout?.on('data', () => {
      this.touchOutput(chatId);
    });
    child.stderr?.on('data', () => {
      this.touchOutput(chatId);
    });
    child.once('close', () => {
      if (child?.pid) {
        this.detachPid(chatId, child.pid);
      }
    });
    return child;
  }

  async withSessionLock(chatId, metaOrFn, maybeTaskFn) {
    const key = String(chatId || '').trim();
    if (!key) {
      throw new Error('chatId 不能为空');
    }
    const meta = typeof metaOrFn === 'function' ? {} : metaOrFn || {};
    const taskFn = typeof metaOrFn === 'function' ? metaOrFn : maybeTaskFn;
    if (typeof taskFn !== 'function') {
      throw new Error('withSessionLock 需要提供可执行任务函数');
    }

    if (this._activeByChat.has(key)) {
      const current = this._activeByChat.get(key);
      const err = new Error(`当前会话已有任务运行中（${current.label || current.runId}），可发送 /stop 中止`);
      err.code = 'SESSION_BUSY';
      err.activeRun = this._snapshot(current);
      throw err;
    }

    const runId = meta.runId || `run_${crypto.randomBytes(6).toString('hex')}`;
    const startedAt = this.now();
    const suppressStopCard = Boolean(meta.suppressStopCard);
    const entry = {
      runId,
      chatId: key,
      // 停止卡要发去的真实飞书会话（锁按记忆键时 key 不是会话编号）。
      notifyChatId: String(meta.notifyChatId || key),
      label: String(meta.label || 'CLI 任务'),
      requesterOpenId: String(meta.requesterOpenId || ''),
      state: RUN_STATES.RUNNING,
      pids: new Set(),
      startedAt,
      lastOutputAt: startedAt,
      idleTimeoutMs: Math.max(0, Number(meta.idleTimeoutMs ?? this.idleTimeoutMs)),
      stopButtonDelayMs: suppressStopCard ? 0 : Math.max(0, Number(meta.stopButtonDelayMs ?? this.stopButtonDelayMs)),
      suppressStopCard,
      stopButtonRevealed: false,
      stopCardMessageId: String(meta.stopCardMessageId || '').trim(),
      stopCardPromise: null,
      reason: '',
      abortController: new AbortController(),
      idleTimer: null,
      stopButtonTimer: null,
      stopPromise: null,
    };

    this._activeByChat.set(key, entry);
    this._activeByRunId.set(runId, entry);
    this._armIdleTimer(entry);

    if (!entry.suppressStopCard && entry.stopButtonDelayMs > 0) {
      entry.stopButtonTimer = setTimeout(() => {
        if (entry.state !== RUN_STATES.RUNNING) return;
        entry.stopButtonRevealed = true;
        const payload = {
          ...this._snapshot(entry),
          chatId: entry.notifyChatId,
          button: buildStopRunButton({ runId: entry.runId, chatId: entry.notifyChatId }),
          card: buildStopRunCard({
            runId: entry.runId,
            chatId: entry.notifyChatId,
            label: entry.label,
            elapsedMs: this.now() - entry.startedAt,
          }),
          setStopCardMessageId: (msgId) => {
            const clean = String(msgId || '').trim();
            if (clean) entry.stopCardMessageId = clean;
          },
        };
        const callback = typeof meta.onStopButtonReady === 'function' ? meta.onStopButtonReady : this.onStopButtonReady;
        if (callback) {
          entry.stopCardPromise = Promise.resolve(callback(payload))
            .then((res) => {
              const msgId = extractMessageIdFromCardResult(res);
              if (msgId && !entry.stopCardMessageId) {
                entry.stopCardMessageId = msgId;
              }
            })
            .catch((err) => {
              this.logger.warn('推送停止按钮回调失败', { error: redactSensitive(err?.message || String(err)) });
            });
        }
      }, entry.stopButtonDelayMs);
    }

    const ctx = {
      runId,
      chatId: key,
      signal: entry.abortController.signal,
      attachPid: (pid) => this.attachPid(key, pid),
      detachPid: (pid) => this.detachPid(key, pid),
      touchOutput: () => this.touchOutput(key),
      setStopCardMessageId: (msgId) => {
        const clean = String(msgId || '').trim();
        if (clean) entry.stopCardMessageId = clean;
      },
      spawnChild: (command, args, opts) => this.spawnGuardedChild(key, command, args, opts),
    };

    try {
      const result = await taskFn(ctx);
      if (entry.state === RUN_STATES.RUNNING) {
        entry.state = RUN_STATES.FINISHED;
      }
      return result;
    } catch (err) {
      if (entry.state === RUN_STATES.RUNNING) {
        entry.state = RUN_STATES.FAILED;
        entry.reason = err?.message || String(err);
      }
      throw err;
    } finally {
      this._clearTimers(entry);
      if (entry.stopCardPromise) {
        await Promise.race([entry.stopCardPromise, waitMs(200)]).catch(() => {});
      }
      if (entry.pids.size > 0) {
        await this._killEntryPids(entry).catch(() => {});
        entry.pids.clear();
      }
      if (this._activeByChat.get(key) === entry) {
        this._activeByChat.delete(key);
      }
      if (this._activeByRunId.get(runId) === entry) {
        this._activeByRunId.delete(runId);
      }
      const settledCard =
        entry.stopButtonRevealed && entry.stopCardMessageId
          ? buildStopRunSettledCard({
              label: entry.label,
              state: entry.state,
              elapsedMs: this.now() - entry.startedAt,
              reason: entry.reason,
            })
          : null;
      const patchFn = typeof meta.patchCard === 'function' ? meta.patchCard : this.patchCard;
      if (settledCard && entry.stopCardMessageId && patchFn) {
        await Promise.resolve(patchFn(entry.stopCardMessageId, settledCard)).catch((patchErr) => {
          this.logger.warn('更新看门狗停止卡终态失败', {
            runId: entry.runId,
            messageId: entry.stopCardMessageId,
            error: redactSensitive(patchErr?.message || String(patchErr)),
          });
        });
      }
      const settledPayload = {
        ...this._snapshot(entry),
        settledCard,
      };
      if (typeof meta.onRunSettled === 'function') {
        await Promise.resolve(meta.onRunSettled(settledPayload)).catch(() => {});
      }
      if (this.onRunSettled) {
        await Promise.resolve(this.onRunSettled(settledPayload)).catch(() => {});
      }
    }
  }

  async stopChatRun(chatId, options = {}) {
    const key = String(chatId || '').trim();
    const entry = this._activeByChat.get(key);
    if (!entry) {
      return {
        stopped: false,
        alreadyIdle: true,
        chatId: key,
        killedPids: [],
      };
    }
    return this._stopEntry(entry, options.reason || '用户手动停止任务');
  }

  async stopRunById(runId, options = {}) {
    const entry = this._activeByRunId.get(String(runId || '').trim());
    if (!entry) {
      return {
        stopped: false,
        alreadyIdle: true,
        runId: String(runId || ''),
        killedPids: [],
      };
    }
    return this._stopEntry(entry, options.reason || '用户点击卡片停止任务');
  }

  async _stopEntry(entry, reason) {
    if (entry.stopPromise) {
      return entry.stopPromise;
    }

    entry.stopPromise = (async () => {
      entry.state = RUN_STATES.STOPPING;
      entry.reason = reason;
      this._clearTimers(entry);
      entry.abortController.abort(new Error(reason));

      const pids = Array.from(entry.pids);
      const killResults = await this._killEntryPids(entry);
      entry.pids.clear();
      entry.state = RUN_STATES.KILLED;

      if (this._activeByChat.get(entry.chatId) === entry) {
        this._activeByChat.delete(entry.chatId);
      }
      if (this._activeByRunId.get(entry.runId) === entry) {
        this._activeByRunId.delete(entry.runId);
      }

      this.logger.info('已强杀运行任务进程树并释放会话锁', {
        runId: entry.runId,
        chatId: entry.chatId,
        pids,
        reason,
      });

      return {
        stopped: true,
        alreadyIdle: false,
        runId: entry.runId,
        chatId: entry.chatId,
        killedPids: pids,
        killResults,
        reason,
      };
    })();

    return entry.stopPromise;
  }

  async stopAll(reason = '服务关闭清理全部运行任务') {
    const entries = Array.from(this._activeByChat.values());
    const results = await Promise.all(entries.map((entry) => this._stopEntry(entry, reason)));
    return results;
  }
}

export class FeishuWsHealthMonitor {
  constructor(options = {}) {
    this.checkIntervalMs = Math.max(50, Number(options.checkIntervalMs ?? 30_000));
    this.staleActivityMs = Math.max(100, Number(options.staleActivityMs ?? 5 * 60_000));
    this.clockJumpToleranceMs = Math.max(50, Number(options.clockJumpToleranceMs ?? 45_000));
    this.failureThreshold = Math.max(1, Number(options.failureThreshold ?? 2));
    this.minReconnectIntervalMs = Math.max(50, Number(options.minReconnectIntervalMs ?? 15_000));
    this.connectingTimeoutMs = Math.max(50, Number(options.connectingTimeoutMs ?? 30_000));
    this.sleepWakeDelayMs = Math.max(0, Number(options.sleepWakeDelayMs ?? 3_000));
    this.recoveryBackoffMs =
      Array.isArray(options.recoveryBackoffMs) && options.recoveryBackoffMs.length > 0
        ? options.recoveryBackoffMs.map((n) => Math.max(10, Number(n) || 5_000))
        : [5_000, 15_000, 30_000];
    this.sleep = typeof options.sleep === 'function' ? options.sleep : waitMs;
    this.getConnectionState =
      typeof options.getConnectionState === 'function' ? options.getConnectionState : () => '已连接';
    this.probeFn = typeof options.probeFn === 'function' ? options.probeFn : null;
    this.onRecover = typeof options.onRecover === 'function' ? options.onRecover : null;
    this.logger = options.logger || createNoopLogger();
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    const startTs = this.now();
    this.state = WS_HEALTH_STATES.HEALTHY;
    this.lastActivityAt = startTs;
    this.lastTickAt = startTs;
    this.lastProbeAt = 0;
    this.lastRecoveryAt = 0;
    this.consecutiveFailures = 0;
    this.recoveryCount = 0;
    this._connectingSince = 0;
    this._recoveryAttemptCount = 0;
    this.nextRetryAt = 0;
    this._timer = null;
    this._retryTimer = null;
    this._recovering = false;
  }

  _clearRetryTimer() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  }

  _scheduleRetryTimer(delayMs) {
    this._clearRetryTimer();
    if (!this._timer) return;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (this.state === WS_HEALTH_STATES.ZOMBIE && !this._recovering) {
        void this._triggerRecovery('zombie_backoff_retry', this.now(), { bypassCooldown: true });
      }
    }, Math.max(10, delayMs));
    if (typeof this._retryTimer.unref === 'function') {
      this._retryTimer.unref();
    }
  }

  markActivity(at = this.now()) {
    this.lastActivityAt = at;
    this._connectingSince = 0;
    if (this.state !== WS_HEALTH_STATES.RECOVERING) {
      this.state = WS_HEALTH_STATES.HEALTHY;
      this.consecutiveFailures = 0;
      this._recoveryAttemptCount = 0;
      this.nextRetryAt = 0;
      this._clearRetryTimer();
    }
  }

  getStatus() {
    return {
      state: this.state,
      lastActivityAt: this.lastActivityAt,
      lastProbeAt: this.lastProbeAt,
      lastRecoveryAt: this.lastRecoveryAt,
      consecutiveFailures: this.consecutiveFailures,
      recoveryCount: this.recoveryCount,
      recoveryAttemptCount: this._recoveryAttemptCount,
      nextRetryAt: this.nextRetryAt,
      recovering: this._recovering,
    };
  }

  async checkOnce(currentTime = this.now()) {
    const tickDelta = currentTime - this.lastTickAt;
    this.lastTickAt = currentTime;

    const sleepWakeDetected = tickDelta > this.checkIntervalMs + this.clockJumpToleranceMs;
    const rawConnState = String(this.getConnectionState() || '').toLowerCase();
    const isConnectingState =
      rawConnState.includes('连接中') ||
      rawConnState.includes('connecting') ||
      rawConnState.includes('reconnecting');

    let stuckConnecting = false;
    if (isConnectingState) {
      if (this._connectingSince <= 0) {
        this._connectingSince = currentTime;
      } else if (currentTime - this._connectingSince >= this.connectingTimeoutMs) {
        stuckConnecting = true;
      }
    } else {
      this._connectingSince = 0;
    }

    const disconnectedState =
      stuckConnecting ||
      rawConnState.includes('closed') ||
      rawConnState.includes('disconnect') ||
      rawConnState.includes('stopped') ||
      rawConnState.includes('已停止') ||
      rawConnState.includes('未连接');

    if (sleepWakeDetected) {
      this.state = WS_HEALTH_STATES.ZOMBIE;
      return this._triggerRecovery('sleep_wake_clock_jump', currentTime);
    }

    // Stay in ZOMBIE and follow 5s -> 15s -> 30s backoff until recovery genuinely succeeds.
    if (this.state === WS_HEALTH_STATES.ZOMBIE && this._recoveryAttemptCount > 0) {
      if (currentTime >= this.nextRetryAt) {
        return this._triggerRecovery('zombie_backoff_retry', currentTime, { bypassCooldown: true });
      }
      return {
        ok: false,
        recovered: false,
        skipped: true,
        reason: 'backoff_pending',
        nextRetryAt: this.nextRetryAt,
        state: this.state,
      };
    }

    if (disconnectedState) {
      this.consecutiveFailures += 1;
      this.state =
        this.consecutiveFailures >= this.failureThreshold
          ? WS_HEALTH_STATES.ZOMBIE
          : WS_HEALTH_STATES.SUSPECT;
      if (this.consecutiveFailures >= this.failureThreshold || stuckConnecting) {
        this.state = WS_HEALTH_STATES.ZOMBIE;
        const reason = stuckConnecting ? 'connecting_timeout' : `connection_state:${rawConnState}`;
        return this._triggerRecovery(reason, currentTime);
      }
      return { ok: false, recovered: false, state: this.state, reason: 'disconnected_suspect' };
    }

    if (isConnectingState) {
      return { ok: false, recovered: false, state: this.state, reason: 'connecting_grace' };
    }

    const inactiveMs = currentTime - this.lastActivityAt;
    if (this.probeFn && inactiveMs >= this.staleActivityMs) {
      this.lastProbeAt = currentTime;
      try {
        const probeOk = await this.probeFn();
        if (probeOk !== false) {
          this.consecutiveFailures = 0;
          this.state = WS_HEALTH_STATES.HEALTHY;
          this.lastActivityAt = currentTime;
          return { ok: true, recovered: false, state: this.state, probed: true };
        }
        this.consecutiveFailures += 1;
      } catch (err) {
        this.consecutiveFailures += 1;
        this.logger.warn('飞书长连接探活失败', {
          consecutiveFailures: this.consecutiveFailures,
          error: redactSensitive(err?.message || String(err)),
        });
      }

      if (this.consecutiveFailures >= this.failureThreshold) {
        this.state = WS_HEALTH_STATES.ZOMBIE;
        return this._triggerRecovery('probe_failed_threshold', currentTime);
      }
      this.state = WS_HEALTH_STATES.SUSPECT;
      return { ok: false, recovered: false, state: this.state, reason: 'probe_suspect' };
    }

    this.state = WS_HEALTH_STATES.HEALTHY;
    return { ok: true, recovered: false, state: this.state };
  }

  async _triggerRecovery(reason, currentTime, { bypassCooldown = false } = {}) {
    if (this._recovering) {
      return { ok: false, recovered: false, skipped: true, reason: 'recovery_in_progress', state: this.state };
    }
    if (
      !bypassCooldown &&
      this.lastRecoveryAt > 0 &&
      currentTime - this.lastRecoveryAt < this.minReconnectIntervalMs
    ) {
      return { ok: false, recovered: false, skipped: true, reason: 'cooldown_active', state: this.state };
    }

    this._recovering = true;
    this._clearRetryTimer();
    this.state = WS_HEALTH_STATES.RECOVERING;
    this.lastRecoveryAt = currentTime;

    try {
      if (reason === 'sleep_wake_clock_jump' && this.sleepWakeDelayMs > 0) {
        await this.sleep(this.sleepWakeDelayMs);
      }

      if (this.onRecover) {
        const outcome = await this.onRecover({
          reason,
          detectedAt: currentTime,
          attempt: this._recoveryAttemptCount + 1,
          status: this.getStatus(),
        });
        if (outcome === false || (outcome && typeof outcome === 'object' && outcome.ok === false)) {
          throw new Error('onRecover returned false');
        }
      }

      this.recoveryCount += 1;
      this.consecutiveFailures = 0;
      this._recoveryAttemptCount = 0;
      this.nextRetryAt = 0;
      this._connectingSince = 0;
      this.lastActivityAt = this.now();
      this.state = WS_HEALTH_STATES.HEALTHY;
      this.logger.info('飞书长连接僵尸态自愈完成', { reason, recoveryCount: this.recoveryCount });
      return { ok: true, recovered: true, reason, state: this.state };
    } catch (err) {
      this._recoveryAttemptCount += 1;
      const backoffIdx = Math.min(this._recoveryAttemptCount - 1, this.recoveryBackoffMs.length - 1);
      const nextRetryInMs = this.recoveryBackoffMs[backoffIdx];
      this.nextRetryAt = Math.max(currentTime, this.now()) + nextRetryInMs;
      this.state = WS_HEALTH_STATES.ZOMBIE;
      this._scheduleRetryTimer(nextRetryInMs);
      this.logger.error('飞书长连接自愈重连失败，保持 ZOMBIE 态按退避计划重试', {
        reason,
        attempt: this._recoveryAttemptCount,
        nextRetryInMs,
        error: redactSensitive(err?.message || String(err)),
      });
      return {
        ok: false,
        recovered: false,
        reason,
        attempt: this._recoveryAttemptCount,
        nextRetryInMs,
        nextRetryAt: this.nextRetryAt,
        error: err?.message || String(err),
        state: this.state,
      };
    } finally {
      this._recovering = false;
    }
  }

  start() {
    if (this._timer) return;
    this.lastTickAt = this.now();
    this._timer = setInterval(() => {
      void this.checkOnce();
    }, this.checkIntervalMs);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  stop() {
    this._clearRetryTimer();
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

export function createProcessWatchdogPlugin({
  watchdog,
  wsHealthMonitor = null,
  isUserAllowed = () => true,
  adminUserIds = [],
  ownerAccess = null,
} = {}) {
  const adminSet = new Set((Array.isArray(adminUserIds) ? adminUserIds : []).filter(Boolean));

  function canStop(operatorOpenId, activeRun) {
    const op = String(operatorOpenId || '').trim();
    if (!op) return false;
    const isDynamicAdmin =
      adminSet.has(op) ||
      Boolean(ownerAccess?.isCodeApprover?.(op)) ||
      Boolean(ownerAccess?.isOwner?.(op));
    if (!isDynamicAdmin && !isUserAllowed(op)) return false;
    if (!activeRun?.requesterOpenId) return true;
    return activeRun.requesterOpenId === op || isDynamicAdmin;
  }

  return {
    commands: {
      '/stop': async ({ chatId, senderOpenId }) => {
        const active = watchdog.getActiveRun(chatId);
        if (!active) {
          return { ok: true, text: '当前会话没有正在运行的任务，队列空闲。' };
        }
        if (!canStop(senderOpenId, active)) {
          return { ok: false, denied: true, text: '你无权中止他人发起的运行任务。' };
        }
        const res = await watchdog.stopChatRun(chatId, {
          reason: `用户 ${senderOpenId || 'unknown'} 发送 /stop 中止任务`,
        });
        return {
          ok: true,
          stopped: res.stopped,
          killedPids: res.killedPids,
          text: res.stopped
            ? `已强制中止当前任务并清理进程树（共 ${res.killedPids.length} 个进程），会话队列已释放。`
            : '当前会话已处于空闲状态。',
        };
      },
    },
    cardActions: {
      runtime_stop_run: async (act) => {
        const { runId, chatId } = act?.value || {};
        const targetChatId = chatId || act?.chatId || '';
        const active =
          (runId ? watchdog.listActiveRuns().find((r) => r.runId === runId) : null) ||
          (targetChatId ? watchdog.getActiveRun(targetChatId) : null);

        if (!active) {
          return {
            toast: { type: 'info', content: '该任务已结束或已被中止，无需重复操作' },
          };
        }
        if (!canStop(act?.operatorOpenId, active)) {
          return {
            toast: { type: 'warning', content: '无权中止他人发起的任务' },
          };
        }
        const res = runId
          ? await watchdog.stopRunById(runId, { reason: `用户 ${act.operatorOpenId} 点击卡片停止` })
          : await watchdog.stopChatRun(targetChatId, { reason: `用户 ${act.operatorOpenId} 点击卡片停止` });
        return {
          toast: {
            type: 'success',
            content: res.stopped ? '已强杀进程树并释放会话队列' : '任务已结束',
          },
          card: {
            type: 'raw',
            data: {
              schema: '2.0',
              config: { update_multi: true },
              header: {
                template: 'grey',
                title: { tag: 'plain_text', content: '任务已中止并释放队列' },
              },
              body: {
                direction: 'vertical',
                elements: [
                  {
                    tag: 'markdown',
                    content: `任务 **${active.label}** 已手动停止，关联进程树已清理，现在可以直接发送新消息。`,
                  },
                ],
              },
            },
          },
        };
      },
    },
    hooks: {
      onChildSpawn: (chatId, pid) => watchdog.attachPid(chatId, pid),
      onChildExit: (chatId, pid) => watchdog.detachPid(chatId, pid),
      onChildOutput: (chatId) => watchdog.touchOutput(chatId),
      onWsActivity: () => wsHealthMonitor?.markActivity(),
    },
  };
}
