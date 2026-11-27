import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgyRunner } from '../src/agy-runner.mjs';
import { createBitableSync } from '../src/bitable.mjs';
import { createBitableFeedbackPoller, createSubmitFeedbackHandler } from '../src/feedback/bitable-poller.mjs';
import { FeishuBridge } from '../src/feishu.mjs';
import { decodeZipEntryName, unpackArchiveFile } from '../src/media/archive-unpacker.mjs';
import { buildVoiceUnavailableNotice } from '../src/media/voice-asr.mjs';
import { PermissionGateServer } from '../src/runtime-guards/permission-gate.mjs';
import {
  FeishuWsHealthMonitor,
  ProcessWatchdog,
  WS_HEALTH_STATES,
} from '../src/runtime-guards/process-watchdog.mjs';
import { runStorageGarbageCollection } from '../src/scheduler.mjs';
import { BotStore } from '../src/store.mjs';
import {
  buildToolTraceCollapsiblePanel,
  createStreamingReplySession,
  filterHumanReadableStreamDelta,
} from '../src/streaming/cardkit-streamer.mjs';
import {
  FEISHU_CARD_HARD_MAX_BYTES,
  buildChunkedFeishuCards,
} from '../src/streaming/markdown-card-chunker.mjs';
import { resolveDefaultWorkspaceRoots } from '../src/workspace/repo-discovery.mjs';

