import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentApp, CLIENT_METHODS, ClientApp } from '@agentclientprotocol/sdk';
import {
  FeishuWsHealthMonitor,
  ProcessWatchdog,
  WS_HEALTH_STATES,
  createProcessWatchdogPlugin,
  isProcessAlive,
  killProcessTreeSafe,
} from '../src/runtime-guards/process-watchdog.mjs';
import {
  PERMISSION_DECISIONS,
  PermissionGateServer,
  assessToolRisk,
  buildPermissionCard,
  createPermissionGatePlugin,
} from '../src/runtime-guards/permission-gate.mjs';
import {
  CronManager,
  LongTaskNotifier,
  NOTIFY_MODES,
  createCronManagerPlugin,
} from '../src/runtime-guards/cron-manager.mjs';
import {
  ReportScheduler,
  buildReportCronExpressions,
  formatSlotKey,
  getNextReportTime,
} from '../src/scheduler.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 4_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

test('ProcessWatchdog kills entire child + grandchild process tree and always releases session lock', async () => {
  const tmpDir = makeTempDir('feishu-watchdog-tree-');
  const grandchildPidFile = path.join(tmpDir, 'grandchild.pid');
  const watchdog = new ProcessWatchdog({
    idleTimeoutMs: 10_000,
    stopButtonDelayMs: 60_000,
    killGraceMs: 250,
  });

  const parentScript = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grand.pid), 'utf8');
    setInterval(() => {}, 1000);
  `;

  let parentPid = 0;
  let grandchildPid = 0;

  try {
    const runPromise = watchdog.withSessionLock(
      'oc_tree_chat',
      { label: '卡死孙进程测试', requesterOpenId: 'ou_owner' },
      async ({ spawnChild, signal }) => {
        const child = spawnChild(process.execPath, ['-e', parentScript], { stdio: 'ignore' });
        parentPid = child.pid;
        await new Promise((resolve) => {
          child.once('close', resolve);
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    );

    const ready = await waitFor(() => fs.existsSync(grandchildPidFile) && fs.readFileSync(grandchildPidFile, 'utf8').trim().length > 0);
    assert.equal(ready, true, 'grandchild process should start and write its PID');
    grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());

    assert.equal(isProcessAlive(parentPid), true);
    assert.equal(isProcessAlive(grandchildPid), true);
    assert.equal(watchdog.isChatBusy('oc_tree_chat'), true);

    const plugin = createProcessWatchdogPlugin({
      watchdog,
      isUserAllowed: (uid) => uid === 'ou_owner' || uid === 'ou_other',
    });

    const deniedStop = await plugin.commands['/stop']({ chatId: 'oc_tree_chat', senderOpenId: 'ou_other' });
    assert.equal(deniedStop.denied, true);
    assert.equal(watchdog.isChatBusy('oc_tree_chat'), true);

    const stopRes = await plugin.commands['/stop']({ chatId: 'oc_tree_chat', senderOpenId: 'ou_owner' });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    await runPromise;

    const allDead = await waitFor(() => !isProcessAlive(parentPid) && !isProcessAlive(grandchildPid), 3_000, 30);
    assert.equal(allDead, true, 'both parent and grandchild processes must be terminated');
    assert.equal(watchdog.isChatBusy('oc_tree_chat'), false);

    const followUp = await watchdog.withSessionLock('oc_tree_chat', { label: '解锁后新消息' }, async () => 'recovered');
    assert.equal(followUp, 'recovered');
  } finally {
    if (parentPid) await killProcessTreeSafe(parentPid, { graceMs: 100 });
    if (grandchildPid) await killProcessTreeSafe(grandchildPid, { graceMs: 100 });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProcessWatchdog idle timeout, error finally lock release, cross-chat isolation, and delayed stop button', async () => {
  const revealed = [];
  const timedOut = [];
  const watchdog = new ProcessWatchdog({
    idleTimeoutMs: 120,
    stopButtonDelayMs: 45,
    onStopButtonReady: (payload) => revealed.push(payload),
    onIdleTimeout: (payload) => timedOut.push(payload),
  });

  // Fast task completes before stop button delay -> no stop button noise
  const fast = await watchdog.withSessionLock('oc_fast', { label: '快问快答' }, async () => 'ok');
  assert.equal(fast, 'ok');
  assert.equal(revealed.length, 0);

  // Failing task always releases session lock in finally
  await assert.rejects(
    () =>
      watchdog.withSessionLock('oc_err', { label: '异常任务' }, async () => {
        throw new Error('simulated crash');
      }),
    /simulated crash/,
  );
  assert.equal(watchdog.isChatBusy('oc_err'), false);
  assert.equal(
    await watchdog.withSessionLock('oc_err', { label: '错误后立即恢复' }, async () => 'unlocked'),
    'unlocked',
  );

  // Idle timeout kills stalled run and unlocks chat, while another chat runs concurrently
  let releaseOther;
  const otherGate = new Promise((r) => {
    releaseOther = r;
  });

  const stalledRun = watchdog.withSessionLock(
    'oc_stall',
    { label: '卡死无输出任务' },
    async ({ signal }) => {
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      });
      return 'timed_out_exit';
    },
  );

  // Chat B must NOT be blocked by Chat A
  const chatBResult = await watchdog.withSessionLock('oc_parallel_b', { label: '独立会话B' }, async () => {
    releaseOther();
    return 'b_done';
  });
  await otherGate;
  assert.equal(chatBResult, 'b_done');

  // Same chat A rejects concurrent duplicate while busy
  await assert.rejects(
    () => watchdog.withSessionLock('oc_stall', { label: '同会话排队' }, async () => 'nope'),
    (err) => err.code === 'SESSION_BUSY',
  );

  const stalledOutcome = await stalledRun;
  assert.equal(stalledOutcome, 'timed_out_exit');
  assert.equal(revealed.length, 1);
  assert.equal(revealed[0].button.behaviors[0].value.action, 'runtime_stop_run');
  assert.equal(timedOut.length, 1);
  assert.equal(watchdog.isChatBusy('oc_stall'), false);
});

test('FeishuWsHealthMonitor detects zombie probes and sleep-wake clock jumps with recovery cooldown', async () => {
  let fakeNow = 1_000_000;
  let probePass = false;
  const recoveries = [];

  const monitor = new FeishuWsHealthMonitor({
    checkIntervalMs: 1_000,
    staleActivityMs: 2_000,
    clockJumpToleranceMs: 2_000,
    failureThreshold: 2,
    minReconnectIntervalMs: 15_000,
    now: () => fakeNow,
    getConnectionState: () => '已连接',
    probeFn: async () => probePass,
    onRecover: async (info) => {
      recoveries.push(info.reason);
    },
  });

  // Normal activity keeps healthy
  fakeNow += 1_000;
  const r1 = await monitor.checkOnce();
  assert.equal(r1.ok, true);
  assert.equal(monitor.state, WS_HEALTH_STATES.HEALTHY);

  // Stale + first probe failure -> suspect, no reconnect yet
  fakeNow += 1_500;
  const r2 = await monitor.checkOnce();
  assert.equal(r2.recovered, false);
  assert.equal(monitor.state, WS_HEALTH_STATES.SUSPECT);

  // Second consecutive failure -> zombie -> triggers recovery
  fakeNow += 1_000;
  const r3 = await monitor.checkOnce();
  assert.equal(r3.recovered, true);
  assert.deepEqual(recoveries, ['probe_failed_threshold']);
  assert.equal(monitor.state, WS_HEALTH_STATES.HEALTHY);

  // Sleep-wake clock jump (4s > 1s + 2s) within 15s cooldown is throttled
  fakeNow += 4_000;
  const r4 = await monitor.checkOnce();
  assert.equal(r4.skipped, true);
  assert.equal(r4.reason, 'cooldown_active');

  // Sleep-wake clock jump after cooldown (>15s since lastRecoveryAt) triggers immediate recovery
  fakeNow += 20_000;
  const r5 = await monitor.checkOnce();
  assert.equal(r5.recovered, true);
  assert.deepEqual(recoveries, ['probe_failed_threshold', 'sleep_wake_clock_jump']);
});

test('PermissionGateServer silently allows routine ops, guards high-risk ops, blocks unauthorized group clicks, avoids queue deadlock, and auto-denies on timeout', async () => {
  const tmpDir = makeTempDir('feishu-perm-gate-');
  const workDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(workDir, { recursive: true });
  const auditFilePath = path.join(tmpDir, 'permissions-audit.jsonl');

  const sentCards = [];
  const patchedCards = [];
  const timeoutKills = [];

  const gate = new PermissionGateServer({
    timeoutMs: 120,
    auditFilePath,
    isUserAllowed: (uid) => uid === 'ou_owner' || uid === 'ou_coworker' || uid === 'ou_admin',
    adminUserIds: ['ou_admin'],
    sendCard: async (chatId, card, entry) => {
      sentCards.push({ chatId, card, requestId: entry.requestId });
      return { data: { message_id: `om_${entry.requestId}` } };
    },
    patchCard: async (messageId, card) => {
      patchedCards.push({ messageId, card });
    },
    onTimeoutDeny: async (info) => {
      timeoutKills.push(info.requestId);
    },
  });

  try {
    // 1. Safe read / workspace edit passes silently without any card
    const safeRead = await gate.requestPermission({
      chatId: 'oc_group_1',
      requesterOpenId: 'ou_owner',
      toolName: 'read_file',
      filePath: path.join(workDir, 'src', 'app.mjs'),
      workDir,
    });
    assert.equal(safeRead.allowed, true);
    assert.equal(safeRead.silent, true);
    assert.equal(sentCards.length, 0);

    // 2. Risk detector catches destructive delete, dangerous git, and out-of-bounds paths
    assert.equal(assessToolRisk({ command: 'rm -rf ./build', workDir }).risk, 'high');
    assert.equal(assessToolRisk({ command: 'git push --force origin feat', workDir }).risk, 'high');
    assert.equal(assessToolRisk({ command: 'git reset --hard HEAD~1', workDir }).risk, 'high');
    assert.equal(
      assessToolRisk({ toolName: 'write_file', filePath: path.join(tmpDir, 'outside.txt'), workDir }).risk,
      'high',
    );
    assert.equal(assessToolRisk({ command: 'git status', workDir }).risk, 'safe');

    // 3. Simulate a busy single-lane execution queue: callback resolves out-of-band without deadlocking
    let queueOccupied = true;
    const pendingPromise = gate.requestPermission({
      chatId: 'oc_group_1',
      requesterOpenId: 'ou_owner',
      toolName: 'bash',
      command: 'git push --force origin fix-branch',
      workDir,
      timeoutMs: 3_000,
    });

    const cardSent = await waitFor(() => sentCards.length === 1);
    assert.equal(cardSent, true);
    const { requestId, card } = sentCards[0];
    const buttons = card.body.elements[1].columns.map((c) => c.elements[0].text.content);
    assert.deepEqual(buttons, ['本次允许', '本会话同类放行', '拒绝']);

    // Coworker in same group (even if in allowlist) cannot approve someone else's high-risk op
    const coworkerAttempt = gate.handleCardAction({
      operatorOpenId: 'ou_coworker',
      value: { action: 'perm_decide', requestId, decision: PERMISSION_DECISIONS.ALLOW_SESSION },
    });
    assert.equal(coworkerAttempt.ok, false);
    assert.equal(coworkerAttempt.denied, true);
    assert.equal(gate.getPendingCount(), 1);

    // Unlisted outsider is also rejected
    const strangerAttempt = gate.handleCardAction({
      operatorOpenId: 'ou_stranger',
      value: { action: 'perm_decide', requestId, decision: PERMISSION_DECISIONS.ALLOW_ONCE },
    });
    assert.equal(strangerAttempt.ok, false);
    assert.equal(strangerAttempt.denied, true);
    assert.equal(gate.getPendingCount(), 1);

    // Requester clicks "本会话同类放行" while execution queue is still occupied
    assert.equal(queueOccupied, true);
    const plugin = createPermissionGatePlugin({ gate });
    const approveResp = plugin.cardActions.perm_decide({
      operatorOpenId: 'ou_owner',
      value: { action: 'perm_decide', requestId, decision: PERMISSION_DECISIONS.ALLOW_SESSION },
    });
    assert.equal(approveResp.ok, true);
    assert.equal(approveResp.allowed, true);

    const decision = await pendingPromise;
    queueOccupied = false;
    assert.equal(decision.allowed, true);
    assert.equal(decision.decision, PERMISSION_DECISIONS.ALLOW_SESSION);

    // Duplicate click is idempotent
    const dupResp = gate.handleCardAction({
      operatorOpenId: 'ou_owner',
      value: { action: 'perm_decide', requestId, decision: PERMISSION_DECISIONS.DENY },
    });
    assert.equal(dupResp.alreadySettled, true);

    // Same session + same high-risk fingerprint auto-allows silently
    const secondForcePush = await gate.requestPermission({
      chatId: 'oc_group_1',
      requesterOpenId: 'ou_owner',
      toolName: 'bash',
      command: 'git push --force origin another-branch',
      workDir,
    });
    assert.equal(secondForcePush.allowed, true);
    assert.equal(secondForcePush.silent, true);
    assert.equal(sentCards.length, 1);

    // Different high-risk category (rm -rf) still requires fresh approval and auto-denies on timeout
    const timedOutDecision = await gate.requestPermission({
      chatId: 'oc_group_1',
      requesterOpenId: 'ou_owner',
      toolName: 'bash',
      command: 'rm -rf ./tmp-artifacts',
      workDir,
      timeoutMs: 90,
    });
    assert.equal(timedOutDecision.allowed, false);
    assert.equal(timedOutDecision.decision, PERMISSION_DECISIONS.TIMEOUT_DENY);
    assert.equal(timeoutKills.length, 1);
    assert.equal(patchedCards.length, 1);

    // Audit file captures unauthorized attempts and decisions
    const auditLines = fs
      .readFileSync(auditFilePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(auditLines.some((r) => r.event === 'unauthorized_attempt' && r.operatorOpenId === 'ou_coworker'), true);
    assert.equal(auditLines.some((r) => r.event === 'decision' && r.decision === PERMISSION_DECISIONS.TIMEOUT_DENY), true);
  } finally {
    await gate.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PermissionGateServer bridges @agentclientprotocol/sdk request_permission and authenticated local PreToolUse HTTP hook', async () => {
  const tmpDir = makeTempDir('feishu-acp-hook-');
  const workDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(workDir, { recursive: true });
  const cards = [];

  const gate = new PermissionGateServer({
    timeoutMs: 2_000,
    auditFilePath: path.join(tmpDir, 'audit.jsonl'),
    isUserAllowed: (uid) => uid === 'ou_owner',
    sendCard: async (chatId, card, entry) => {
      cards.push({ chatId, card, requestId: entry.requestId });
      return { data: { message_id: `om_${entry.requestId}` } };
    },
  });

  // 1. Real ACP SDK ClientApp <-> AgentApp roundtrip
  const clientApp = new ClientApp();
  gate.attachToAcpClientApp(clientApp, () => ({
    chatId: 'oc_acp_chat',
    requesterOpenId: 'ou_owner',
    workDir,
  }));
  const agentApp = new AgentApp();
  const conn = agentApp.connect(clientApp);

  try {
    // Safe ACP call auto-selects allow_once
    const safeAcpResp = await conn.client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: 'sess_1',
      toolCall: {
        toolCallId: 'tc_read_1',
        title: 'Read README',
        kind: 'read',
        locations: [{ path: path.join(workDir, 'README.md') }],
      },
      options: [
        { optionId: 'opt_allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt_reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(safeAcpResp.outcome, { outcome: 'selected', optionId: 'opt_allow_once' });
    assert.equal(cards.length, 0);

    // High-risk ACP call waits for Feishu card action and returns matched reject_once optionId
    const riskyAcpPromise = conn.client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: 'sess_1',
      toolCall: {
        toolCallId: 'tc_exec_1',
        title: 'Run shell command',
        kind: 'execute',
        rawInput: { command: 'rm -rf ./dist' },
      },
      options: [
        { optionId: 'opt_allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt_allow_always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'opt_reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });

    assert.equal(await waitFor(() => cards.length === 1), true);
    gate.handleCardAction({
      operatorOpenId: 'ou_owner',
      value: { action: 'perm_decide', requestId: cards[0].requestId, decision: PERMISSION_DECISIONS.DENY },
    });

    const riskyAcpResp = await riskyAcpPromise;
    assert.deepEqual(riskyAcpResp.outcome, { outcome: 'selected', optionId: 'opt_reject_once' });

    // 2. Real localhost PreToolUse HTTP hook server with Bearer auth
    const hookInfo = await gate.start();
    assert.equal(hookInfo.host, '127.0.0.1');
    assert.ok(hookInfo.port > 0);

    const unauthResp = await fetch(hookInfo.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'git status', workDir }),
    });
    assert.equal(unauthResp.status, 401);

    const hookPromise = fetch(hookInfo.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hookInfo.token}`,
      },
      body: JSON.stringify({
        chatId: 'oc_hook_chat',
        requesterOpenId: 'ou_owner',
        toolName: 'bash',
        command: 'git clean -fdx',
        workDir,
      }),
    });

    assert.equal(await waitFor(() => cards.length === 2), true);
    gate.handleCardAction({
      operatorOpenId: 'ou_owner',
      value: { action: 'perm_decide', requestId: cards[1].requestId, decision: PERMISSION_DECISIONS.ALLOW_ONCE },
    });

    const hookResp = await hookPromise;
    assert.equal(hookResp.status, 200);
    const hookJson = await hookResp.json();
    assert.equal(hookJson.decision, 'allow');
    assert.equal(hookJson.allowed, true);
  } finally {
    conn.close();
    await gate.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CronManager persists jobs, stays silent on ok, pushes card on anomaly, prevents re-entry, recovers misfires, and notifies on >45s long tasks', async () => {
  const tmpDir = makeTempDir('feishu-cron-mgr-');
  const storeFilePath = path.join(tmpDir, 'cron-jobs.json');
  const sentCards = [];

  let nextResult = { status: 'ok', summary: '一切正常' };
  let slowBlocker = null;
  let releaseSlow = null;
  let execCount = 0;

  const manager1 = new CronManager({
    storeFilePath,
    sendCard: async (chatId, card) => {
      sentCards.push({ chatId, card });
    },
    executor: async (job, meta) => {
      execCount += 1;
      if (slowBlocker) {
        await slowBlocker;
      }
      return { ...nextResult, trigger: meta.trigger };
    },
  });

  try {
    const job = manager1.addJob({
      id: 'health_check',
      name: '线上错误日志巡检',
      expression: '*/5 * * * *',
      chatId: 'oc_ops',
      creatorOpenId: 'ou_owner',
      notifyMode: NOTIFY_MODES.ANOMALY_ONLY,
    });
    assert.ok(job.nextRun);
    assert.equal(fs.existsSync(storeFilePath), true);

    // 1. Healthy run stays silent
    const okRun = await manager1.runJobNow('health_check');
    assert.equal(okRun.ok, true);
    assert.equal(okRun.notified, false);
    assert.equal(sentCards.length, 0);

    // 2. Anomaly pushes alert card
    nextResult = { status: 'anomaly', summary: '发现 3 条 500 报错', details: 'POST /api/pay 500' };
    const anomalyRun = await manager1.runJobNow('health_check');
    assert.equal(anomalyRun.notified, true);
    assert.equal(sentCards.length, 1);
    assert.match(sentCards[0].card.header.title.content, /异常/);

    // 3. Concurrent slow run is protected against overlap and coalesces missed run
    nextResult = { status: 'ok', summary: '慢任务完成' };
    slowBlocker = new Promise((r) => {
      releaseSlow = r;
    });
    const slowP1 = manager1.runJobNow('health_check');
    const overlapped = await manager1.runJobNow('health_check');
    assert.equal(overlapped.skipped, true);
    assert.equal(overlapped.reason, 'already_running');

    slowBlocker = null;
    releaseSlow();
    await slowP1;
    // Coalesced missed run executes once right after slow task finishes
    assert.equal(await waitFor(() => execCount >= 4, 2_000, 20), true);

    // 4. Pause/resume via plugin card action with auth check
    const plugin = createCronManagerPlugin({
      cronManager: manager1,
      isUserAllowed: (uid) => uid === 'ou_owner' || uid === 'ou_other',
    });
    const unauthorizedToggle = plugin.cardActions.cron_toggle({
      operatorOpenId: 'ou_other',
      value: { jobId: 'health_check' },
    });
    assert.match(unauthorizedToggle.toast.content, /无权/);

    const paused = plugin.cardActions.cron_toggle({
      operatorOpenId: 'ou_owner',
      value: { jobId: 'health_check' },
    });
    assert.match(paused.toast.content, /已暂停/);
    assert.equal(manager1.getJob('health_check').enabled, false);
    manager1.resumeJob('health_check');
    manager1.stop();

    // 5. Persistence & misfire recovery across restart
    const persisted = JSON.parse(fs.readFileSync(storeFilePath, 'utf8'));
    const fixedNow = new Date(2026, 10, 25, 10, 7, 0);
    // Simulate lastRunAt at 09:59 while a 10:05 scheduled slot was missed 2 minutes ago (within 10m grace)
    persisted.jobs[0].lastRunAt = new Date(2026, 10, 25, 9, 59, 0).toISOString();
    fs.writeFileSync(storeFilePath, JSON.stringify(persisted, null, 2), 'utf8');

    const recoveredTriggers = [];
    const manager2 = new CronManager({
      storeFilePath,
      now: () => fixedNow.getTime(),
      executor: async (j, meta) => {
        recoveredTriggers.push({ id: j.id, trigger: meta.trigger });
        return { status: 'ok', summary: '补跑成功' };
      },
    });
    const recovered = await manager2.start({ recoverMisfires: true });
    assert.equal(recovered.length, 1);
    assert.deepEqual(recoveredTriggers, [{ id: 'health_check', trigger: 'misfire_recovery' }]);
    manager2.stop();

    // 6. Long task completion notifier (>45s threshold)
    const longCards = [];
    let clock = 10_000;
    const notifier = new LongTaskNotifier({
      thresholdMs: 45_000,
      now: () => clock,
      sendCard: async (chatId, card) => longCards.push({ chatId, card }),
    });

    await notifier.track({ chatId: 'oc_chat', taskLabel: '快速问答' }, async () => {
      clock += 12_000;
      return 'fast';
    });
    assert.equal(longCards.length, 0);

    await notifier.track(
      { chatId: 'oc_group', chatType: 'group', requesterOpenId: 'ou_owner', taskLabel: '全仓重构' },
      async () => {
        clock += 52_000;
        return { summary: '已完成 12 个文件重构并全部通过测试' };
      },
    );
    assert.equal(longCards.length, 1);
    assert.match(longCards[0].card.header.title.content, /52 秒/);
    assert.match(longCards[0].card.body.elements[0].content, /<at id=ou_owner><\/at>/);
  } finally {
    manager1.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Upgraded ReportScheduler uses croner, stays backward-compatible, and manages lifecycle cleanly', async () => {
  assert.deepEqual(buildReportCronExpressions('18:00, 9:05', '1,2,3,4,5'), [
    '5 9 * * 1,2,3,4,5',
    '0 18 * * 1,2,3,4,5',
  ]);

  const fridayLate = new Date(2026, 10, 27, 19, 0, 0);
  const next = getNextReportTime(fridayLate, '10:00,18:00', '1,2,3,4,5');
  assert.ok(next);
  assert.equal(formatSlotKey(next), '2026-11-30 10:00');

  let polled = 0;
  const scheduler = new ReportScheduler({
    reportTimes: '10:00,18:00',
    reportWeekdays: '1,2,3,4,5',
    bitablePollMinutes: 5,
    pollBitableOnStart: false,
    onBitablePoll: async () => {
      polled += 1;
    },
  });

  scheduler.start();
  const status = scheduler.getStatus(fridayLate);
  assert.equal(status.engine, 'croner');
  assert.equal(status.reportJobCount, 2);
  assert.equal(status.bitablePollActive, true);
  assert.equal(status.nextReportRun, '2026-11-30 10:00');

  assert.equal(await scheduler.pollBitableOnce(), true);
  assert.equal(polled, 1);
  scheduler.stop();
  assert.equal(scheduler.getStatus(fridayLate).reportJobCount, 0);
  assert.equal(scheduler.getStatus(fridayLate).bitablePollActive, false);
});
