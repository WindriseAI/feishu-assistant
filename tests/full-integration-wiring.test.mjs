import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { AgyRunner } from '../src/agy-runner.mjs';
import { FeishuAgyBot } from '../src/bot.mjs';
import { createNoopLogger } from '../src/logger.mjs';
import { readRedactedSettings, readStoredAppSecret } from '../src/onboarding/env-writer.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';
import { CronManager } from '../src/runtime-guards/cron-manager.mjs';
import { PermissionGateServer } from '../src/runtime-guards/permission-gate.mjs';
import { ProcessWatchdog } from '../src/runtime-guards/process-watchdog.mjs';
import { BotStore } from '../src/store.mjs';

function createTempDir(t, prefix = 'feishu-integ-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeFeishuBridge() {
  const sentTexts = [];
  const repliedTexts = [];
  const sentCards = [];
  const patchedCards = [];
  const createdCardKitCards = [];
  const cardKitStreams = [];

  const client = {
    cardkit: {
      v1: {
        card: {
          create: async (req) => {
            createdCardKitCards.push(req);
            return { code: 0, data: { card_id: `ck_${createdCardKitCards.length}` } };
          },
          update: async (req) => {
            cardKitStreams.push({ type: 'update', req });
            return { code: 0, data: {} };
          },
          settings: async () => ({ code: 0, data: {} }),
        },
        cardElement: {
          content: async (req) => {
            cardKitStreams.push({ type: 'content', req });
            return { code: 0, data: {} };
          },
        },
      },
    },
    im: {
      v1: {
        message: {
          create: async (req) => {
            const msgId = `om_sdk_${sentCards.length + 1}`;
            if (req?.data?.msg_type === 'interactive') {
              sentCards.push({ chatId: req.data.receive_id, card: JSON.parse(req.data.content), messageId: msgId });
            }
            return { code: 0, data: { message_id: msgId } };
          },
          reply: async (req) => {
            const msgId = `om_sdk_rep_${sentCards.length + 1}`;
            if (req?.data?.msg_type === 'interactive') {
              sentCards.push({ replyTo: req.path?.message_id, card: JSON.parse(req.data.content), messageId: msgId });
            }
            return { code: 0, data: { message_id: msgId } };
          },
          patch: async (req) => {
            patchedCards.push({ messageId: req.path?.message_id, card: JSON.parse(req.data.content) });
            return { code: 0, data: {} };
          },
        },
      },
    },
  };

  const bridge = {
    client,
    getConnectionState: () => '已连接',
    addMessageReaction: async () => 'react_1',
    removeMessageReaction: async () => true,
    sendText: async (chatId, text) => {
      sentTexts.push({ chatId, text });
      return { data: { message_id: `om_txt_${sentTexts.length}` } };
    },
    replyText: async (messageId, text) => {
      repliedTexts.push({ messageId, text });
      return { data: { message_id: `om_rtxt_${repliedTexts.length}` } };
    },
    sendCard: async (chatId, card) => {
      const messageId = `om_card_${sentCards.length + 1}`;
      sentCards.push({ chatId, card, messageId });
      return { data: { message_id: messageId } };
    },
    replyCard: async (messageId, card) => {
      const cardMsgId = `om_rcard_${sentCards.length + 1}`;
      sentCards.push({ replyTo: messageId, card, messageId: cardMsgId });
      return { data: { message_id: cardMsgId } };
    },
    updateCardMessage: async (messageId, card) => {
      patchedCards.push({ messageId, card });
      return { data: { message_id: messageId } };
    },
    patchCard: async (messageId, card) => {
      patchedCards.push({ messageId, card });
      return { data: { message_id: messageId } };
    },
    downloadMessageAttachments: async (_msgId, attachments = []) => ({
      saved: attachments.map((a) => ({ ...a, localPath: a.localPath })),
      skipped: [],
      paths: attachments.map((a) => a.localPath).filter(Boolean),
    }),
  };

  return { bridge, sentTexts, repliedTexts, sentCards, patchedCards, createdCardKitCards, cardKitStreams };
}

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('End-to-end wiring: mermaid model/effort pass-through + moray chunker (>3 tables & streaming) + proteus voice/zip + bobtail repo/sessions/compact + chromis guards', async (t) => {
  const tmpDir = createTempDir(t, 'feishu-e2e-wire-');
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'demo-repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishuBridge();
  const capturedHarnessRuns = [];

  const watchdog = new ProcessWatchdog({
    logger: createNoopLogger(),
    killTree: async (pid) => ({ pid, killed: true }),
  });
  const permissionGate = new PermissionGateServer({
    auditFilePath: path.join(dataDir, 'permissions-audit.jsonl'),
    isUserAllowed: (uid) => uid === 'ou_owner',
    adminUserIds: ['ou_owner'],
    sendCard: (chatId, card) => feishu.bridge.sendCard(chatId, card),
    patchCard: (messageId, card) => feishu.bridge.patchCard(messageId, card),
    logger: createNoopLogger(),
  });
  await permissionGate.start();
  t.after(() => permissionGate.stop());

  const cronManager = new CronManager({
    storeFilePath: path.join(dataDir, 'cron-jobs.json'),
    sendCard: (chatId, card) => feishu.bridge.sendCard(chatId, card),
    longTaskThresholdMs: 50,
    logger: createNoopLogger(),
  });
  t.after(() => cronManager.stop());

  const runner = new AgyRunner(
    { dataDir, defaultWorkDir: tmpDir, agyChatTimeout: '30s' },
    {
      logger: createNoopLogger(),
      watchdog,
      permissionGate,
      harnesses: [
        { id: 'agy', name: 'Antigravity', ready: true, status: 'ready' },
        { id: 'codex', name: 'Codex', ready: true, status: 'ready' },
      ],
      runHarnessTask: async (params) => {
        capturedHarnessRuns.push(params);
        if (typeof params.onOutput === 'function') {
          params.onOutput('第一段流式输出\n', 'stdout');
        }
        // Return markdown with 4 GFM tables to verify moray chunker degrades 4th table
        const fourTables = [1, 2, 3, 4]
          .map((n) => `### 表 ${n}\n| 列A | 列B |\n| --- | --- |\n| 值${n} | OK |`)
          .join('\n\n');
        return {
          ok: true,
          harnessId: params.harnessId,
          text: `收到任务：${params.prompt.slice(0, 60)}\n\n${fourTables}`,
          nativeSessionId: 'sess_wire_1',
          usage: { total_tokens: 120 },
        };
      },
    },
  );

  const bot = new FeishuAgyBot({
    config: { targetRepo: '', defaultDmMode: 'chat', chatAllowEdits: false, dataDir, allowedUserIds: ['ou_owner'] },
    store,
    runner,
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    harnesses: [
      { id: 'agy', name: 'Antigravity', ready: true, status: 'ready' },
      { id: 'codex', name: 'Codex', ready: true, status: 'ready' },
    ],
    watchdog,
    permissionGate,
    cronManager,
    workspaceRoots: [tmpDir],
    transcribeAudio: async () => ({
      ok: true,
      provider: 'mock-asr',
      text: '帮我查一下接口超时日志',
      hintLine: '语音识别：「帮我查一下接口超时日志」',
    }),
  });

  // 1. mermaid: handleModelCardAction -> getEffectiveSelection -> CLI pass-through
  const mRes = bot.handleCardAction({
    chatId: 'oc_wire',
    operatorOpenId: 'ou_owner',
    value: { action: 'switch_harness', harnessId: 'codex' },
  });
  assert.equal(mRes.toast.type, 'success');
  const effRes = bot.handleCardAction({
    chatId: 'oc_wire',
    operatorOpenId: 'ou_owner',
    value: { action: 'switch_effort', effort: 'high' },
  });
  assert.equal(effRes.toast.type, 'success');

  // 2. proteus: audio message + zip attachment -> ASR + sandbox unpack + moray CardKit streaming
  const zipPath = path.join(tmpDir, 'crash-logs.zip');
  const zipBytes = zipSync({ 'error.log': strToU8('FATAL: ECONNREFUSED 127.0.0.1:5432\n') });
  fs.writeFileSync(zipPath, Buffer.from(zipBytes));
  const audioPath = path.join(tmpDir, 'voice.opus');
  fs.writeFileSync(audioPath, Buffer.from('OggS-mock-audio'));

  await bot.handleMessage({
    messageId: 'om_voice_zip_1',
    chatId: 'oc_wire',
    chatType: 'p2p',
    msgType: 'audio',
    senderOpenId: 'ou_owner',
    text: '',
    imageKeys: [],
    attachments: [
      { type: 'audio', key: 'fk_aud', fileName: 'voice.opus', localPath: audioPath },
      { type: 'file', key: 'fk_zip', fileName: 'crash-logs.zip', localPath: zipPath },
    ],
    mentionedBot: true,
  });

  assert.equal(capturedHarnessRuns.length, 1);
  assert.equal(capturedHarnessRuns[0].harnessId, 'codex');
  assert.equal(capturedHarnessRuns[0].effort, 'high');
  assert.match(capturedHarnessRuns[0].prompt, /帮我查一下接口超时日志/);
  assert.match(capturedHarnessRuns[0].prompt, /ECONNREFUSED/);
  assert.ok(capturedHarnessRuns[0].extraEnv?.FEISHU_PERM_HOOK_URL);
  assert.ok(feishu.createdCardKitCards.length >= 1, 'streaming deltas should use CardKit single-card session');

  // 3. bobtail: /repo empty-arg sends one-tap repo card; async switch_repo obeys 3s Toast iron law
  const cardsBeforeRepo = feishu.sentCards.length;
  await bot.handleMessage({
    messageId: 'om_repo_1',
    chatId: 'oc_wire',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '/repo',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(feishu.sentCards.length, cardsBeforeRepo + 1);
  const repoCard = feishu.sentCards[feishu.sentCards.length - 1].card;
  assert.equal(repoCard.schema, '2.0');

  const asyncSwitchStart = Date.now();
  const asyncSwitchResp = bot.handleCardAction({
    chatId: 'oc_wire',
    messageId: feishu.sentCards[feishu.sentCards.length - 1].messageId,
    operatorOpenId: 'ou_owner',
    value: { action: 'refresh_repos', chatId: 'oc_wire' },
  });
  assert.ok(Date.now() - asyncSwitchStart < 100, '3s callback iron law: must return Toast synchronously');
  assert.equal(asyncSwitchResp.toast.type, 'info');
  for (let i = 0; i < 40 && feishu.patchedCards.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(feishu.patchedCards.length >= 1, 'async card action must refresh card in-place via patchCard');

  // 4. bobtail: /sessions and /compact work cleanly
  const cardsBeforeSess = feishu.sentCards.length;
  await bot.handleMessage({
    messageId: 'om_sess_1',
    chatId: 'oc_wire',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '/sessions',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  await bot.handleMessage({
    messageId: 'om_cmp_1',
    chatId: 'oc_wire',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '/compact',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(feishu.sentCards.length, cardsBeforeSess + 2);

  // 5. chromis: independent async 3-button PermissionGate blocks unauthorized user and allows owner
  const permPromise = permissionGate.requestPermission({
    chatId: 'oc_wire',
    requesterOpenId: 'ou_owner',
    toolName: 'bash',
    command: 'rm -rf ./tmp-build',
    cwd: repoDir,
  });
  await new Promise((r) => setTimeout(r, 20));
  const permCard = feishu.sentCards[feishu.sentCards.length - 1].card;
  const allowBtn = permCard.body.elements.find((e) => e.tag === 'column_set').columns[0].elements[0];
  const reqId = allowBtn.behaviors[0].value.requestId;

  const deniedPerm = bot.handleCardAction({
    chatId: 'oc_wire',
    operatorOpenId: 'ou_stranger',
    value: { action: 'perm_decide', requestId: reqId, decision: 'allow_once' },
  });
  assert.equal(deniedPerm.toast.type, 'warning');

  const okPerm = bot.handleCardAction({
    chatId: 'oc_wire',
    operatorOpenId: 'ou_owner',
    value: { action: 'perm_decide', requestId: reqId, decision: 'allow_once' },
  });
  assert.equal(okPerm.toast.type, 'success');
  const permOutcome = await permPromise;
  assert.equal(permOutcome.allowed, true);

  // 6. chromis: /cron management card works
  const cardsBeforeCron = feishu.sentCards.length;
  await bot.handleMessage({
    messageId: 'om_cron_1',
    chatId: 'oc_wire',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '/cron',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(feishu.sentCards.length, cardsBeforeCron + 1);
});

test('web-server backend defenses: QR single-flight reuse, anti-hijack invalidation, trim + newline guard, busy gentle save, and Doubao tunnel sleep guard', async (t) => {
  const tmpDir = createTempDir(t, 'feishu-web-defenses-');
  const cfgPath = path.join(tmpDir, 'runtime.cfg');
  let qrStartCount = 0;
  let serviceRestartCount = 0;
  const autostartSyncCalls = [];
  let mockServiceBusy = true;
  let mockTunnelRunning = true;

  const server = createOnboardingWebServer({
    projectRoot: tmpDir,
    configFilePath: cfgPath,
    port: 0,
    discoverHarnesses: async () => [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
    qrManager: {
      start: async () => {
        qrStartCount += 1;
        return {
          sessionId: `qr_sf_${qrStartCount}`,
          status: 'awaiting_scan',
          authUrl: `https://open.feishu.cn/mock-sf-${qrStartCount}`,
          expiresIn: 300,
          intervalSec: 5,
        };
      },
      poll: async (sid) => ({
        status: 'confirmed',
        appId: `cli_from_${sid}`,
        appSecret: 'sec_qr_should_not_hijack_999',
        domain: 'feishu',
      }),
    },
    verifyCredentials: async () => ({ ok: true, code: 0 }),
    tunnelManager: {
      getStatus: async () => ({ running: mockTunnelRunning, publicUrl: mockTunnelRunning ? 'https://t.example.com' : '' }),
      start: async () => ({ running: true }),
      stop: async () => ({ running: false }),
    },
    serviceController: {
      getStatus: async () => ({ running: true, pid: 1001, busy: mockServiceBusy, activeTask: mockServiceBusy ? '分析中' : '空闲' }),
      startBackground: async () => ({ running: true, pid: 1001 }),
      syncAutostart: async ({ autostart }) => {
        autostartSyncCalls.push(Boolean(autostart));
        return { ok: true, autostartEnabled: Boolean(autostart) };
      },
      restart: async () => {
        serviceRestartCount += 1;
        return { running: true, pid: 1002 };
      },
      stop: async () => ({ running: false, pid: null }),
    },
    logger: createNoopLogger(),
  });

  const info = await server.start();
  t.after(() => server.close());

  const hostHeader = `127.0.0.1:${info.port}`;
  const setupRes = await rawHttpRequest({
    port: info.port,
    path: `/setup?token=${info.bootToken}`,
    headers: { Host: hostHeader },
  });
  const cookie = (setupRes.headers['set-cookie'] || [''])[0].split(';')[0];
  const csrf = /meta name="csrf-token" content="([^"]+)"/.exec(setupRes.text)[1];
  const postHeaders = {
    Host: hostHeader,
    Origin: `http://${hostHeader}`,
    Cookie: cookie,
    'X-CSRF-Token': csrf,
    'Content-Type': 'application/json',
  };
  const getHeaders = { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf };

  // 1. Single-flight QR reuse: second /api/qr/start reuses first session with 0 extra upstream calls
  const qr1 = JSON.parse(
    (await rawHttpRequest({ port: info.port, method: 'POST', path: '/api/qr/start', headers: postHeaders, body: '{"domain":"feishu"}' })).text,
  );
  const qr2 = JSON.parse(
    (await rawHttpRequest({ port: info.port, method: 'POST', path: '/api/qr/start', headers: postHeaders, body: '{"domain":"feishu"}' })).text,
  );
  assert.equal(qr1.sessionId, 'qr_sf_1');
  assert.equal(qr2.sessionId, 'qr_sf_1');
  assert.equal(qr2.reused, true);
  assert.equal(qrStartCount, 1);

  // 2. Idle sleep guard MUST refuse while Doubao tunnel is running (and while QR is active)
  assert.deepEqual(await server.canIdleSleep(), { allowed: false, reason: 'doubao_tunnel_running' });
  mockTunnelRunning = false;
  assert.deepEqual(await server.canIdleSleep(), { allowed: false, reason: 'active_qr_session' });

  // 3. Manual save with leading/trailing spaces trims cleanly AND invalidates lingering QR session
  const saveRes = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/credentials/save-and-start',
    headers: postHeaders,
    body: JSON.stringify({
      appId: '  cli_manual_trim_1  ',
      appSecret: '  sec_manual_trim_secret  ',
      domain: 'feishu',
    }),
  });
  assert.equal(saveRes.status, 200);
  assert.equal(readRedactedSettings({ configFilePath: cfgPath }).appId, 'cli_manual_trim_1');
  assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), 'sec_manual_trim_secret');

  // Stale QR poll MUST be rejected and CANNOT overwrite manual appId
  const stalePoll = JSON.parse(
    (await rawHttpRequest({ port: info.port, path: `/api/qr/poll?sessionId=${qr1.sessionId}`, headers: getHeaders })).text,
  );
  assert.equal(stalePoll.status, 'cancelled');
  assert.equal(readRedactedSettings({ configFilePath: cfgPath }).appId, 'cli_manual_trim_1');

  // Now tunnel is stopped and QR invalidated -> idle sleep guard allows sleep
  assert.deepEqual(await server.canIdleSleep(), { allowed: true, reason: 'idle' });

  // 4. Newline injection still blocked by env-writer security guard!
  const injectRes = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/credentials/save-and-start',
    headers: postHeaders,
    body: JSON.stringify({
      appId: 'cli_manual_trim_1',
      appSecret: 'sec_ok\nEVIL=1',
      domain: 'feishu',
    }),
  });
  assert.equal(injectRes.status, 400);
  assert.match(injectRes.text, /安全拦截|换行/);

  // 5. Preference update while daemon is BUSY saves gently without restarting; when IDLE restarts
  const restartsBeforePref = serviceRestartCount;
  const busyPref = JSON.parse(
    (
      await rawHttpRequest({
        port: info.port,
        method: 'POST',
        path: '/api/settings/preferences',
        headers: postHeaders,
        body: JSON.stringify({ defaultHarness: '  codex  ' }),
      })
    ).text,
  );
  assert.equal(busyPref.ok, true);
  assert.equal(busyPref.restarted, false);
  assert.equal(busyPref.deferredRestart, true);
  assert.equal(serviceRestartCount, restartsBeforePref);
  assert.equal(readRedactedSettings({ configFilePath: cfgPath }).defaultHarness, 'codex');

  mockServiceBusy = false;
  const idlePref = JSON.parse(
    (
      await rawHttpRequest({
        port: info.port,
        method: 'POST',
        path: '/api/settings/preferences',
        headers: postHeaders,
        body: JSON.stringify({ defaultHarness: 'claude' }),
      })
    ).text,
  );
  assert.equal(idlePref.ok, true);
  assert.equal(idlePref.restarted, true);
  assert.equal(serviceRestartCount, restartsBeforePref + 1);

  // 6. Toggling autostart alone via /api/settings/preferences syncs task without restarting running bot
  mockServiceBusy = true;
  const restartsBeforeAutostart = serviceRestartCount;
  const autostartOnlyPref = JSON.parse(
    (
      await rawHttpRequest({
        port: info.port,
        method: 'POST',
        path: '/api/settings/preferences',
        headers: postHeaders,
        body: JSON.stringify({
          defaultDmMode: readRedactedSettings({ configFilePath: cfgPath }).defaultDmMode,
          targetRepo: readRedactedSettings({ configFilePath: cfgPath }).targetRepo,
          autostart: false,
        }),
      })
    ).text,
  );
  assert.equal(autostartOnlyPref.ok, true);
  assert.equal(autostartOnlyPref.restarted, false);
  assert.equal(autostartOnlyPref.autostartSynced, true);
  assert.deepEqual(autostartSyncCalls, [false]);
  assert.equal(serviceRestartCount, restartsBeforeAutostart);
});