function makeTempDir(prefix = 'redteam-fixes-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeClock() {
  let now = 1000;
  let seq = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = seq++;
      timers.set(id, { id, fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advanceBy(ms) {
      now += ms;
      for (const item of Array.from(timers.values()).sort((a, b) => a.at - b.at)) {
        if (item.at <= now && timers.has(item.id)) {
          timers.delete(item.id);
          await item.fn();
        }
      }
    },
  };
}

function buildMinimalStoreZip(entries) {
  // Build a raw uncompressed ZIP archive with explicit filename bytes and general-purpose flag = 0 (non-UTF-8)
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.nameBytes);
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const flags = entry.utf8Flag ? 0x0800 : 0x0000;
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(0, 8); // store
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// ============================================================================
// P0-5 + P2-3: pushDelta filtering, suffixElements forwarding, 29KB hard cap
// ============================================================================

test('P0-5: CardKitStreamingSession.pushDelta filters JSONL machine lines, never throws, and finalize forwards suffixElements', async () => {
  const clock = createFakeClock();
  const updatedCards = [];
  const streamedContents = [];

  const mockClient = {
    cardkit: {
      v1: {
        card: {
          async create() {
            return { code: 0, data: { card_id: 'ck_001' } };
          },
          async settings() {
            return { code: 0 };
          },
          async update(req) {
            updatedCards.push(JSON.parse(req.data.card.data));
            return { code: 0 };
          },
        },
        cardElement: {
          async content(req) {
            streamedContents.push(req.data.content);
            return { code: 0 };
          },
          async update() {
            return { code: 0 };
          },
        },
      },
    },
    im: {
      v1: {
        message: {
          async reply() {
            return { code: 0, data: { message_id: 'om_stream_1' } };
          },
          async create() {
            return { code: 0, data: { message_id: 'om_stream_extra' } };
          },
          async patch() {
            return { code: 0 };
          },
        },
      },
    },
  };

  const session = createStreamingReplySession({
    client: mockClient,
    chatId: 'oc_1',
    replyToMessageId: 'om_u1',
    title: '流式回复',
    clock,
  });

  // Raw JSON/JSONL lines must be filtered out completely
  assert.equal(filterHumanReadableStreamDelta('{"type":"thread.started","thread_id":"t1"}\n'), '');
  await session.pushDelta('{"type":"thread.started","thread_id":"t1"}\n');
  await session.pushDelta('{"type":"item.completed","item":{"id":"1"}}\n你好，这是正文第一句。');
  await clock.advanceBy(200);

  assert.equal(session.accumulatedText, '你好，这是正文第一句。');
  assert.ok(streamedContents.every((c) => !c.includes('"type"')));

  const suffixBtn = {
    tag: 'markdown',
    content: '上下文已占 75%，点此一键压缩。',
  };
  await session.finalize('最终答复正文。', { suffixElements: [suffixBtn] });

  assert.equal(updatedCards.length, 1);
  const finalElements = updatedCards[0].body.elements;
  assert.ok(finalElements.some((el) => el.content?.includes('上下文已占 75%')));

  // pushDelta on a broken client must never throw uncaught error
  const brokenSession = createStreamingReplySession({
    client: {
      im: {
        v1: {
          message: {
            async create() {
              throw new Error('network boom');
            },
          },
        },
      },
    },
    chatId: 'oc_broken',
    clock,
  });
  await assert.doesNotReject(() => brokenSession.pushDelta('正常文本'));
});

test('P2-3: tool trace caps at 20 visible steps and buildChunkedFeishuCards keeps every card <= 29KB', () => {
  const steps = Array.from({ length: 35 }, (_, idx) => ({
    id: `s_${idx + 1}`,
    name: 'read_file',
    detail: `src/module_${idx + 1}/service_handler_implementation.mjs`,
    status: 'done',
    durationMs: 120 + idx,
  }));

  const tracePanel = buildToolTraceCollapsiblePanel(steps);
  const traceText = tracePanel.elements[0].content;
  assert.match(traceText, /已合并较早的 15 个步骤/);
  assert.match(traceText, /35\. \*\*read_file\*\*/);
  assert.doesNotMatch(traceText, /^1\. \*\*read_file\*\*/m);

  // Build heavy Chinese markdown near 28KB + large prefix + suffix
  const heavyMarkdown = Array.from(
    { length: 40 },
    (_, i) => `### 第 ${i + 1} 节排查结果\n\n${'中文排障分析详细内容记录与代码路径核对说明，确保多字节字符不会突破飞书卡片体积限制。'.repeat(8)}`,
  ).join('\n\n');

  const suffixElements = [
    {
      tag: 'markdown',
      content: '上下文占用已达 75%，建议及时压缩上下文以保持对话流畅。'.repeat(6),
    },
  ];

  const built = buildChunkedFeishuCards(heavyMarkdown, {
    title: '深度排查报告',
    prefixElements: [tracePanel],
    suffixElements,
  });

  assert.ok(built.cards.length >= 2);
  for (const card of built.cards) {
    const bytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
    assert.ok(bytes <= FEISHU_CARD_HARD_MAX_BYTES, `card exceeded 29KB limit: ${bytes} bytes`);
  }

  // Last card retains suffixElements
  const lastCardJson = JSON.stringify(built.cards[built.cards.length - 1]);
  assert.match(lastCardJson, /上下文占用已达 75%/);
});

// ============================================================================
// P0-6: FeishuBridge rollback/reconnect/permission-cache & Watchdog backoff
// ============================================================================

test('P0-6: FeishuBridge validates fetchBotInfo code===0, rolls back failed start, creates fresh WSClient on reconnect, and caches 99991672 degradation', async () => {
  const tmpDir = makeTempDir('feishu-p06-');
  try {
    let botInfoResp = { code: 99991663, msg: 'invalid token' };
    let wsCreatedCount = 0;
    let shouldFailFirstStart = true;
    const createdWsInstances = [];
    let reactionCalls = 0;
    let cardKitCalls = 0;
    const sentFallbackCards = [];

    const mockClient = {
      async request() {
        return botInfoResp;
      },
      cardkit: {
        v1: {
          card: {
            async create() {
              cardKitCalls += 1;
              return { code: 99991672, msg: 'no cardkit scope' };
            },
          },
        },
      },
      im: {
        v1: {
          messageReaction: {
            async create() {
              reactionCalls += 1;
              return { code: 99991672, msg: 'no reaction scope' };
            },
          },
          message: {
            async create(req) {
              sentFallbackCards.push(req);
              return { code: 0, data: { message_id: `om_fb_${sentFallbackCards.length}` } };
            },
          },
        },
      },
    };

    const bridge = new FeishuBridge(
      { feishuAppId: 'cli_test', feishuAppSecret: 'sec_test', dataDir: tmpDir },
      {
        client: mockClient,
        wsClientFactory: () => {
          wsCreatedCount += 1;
          const id = wsCreatedCount;
          const inst = {
            id,
            closed: false,
            async start() {
              if (shouldFailFirstStart) {
                shouldFailFirstStart = false;
                throw new Error('wifi offline');
              }
            },
            close() {
              this.closed = true;
            },
          };
          createdWsInstances.push(inst);
          return inst;
        },
      },
    );

    // Non-zero code returns false; throwOnError throws
    assert.equal(await bridge.fetchBotInfo(), false);
    await assert.rejects(() => bridge.fetchBotInfo({ throwOnError: true }));

    botInfoResp = { code: 0, bot: { open_id: 'ou_bot_ok', app_name: '测试助手' } };
    assert.equal(await bridge.fetchBotInfo(), true);

    // Failed start rolls back _started & connectionState
    await assert.rejects(() => bridge.start(), /wifi offline/);
    assert.equal(bridge._started, false);
    assert.equal(bridge.getConnectionState(), '未连接');

    // reconnect() constructs a brand new WSClient and connects cleanly
    await bridge.reconnect();
    assert.equal(wsCreatedCount, 2);
    assert.equal(createdWsInstances[0].closed, true);
    assert.equal(bridge._started, true);
    assert.equal(bridge.getConnectionState(), '已连接');

    // Permission denied 99991672 degrades & caches for reactions and cardkit
    assert.equal(await bridge.addMessageReaction('om_1', 'Typing'), '');
    assert.equal(bridge.isReactionsDegraded(), true);
    assert.equal(await bridge.addMessageReaction('om_2', 'Typing'), '');
    assert.equal(reactionCalls, 1);

    const fallbackCard = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'ok' }] } };
    await bridge.sendCardKitOrFallback('oc_1', fallbackCard);
    assert.equal(bridge.isCardKitDegraded(), true);
    assert.equal(cardKitCalls, 1);
    assert.equal(sentFallbackCards.length, 1);

    // Second call skips cardkit directly via cached flag
    await bridge.sendCardKitOrFallback('oc_1', fallbackCard);
    assert.equal(cardKitCalls, 1);
    assert.equal(sentFallbackCards.length, 2);

    // CardKitStreamingSession also honors cached client degradation
    const clock = createFakeClock();
    const streamSession = createStreamingReplySession({
      client: mockClient,
      chatId: 'oc_1',
      clock,
    });
    await streamSession.pushDelta('hello');
    assert.equal(cardKitCalls, 1);
    assert.equal(streamSession.transport, 'im_patch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-6: FeishuWsHealthMonitor treats >30s connecting as disconnected, delays 3s on sleep-wake, and retries ZOMBIE with 5s->15s->30s backoff', async () => {
  let fakeNow = 10_000;
  let connState = '连接中';
  const sleepDelays = [];
  const recoverCalls = [];
  let recoverBehavior = 'throw';

  const monitor = new FeishuWsHealthMonitor({
    checkIntervalMs: 5_000,
    staleActivityMs: 60_000,
    clockJumpToleranceMs: 45_000,
    connectingTimeoutMs: 30_000,
    sleepWakeDelayMs: 3_000,
    minReconnectIntervalMs: 1_000,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    getConnectionState: () => connState,
    onRecover: async (info) => {
      recoverCalls.push(info.reason);
      if (recoverBehavior === 'throw') throw new Error('still offline');
      if (recoverBehavior === 'false') return false;
      connState = '已连接';
      return true;
    },
  });

  // Stuck in '连接中' for < 30s -> grace period
  fakeNow += 10_000;
  const g1 = await monitor.checkOnce();
  assert.equal(g1.reason, 'connecting_grace');
  assert.equal(recoverCalls.length, 0);

  // Exceeds 30s stuck connecting -> triggers recovery, fails -> ZOMBIE with 5s backoff
  fakeNow += 31_000;
  const r1 = await monitor.checkOnce();
  assert.equal(r1.recovered, false);
  assert.equal(monitor.state, WS_HEALTH_STATES.ZOMBIE);
  assert.equal(r1.nextRetryInMs, 5_000);

  // Next tick before 5s backoff expires -> stays ZOMBIE (never whitewashed to HEALTHY)
  fakeNow += 2_000;
  const rPending = await monitor.checkOnce();
  assert.equal(rPending.reason, 'backoff_pending');
  assert.equal(monitor.state, WS_HEALTH_STATES.ZOMBIE);

  // After 5s -> attempt 2 returns false -> ZOMBIE with 15s backoff
  recoverBehavior = 'false';
  fakeNow += 4_000;
  const r2 = await monitor.checkOnce();
  assert.equal(r2.recovered, false);
  assert.equal(monitor.state, WS_HEALTH_STATES.ZOMBIE);
  assert.equal(r2.nextRetryInMs, 15_000);

  // After 15s -> attempt 3 throws -> ZOMBIE with 30s backoff
  recoverBehavior = 'throw';
  fakeNow += 16_000;
  const r3 = await monitor.checkOnce();
  assert.equal(r3.recovered, false);
  assert.equal(monitor.state, WS_HEALTH_STATES.ZOMBIE);
  assert.equal(r3.nextRetryInMs, 30_000);

  // After 30s -> succeeds -> returns to HEALTHY
  recoverBehavior = 'ok';
  fakeNow += 31_000;
  const r4 = await monitor.checkOnce();
  assert.equal(r4.recovered, true);
  assert.equal(monitor.state, WS_HEALTH_STATES.HEALTHY);

  // Sleep-wake clock jump waits 3000ms before calling onRecover
  fakeNow += 60_000;
  const rWake = await monitor.checkOnce();
  assert.equal(rWake.recovered, true);
  assert.deepEqual(sleepDelays, [3_000]);
  assert.equal(recoverCalls[recoverCalls.length - 1], 'sleep_wake_clock_jump');
});

// ============================================================================
// P1-7 + P1-9 + P1-6: Dual-lane queue, cancel eviction, watchdog stop card, NO_PROXY
// ============================================================================

test('P1-7: AgyRunner isolates fast read-only chat from blocked heavy lane, serializes writes per dir, and evicts cancelled queued runs', async () => {
  const tmpDir = makeTempDir('runner-p17-');
  try {
    let releaseHeavy;
    const heavyGate = new Promise((resolve) => {
      releaseHeavy = resolve;
    });
    const events = [];

    const runner = new AgyRunner(
      { dataDir: tmpDir, defaultWorkDir: tmpDir, maxQueueLength: 10 },
      {
        fastLaneConcurrency: 2,
        heavyLaneConcurrency: 2,
        runHarnessTask: async ({ mode, prompt }) => {
          events.push(`start:${mode}:${prompt.slice(-8)}`);
          if (prompt.includes('HEAVY_BLOCK')) {
            await heavyGate;
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          events.push(`end:${mode}:${prompt.slice(-8)}`);
          return { ok: true, text: `done:${prompt.slice(-8)}` };
        },
      },
    );

    // 1. Start a blocking write task on heavy lane
    const heavyPromise = runner.chat({
      prompt: 'HEAVY_BLOCK',
      repoPath: tmpDir,
      allowEdits: true,
      chatId: 'oc_group',
      runId: 'run_heavy_1',
    });

    // Wait briefly for heavy task to start
    await new Promise((r) => setTimeout(r, 10));

    // 2. While heavy lane is blocked, 2 read-only fast chats complete immediately without waiting!
    const [fast1, fast2] = await Promise.all([
      runner.chat({ prompt: 'FAST_ONE', repoPath: tmpDir, allowEdits: false, chatId: 'oc_group', runId: 'run_f1' }),
      runner.chat({ prompt: 'FAST_TWO', repoPath: tmpDir, allowEdits: false, chatId: 'oc_group', runId: 'run_f2' }),
    ]);
    assert.equal(fast1.ok, true);
    assert.equal(fast2.ok, true);

    // 3. Same-directory second write task queues behind heavy_1 (serialized per repoPath even with heavyLaneConcurrency=2)
    let cancelledTaskExecuted = false;
    const queuedWritePromise = runner.enqueue(
      '写入排队任务',
      async () => {
        cancelledTaskExecuted = true;
        return 'should-not-run';
      },
      {
        lane: 'heavy',
        runId: 'run_cancel_me',
        chatId: 'oc_group',
        senderOpenId: 'ou_li',
        repoPath: tmpDir,
      },
    );

    assert.equal(runner.getQueuePosition('run_cancel_me'), 1);

    // Cancel queued task by runId: immediately evicts and rejects with AbortError
    const cancelRes = await runner.cancelChat('oc_group', { runId: 'run_cancel_me' });
    assert.equal(cancelRes.cancelledQueuedCount, 1);
    assert.equal(runner.getQueuePosition('run_cancel_me'), 0);
    await assert.rejects(() => queuedWritePromise, (err) => err.aborted === true && err.code === 'ABORT_ERR');

    // 4. Another queued task whose isCancelled() flips true before dequeue must NOT execute taskFn
    let flagCancelled = false;
    let flagTaskExecuted = false;
    const flagQueuedPromise = runner.enqueue(
      '标志取消任务',
      async () => {
        flagTaskExecuted = true;
        return 'nope';
      },
      {
        lane: 'heavy',
        runId: 'run_flag_cancel',
        chatId: 'oc_group',
        repoPath: tmpDir,
        isCancelled: () => flagCancelled,
      },
    );
    flagCancelled = true;

    releaseHeavy();
    await heavyPromise;
    await assert.rejects(() => flagQueuedPromise, (err) => err.aborted === true);
    assert.equal(cancelledTaskExecuted, false);
    assert.equal(flagTaskExecuted, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-9 + P1-6: ProcessWatchdog supports suppressStopCard and updates stopCardMessageId on settle; PermissionGate bypasses proxy for 127.0.0.1', async () => {
  const stopCardsSent = [];
  const patchedCards = [];
  const settledEvents = [];

  const watchdog = new ProcessWatchdog({
    stopButtonDelayMs: 25,
    onStopButtonReady: async (payload) => {
      stopCardsSent.push(payload);
      return { data: { message_id: 'om_stop_card_99' } };
    },
    patchCard: async (messageId, card) => {
      patchedCards.push({ messageId, card });
    },
    onRunSettled: async (info) => {
      settledEvents.push(info);
    },
  });

  // 1. suppressStopCard: true prevents duplicate 10s stop card completely
  await watchdog.withSessionLock('oc_suppressed', { label: '带进度卡对话', suppressStopCard: true }, async () => {
    await new Promise((r) => setTimeout(r, 60));
    return 'ok';
  });
  assert.equal(stopCardsSent.length, 0);
  assert.equal(patchedCards.length, 0);

  // 2. When independent stop card IS sent, settling patches it in-place to 「已完成」
  await watchdog.withSessionLock('oc_bg', { label: '后台分析任务' }, async () => {
    await new Promise((r) => setTimeout(r, 60));
    return 'done';
  });
  assert.equal(stopCardsSent.length, 1);
  assert.equal(patchedCards.length, 1);
  assert.equal(patchedCards[0].messageId, 'om_stop_card_99');
  assert.match(patchedCards[0].card.header.title.content, /任务已完成/);
  assert.equal(settledEvents[settledEvents.length - 1].stopCardMessageId, 'om_stop_card_99');

  // 3. PermissionGateServer.getHookEnv() forces NO_PROXY / no_proxy for 127.0.0.1
  const gate = new PermissionGateServer();
  const hookEnv = gate.getHookEnv({ HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'internal.corp' });
  assert.ok(hookEnv.NO_PROXY.includes('127.0.0.1'));
  assert.ok(hookEnv.NO_PROXY.includes('localhost'));
  assert.ok(hookEnv.NO_PROXY.includes('::1'));
  assert.ok(hookEnv.NO_PROXY.includes('internal.corp'));
  assert.equal(hookEnv.no_proxy, hookEnv.NO_PROXY);
});

// ============================================================================
// P1-11: Bitable adaptive column filtering & dual status compatibility
// ============================================================================

test('P1-11: Bitable caches appTableField.list, filters missing extension columns, and polls both 待分析 and 已确认待修', async () => {
  const tmpDir = makeTempDir('bitable-p11-');
  try {
    const store = new BotStore({ dataDir: tmpDir });
    let fieldListCalls = 0;
    const records = new Map([
      [
        'rec_pending_1',
        {
          record_id: 'rec_pending_1',
          fields: {
            标题: '导出按钮无反应',
            问题描述: '点击导出 Excel 没有下载',
            状态: '待分析',
            反馈人: '王明',
          },
        },
      ],
      [
        'rec_ready_2',
        {
          record_id: 'rec_ready_2',
          fields: {
            标题: '审批页白屏',
            问题描述: '切换到审批记录页签后白屏',
            状态: '已确认待修',
            反馈人: '赵云',
          },
        },
      ],
    ]);
    const writtenPayloads = [];

    // Minimal schema following BITABLE_SCHEMA_GUIDE (lacks the 10 extension columns!)
    const allowedCols = new Set([
      'Bug 编号',
      '标题',
      '问题描述',
      '状态',
      '反馈人',
      '严重程度',
      '根因摘要',
      '修改方案',
      '涉及文件',
      '修复分支',
      '更新时间',
    ]);

    const mockClient = {
      bitable: {
        v1: {
          appTableField: {
            async list() {
              fieldListCalls += 1;
              return {
                code: 0,
                data: {
                  has_more: false,
                  items: Array.from(allowedCols).map((name) =>
                    name === '状态'
                      ? {
                          field_name: name,
                          property: {
                            options: ['待分析', '排队中', '分析中', '待审批', '修改中', '已修复', '失败'].map((n) => ({
                              name: n,
                            })),
                          },
                        }
                      : { field_name: name },
                  ),
                },
              };
            },
          },
          appTableRecord: {
            async list({ params }) {
              const m = String(params?.filter || '').match(/="([^"]+)"/);
              const target = m ? m[1] : '';
              const items = Array.from(records.values()).filter((r) => !target || r.fields['状态'] === target);
              return { code: 0, data: { items, has_more: false } };
            },
            async create({ data }) {
              for (const k of Object.keys(data.fields)) {
                if (!allowedCols.has(k)) {
                  return { code: 1254045, msg: `FieldNameNotFound: ${k}` };
                }
              }
              writtenPayloads.push(data.fields);
              const id = `rec_new_${writtenPayloads.length}`;
              records.set(id, { record_id: id, fields: { ...data.fields } });
              return { code: 0, data: { record: { record_id: id } } };
            },
            async update({ path: p, data }) {
              for (const k of Object.keys(data.fields)) {
                if (!allowedCols.has(k)) {
                  return { code: 1254045, msg: `FieldNameNotFound: ${k}` };
                }
              }
              writtenPayloads.push(data.fields);
              const prev = records.get(p.record_id) || { record_id: p.record_id, fields: {} };
              records.set(p.record_id, { record_id: p.record_id, fields: { ...prev.fields, ...data.fields } });
              return { code: 0, data: { record: { record_id: p.record_id } } };
            },
          },
        },
      },
    };

    const sync = createBitableSync({
      client: mockClient,
      appToken: 'app_1',
      tableId: 'tbl_1',
    });

    // submit_feedback writes 10 extension columns, all nonexistent columns are filtered out cleanly!
    const submitHandler = createSubmitFeedbackHandler({ bitableSync: sync, store });
    const submitRes = await submitHandler({
      title: '筛选日期报错',
      description: '选择上个月日期范围后页面提示 500 错误',
      reporterName: '陈静',
      reporterRole: 'HRBP',
      department: '人力部',
      module: '考勤',
      pageRoute: '/attendance/list',
    });
    assert.equal(submitRes.ok, true);
    assert.equal(submitRes.bitableSynced, true);
    assert.equal(fieldListCalls, 1);
    assert.equal(writtenPayloads[0]['员工角色'], undefined);
    assert.equal(writtenPayloads[0]['所属部门'], undefined);
    assert.equal(writtenPayloads[0]['状态'], '待分析'); // mapped to existing table option

    // Poller picks up BOTH '已确认待修' and '待分析' records and updates without FieldNameNotFound
    const poller = createBitableFeedbackPoller({
      bitableSync: sync,
      store,
      loadHarness: false,
    });
    const pollRes = await poller.pollOnce();
    assert.equal(pollRes.ok, true);
    assert.ok(pollRes.claimed.some((c) => c.recordId === 'rec_pending_1'));
    assert.ok(pollRes.claimed.some((c) => c.recordId === 'rec_ready_2'));
    // Field list was cached across multiple writes
    assert.equal(fieldListCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-12 + P1-4 + P1-5: GBK ZIP, 7-day GC, macOS TCC roots, Voice notice
// ============================================================================

test('P1-12: archive-unpacker decodes Windows GBK Chinese ZIP entry names without mojibake', async () => {
  const tmpDir = makeTempDir('gbk-zip-');
  try {
    // GBK bytes for "报错日志/错误说明.txt":
    // 报=B1A8 错=B4ED 日=C8D5 志=D6BE / 错=B4ED 误=CEF3 说=CBB5 明=C3F7 .txt
    const gbkNameBytes = Buffer.from([
      0xb1, 0xa8, 0xb4, 0xed, 0xc8, 0xd5, 0xd6, 0xbe, 0x2f,
      0xb4, 0xed, 0xce, 0xf3, 0xcb, 0xb5, 0xc3, 0xf7,
      0x2e, 0x74, 0x78, 0x74,
    ]);
    const pseudoLatin1 = Array.from(gbkNameBytes, (b) => String.fromCharCode(b)).join('');
    assert.equal(decodeZipEntryName(pseudoLatin1), '报错日志/错误说明.txt');

    // Pure UTF-8 bytes without flag also decode cleanly as UTF-8
    const utf8Bytes = Buffer.from('正常中文/日志.txt', 'utf8');
    const pseudoUtf8 = Array.from(utf8Bytes, (b) => String.fromCharCode(b)).join('');
    assert.equal(decodeZipEntryName(pseudoUtf8), '正常中文/日志.txt');

    // Full end-to-end unpack of a real GBK ZIP file
    const zipBuf = buildMinimalStoreZip([
      { nameBytes: gbkNameBytes, utf8Flag: false, data: 'ERROR: null pointer at line 42\n' },
    ]);
    const zipPath = path.join(tmpDir, 'win-chinese.zip');
    fs.writeFileSync(zipPath, zipBuf);

    const unpacked = await unpackArchiveFile(zipPath, { sandboxRoot: path.join(tmpDir, 'sandbox') });
    assert.equal(unpacked.ok, true);
    assert.equal(unpacked.files.length, 1);
    assert.equal(unpacked.files[0].relativePath, '报错日志/错误说明.txt');
    assert.match(unpacked.errorExcerpts[0].excerpt, /null pointer/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-12: runStorageGarbageCollection cleans >7d inactive attachments, removes clean stale worktrees keeping branch, and prunes >500 bugs', async () => {
  const tmpDir = makeTempDir('storage-gc-');
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'repo');

  try {
    fs.mkdirSync(repoDir, { recursive: true });
    const runGitSync = (args, cwd = repoDir) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    runGitSync(['init', '-b', 'main']);
    runGitSync(['config', 'user.email', 'test@example.com']);
    runGitSync(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const v = 1;\n', 'utf8');
    runGitSync(['add', '.']);
    runGitSync(['commit', '-m', 'init']);

    const store = new BotStore({ dataDir });
    const nowMs = Date.now();
    const tenDaysAgoMs = nowMs - 10 * 24 * 60 * 60 * 1000;
    const tenDaysAgoSec = tenDaysAgoMs / 1000;

    // 1. Active bug attachment (old mtime, MUST be preserved)
    const activeAttDir = path.join(dataDir, 'attachments', 'BUG-001');
    fs.mkdirSync(activeAttDir, { recursive: true });
    const activeImg = path.join(activeAttDir, 'shot.png');
    fs.writeFileSync(activeImg, 'png');
    fs.utimesSync(activeImg, tenDaysAgoSec, tenDaysAgoSec);
    fs.utimesSync(activeAttDir, tenDaysAgoSec, tenDaysAgoSec);

    const activeBugRes = store.addBug({
      sourceChatId: 'oc_1',
      rawText: '活跃未结单问题',
      imagePaths: [activeImg],
      repoPath: repoDir,
    });
    assert.equal(activeBugRes.bug.id, 'BUG-001');

    // 2. Expired orphan attachment + unpacked sandbox (MUST be removed)
    const staleAttDir = path.join(dataDir, 'attachments', 'om_old_msg');
    const staleUnpacked = path.join(staleAttDir, 'unpacked', 'logs_1234');
    fs.mkdirSync(staleUnpacked, { recursive: true });
    fs.writeFileSync(path.join(staleUnpacked, 'err.log'), 'old log');
    fs.utimesSync(path.join(staleUnpacked, 'err.log'), tenDaysAgoSec, tenDaysAgoSec);
    fs.utimesSync(staleUnpacked, tenDaysAgoSec, tenDaysAgoSec);
    fs.utimesSync(path.join(staleAttDir, 'unpacked'), tenDaysAgoSec, tenDaysAgoSec);
    fs.utimesSync(staleAttDir, tenDaysAgoSec, tenDaysAgoSec);

    // 3. Create 2 git worktrees: one clean & expired (MUST be removed, branch preserved), one dirty & expired (MUST be skipped)
    const worktreesRoot = path.join(dataDir, 'worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const cleanWt = path.join(worktreesRoot, 'bug-clean-old');
    const dirtyWt = path.join(worktreesRoot, 'bug-dirty-old');
    runGitSync(['worktree', 'add', '-b', 'fix/bug-clean-old', cleanWt, 'HEAD']);
    runGitSync(['worktree', 'add', '-b', 'fix/bug-dirty-old', dirtyWt, 'HEAD']);
    fs.writeFileSync(path.join(dirtyWt, 'uncommitted.txt'), 'keep me dirty');
    fs.utimesSync(cleanWt, tenDaysAgoSec, tenDaysAgoSec);
    fs.utimesSync(dirtyWt, tenDaysAgoSec, tenDaysAgoSec);

    // 4. Add 505 terminal bugs directly to verify > 500 pruning + 1 expired digest
    for (let i = 0; i < 505; i += 1) {
      store.state.bugs.push({
        id: `BUG-HIST-${String(i + 1).padStart(4, '0')}`,
        sourceChatId: 'oc_hist',
        rawText: `历史问题 ${i + 1}`,
        status: 'fixed',
        createdAt: new Date(tenDaysAgoMs + i * 1000).toISOString(),
        updatedAt: new Date(tenDaysAgoMs + i * 1000).toISOString(),
      });
    }
    store.state.digests.dg_old = { bugIds: ['BUG-HIST-0001'], createdAt: nowMs - 40 * 24 * 60 * 60 * 1000 };
    store.save();

    const gcRes = await runStorageGarbageCollection({
      dataDir,
      store,
      retentionDays: 7,
      nowMs,
    });

    assert.equal(gcRes.ok, true);
    assert.equal(fs.existsSync(activeAttDir), true, 'active bug attachment must not be deleted');
    assert.equal(fs.existsSync(staleAttDir), false, 'stale attachment must be deleted');
    assert.equal(fs.existsSync(cleanWt), false, 'clean stale worktree must be removed');
    assert.equal(fs.existsSync(dirtyWt), true, 'dirty worktree must be preserved');
    assert.equal(gcRes.removedWorktrees.length, 1);
    assert.equal(gcRes.skippedDirtyWorktrees.length, 1);
    assert.equal(gcRes.prunedBugs, 5);
    assert.equal(gcRes.prunedDigests, 1);

    // Branch of removed worktree MUST still exist!
    const branches = runGitSync(['branch', '--list', 'fix/bug-clean-old']);
    assert.match(branches, /fix\/bug-clean-old/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5 + P1-4: darwin workspace discovery skips macOS TCC folders and voice unavailable notice is plain Chinese', () => {
  const fakeHome = makeTempDir('fake-mac-home-');
  try {
    for (const sub of ['Documents/GitHub', 'Desktop', 'Downloads', 'code', 'projects', 'workspace', 'dev', 'src', 'git', 'worktrees']) {
      fs.mkdirSync(path.join(fakeHome, sub), { recursive: true });
    }

    const darwinRoots = resolveDefaultWorkspaceRoots({
      homeDir: fakeHome,
      cwd: path.join(fakeHome, 'Documents', 'some-app'),
      platform: 'darwin',
      envRoots: '',
    });

    const normalized = darwinRoots.map((p) => p.replace(/\\/g, '/'));
    assert.ok(!normalized.some((p) => p.includes('/Documents')), 'must exclude ~/Documents on darwin');
    assert.ok(!normalized.some((p) => p.includes('/Desktop')), 'must exclude ~/Desktop on darwin');
    assert.ok(!normalized.some((p) => p.includes('/Downloads')), 'must exclude ~/Downloads on darwin');
    for (const expected of ['code', 'projects', 'workspace', 'dev', 'src', 'git', 'worktrees']) {
      assert.ok(normalized.some((p) => p.endsWith(`/${expected}`)), `expected ${expected} root on darwin`);
    }

    // Voice unavailable notice must be plain Chinese without jargon or nonexistent config boxes
    const notice = buildVoiceUnavailableNotice({ code: 'NOT_CONFIGURED' });
    assert.match(notice, /飞书自带的语音识别暂未开通/);
    assert.doesNotMatch(notice, /Whisper|SenseVoice|语音转写地址/i);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
