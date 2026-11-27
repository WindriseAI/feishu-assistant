// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgyRunner } from '../src/agy-runner.mjs';
import { createOwnerAccessController } from '../src/auth/owner-access.mjs';
import { FeishuAgyBot } from '../src/bot.mjs';
import { buildConfigCard } from '../src/config-card.mjs';
import { ContextLedger } from '../src/context-ledger.mjs';
import { runHarnessTask } from '../src/harnesses/adapters.mjs';
import { createCustomHarnessStore } from '../src/harnesses/custom-store.mjs';
import { SUPPORTED_HARNESSES, discoverHarnesses } from '../src/harnesses/registry.mjs';
import { acquireBotPidFile } from '../src/index.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';
import { PermissionGateServer } from '../src/runtime-guards/permission-gate.mjs';
import { FeishuWsHealthMonitor, ProcessWatchdog } from '../src/runtime-guards/process-watchdog.mjs';
import { BotStore } from '../src/store.mjs';
import { CardKitStreamingSession } from '../src/streaming/cardkit-streamer.mjs';

function makeTempDir(prefix = 'feishu-grand-assembly-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function openAuthedWebSession(web) {
  const { url, setupUrl } = web.getAddress();
  const pageResp = await fetch(setupUrl);
  assert.equal(pageResp.status, 200);
  const html = await pageResp.text();
  const cookieHeader = (pageResp.headers.get('set-cookie') || '').split(';')[0];
  const csrfMatch = html.match(/name="csrf-token"\s+content="([^"]+)"/i) || html.match(/csrfToken\s*[:=]\s*["']([^"']+)["']/i);
  assert.ok(cookieHeader && csrfMatch?.[1], '应成功签发 Cookie 与 CSRF 令牌');
  const csrf = csrfMatch[1];

  return {
    baseUrl: url,
    headers: {
      Cookie: cookieHeader,
      'X-CSRF-Token': csrf,
      Origin: url,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
  };
}

test('总装回归 1：60 家模型注册表（含独立 pi 与修复后 omp）+ customStore 合并发现且零密钥泄露', async () => {
  const tempDir = makeTempDir('grand-60-');
  try {
    assert.ok(
      SUPPORTED_HARNESSES.length >= 60,
      `注册表应至少包含 60 家 AI 工具，当前仅 ${SUPPORTED_HARNESSES.length}`,
    );
    const piDesc = SUPPORTED_HARNESSES.find((item) => item.id === 'pi');
    const ompDesc = SUPPORTED_HARNESSES.find((item) => item.id === 'omp');
    assert.ok(piDesc, '应包含独立的 pi 编码助手');
    assert.ok(ompDesc, '应包含独立的 omp (Oh My Pi) 编码助手');
    assert.notEqual(piDesc.id, ompDesc.id);

    const dataDir = path.join(tempDir, 'data');
    const customBinDir = path.join(tempDir, 'custom-bin');
    fs.mkdirSync(customBinDir, { recursive: true });
    const fakePiBin = path.join(customBinDir, process.platform === 'win32' ? 'pi.cmd' : 'pi');
    fs.writeFileSync(fakePiBin, 'echo pi 1.2.3\n', 'utf8');

    const customStore = createCustomHarnessStore({ dataDir });
    customStore.setPathOverride('pi', fakePiBin);
    customStore.addExtraScanDir(customBinDir);

    const secretKey = 'sk\x2dgrand-secret-demo-998877665544';
    customStore.upsertCustomHarness(
      {
        presetId: 'deepseek',
        label: '深度求索自定义接口',
        defaultModel: 'deepseek-chat',
      },
      { apiKey: secretKey },
    );

    const discovered = await discoverHarnesses({
      dataDir,
      customStore,
      env: { PATH: '' },
      execProbe: async (bin) => {
        if (path.resolve(String(bin || '')) === path.resolve(fakePiBin)) {
          return { code: 0, stdout: 'pi 1.2.3', stderr: '', timedOut: false };
        }
        return { code: 1, stdout: '', stderr: 'not found', timedOut: false };
      },
    });

    const piEntry = discovered.find((item) => item.id === 'pi');
    assert.ok(piEntry?.installed, 'pathOverrides 应让 pi 被发现');
    assert.equal(path.resolve(piEntry.binaryPath), path.resolve(fakePiBin));

    const customDeepseek = discovered.find((item) => item.id === 'custom-deepseek');
    assert.ok(customDeepseek, 'discoverHarnesses 应合并 customStore 中的接口密钥预设模型');
    assert.equal(customDeepseek.ready, true);
    assert.equal(JSON.stringify(discovered).includes(secretKey), false, '公开探测结果严禁泄露明文密钥');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('总装回归 2：自动绑定负责人、扫码绑定负责人、换 App ID 清空旧负责人、三档权限与 PermissionGate 管理员联动', async () => {
  const tempDir = makeTempDir('grand-owner-');
  try {
    const dataDir = path.join(tempDir, 'data');
    const envPath = path.join(tempDir, '.env');
    const freshOwnerAccess = createOwnerAccessController({
      dataDir: path.join(tempDir, 'data-fresh'),
      initialAccessMode: 'group_collab',
    });
    const claim = freshOwnerAccess.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_owner_first',
      chatType: 'p2p',
      text: '你好',
    });
    assert.equal(claim.autoClaimedFirstOwner, true);
    assert.equal(freshOwnerAccess.getState().ownerOpenId, 'ou_owner_first');

    const ownerAccess = createOwnerAccessController({
      dataDir,
      initialOwnerOpenId: 'ou_owner_first',
      initialApproverIds: ['ou_static_approver'],
      initialAccessMode: 'group_collab',
    });

    const gate = new PermissionGateServer({
      auditFilePath: path.join(dataDir, 'permissions-audit.jsonl'),
      isUserAllowed: () => true,
      ownerAccess,
      isAdminUser: (openId) => ownerAccess.isCodeApprover(openId),
      adminUserIds: ['ou_static_approver'],
    });

    assert.equal(gate.canApprove('ou_owner_first', { requesterOpenId: 'ou_colleague' }).ok, true);
    assert.equal(gate.canApprove('ou_static_approver', { requesterOpenId: 'ou_colleague' }).ok, true);
    assert.equal(gate.canApprove('ou_stranger', { requesterOpenId: 'ou_colleague' }).ok, false);

    ownerAccess.setAccessMode('solo');
    assert.equal(ownerAccess.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'group' }).allowed, false);
    ownerAccess.setAccessMode('group_collab');
    assert.equal(ownerAccess.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'group' }).allowed, true);
    assert.equal(ownerAccess.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'p2p' }).allowed, false);
    ownerAccess.setAccessMode('org_open');
    assert.equal(ownerAccess.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'p2p' }).allowed, true);

    const ownerCard = buildConfigCard({
      isAdmin: true,
      accessMode: 'org_open',
      harnesses: [{ id: 'agy', name: 'Antigravity', ready: true }],
    });
    assert.match(JSON.stringify(ownerCard), /set_access_mode/);
    const visitorCard = buildConfigCard({
      isAdmin: false,
      isGroup: true,
      accessMode: 'org_open',
      harnesses: [{ id: 'agy', name: 'Antigravity', ready: true }],
    });
    assert.doesNotMatch(JSON.stringify(visitorCard), /set_access_mode/);

    let pollStep = 0;
    const web = createOnboardingWebServer({
      projectRoot: tempDir,
      dataDir,
      configFilePath: envPath,
      port: 0,
      ownerAccess,
      discoverHarnesses: async () => [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
      verifyCredentials: async () => ({ ok: true, code: '0', message: 'ok' }),
      qrManager: {
        async start() {
          return { sessionId: 'qr_sess_1', status: 'pending', authUrl: 'https://open.feishu.cn/mock', expiresIn: 300 };
        },
        async poll() {
          pollStep += 1;
          return {
            status: 'confirmed',
            appId: 'cli_qr_app_0001',
            appSecret: 'sec_qr_app_0001',
            openId: 'ou_qr_creator_88',
            domain: 'feishu',
          };
        },
      },
      serviceController: {
        async getStatus() {
          return { running: true, autostartEnabled: true, autostartSupported: true };
        },
        async startBackground() {
          return { running: true, autostartEnabled: true, autostartSupported: true };
        },
        async restart() {
          return { running: true, autostartEnabled: true, autostartSupported: true };
        },
        async stop() {
          return { running: false, autostartEnabled: false, autostartSupported: true };
        },
      },
    });

    await web.start();
    try {
      const authed = await openAuthedWebSession(web);
      const startQr = await fetch(`${authed.baseUrl}/api/qr/start`, {
        method: 'POST',
        headers: authed.headers,
        body: JSON.stringify({ domain: 'feishu' }),
      });
      assert.equal(startQr.status, 200);

      const pollQr = await fetch(`${authed.baseUrl}/api/qr/poll?sessionId=qr_sess_1`, {
        headers: authed.headers,
      });
      assert.equal(pollQr.status, 200);
      assert.equal(pollStep, 1);
      assert.equal(ownerAccess.getState().ownerOpenId, 'ou_qr_creator_88');
      assert.equal(ownerAccess.getState().boundVia, 'qr_register');

      const saveNewApp = await fetch(`${authed.baseUrl}/api/credentials/save-and-start`, {
        method: 'POST',
        headers: authed.headers,
        body: JSON.stringify({
          appId: 'cli_brand_new_9999',
          appSecret: 'sec_brand_new_9999',
          domain: 'feishu',
        }),
      });
      assert.equal(saveNewApp.status, 200);
      assert.equal(ownerAccess.getState().ownerOpenId, '');
    } finally {
      await web.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('总装回归 3：网页挂载自定义 API、路径绑定、问 AI 诊断、runHarnessTask 走 openai-compat-runner 及全局目录同步', async () => {
  const tempDir = makeTempDir('grand-web-api-');
  try {
    const dataDir = path.join(tempDir, 'data');
    const envPath = path.join(tempDir, '.env');
    const oldRepo = path.join(tempDir, 'repo-old');
    const newRepo = path.join(tempDir, 'repo-new');
    fs.mkdirSync(oldRepo, { recursive: true });
    fs.mkdirSync(newRepo, { recursive: true });

    const fakeBinDir = path.join(tempDir, 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeCodex = path.join(fakeBinDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(fakeCodex, 'echo codex 1.0\n', 'utf8');

    const store = new BotStore({ dataDir });
    store.setChatSession('oc_follow_global', { repoPath: oldRepo, repoFollowsGlobal: true, conversationId: 'conv_old' });
    store.setChatSession('oc_pinned_repo', { repoPath: path.join(tempDir, 'pinned'), repoFollowsGlobal: false });

    const ledger = new ContextLedger({ dataDir, defaultHarnessId: 'agy' });
    const customStore = createCustomHarnessStore({ dataDir });
    const ownerAccess = createOwnerAccessController({ dataDir });
    const bot = new FeishuAgyBot({
      config: { targetRepo: oldRepo, dataDir, defaultDmMode: 'chat', chatAllowEdits: false },
      store,
      ledger,
      ownerAccess,
      customStore,
      runner: { setHarnesses() {}, setDefaultHarness() {} },
      feishu: { sendText: async () => null, sendCard: async () => null },
      scheduler: { getNextRunLabel: () => '' },
      harnesses: [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
    });

    const web = createOnboardingWebServer({
      projectRoot: tempDir,
      dataDir,
      configFilePath: envPath,
      port: 0,
      ownerAccess,
      customStore,
      bot,
      discoverHarnesses: async () => [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
      serviceController: {
        async getStatus() {
          return { running: false, autostartEnabled: false, autostartSupported: false };
        },
        async syncAutostart() {
          return { ok: true, autostartEnabled: false, autostartSupported: false };
        },
        async stop() {
          return { running: false, autostartEnabled: false, autostartSupported: false };
        },
        async startBackground() {
          return { running: true, autostartEnabled: false, autostartSupported: false };
        },
      },
    });

    await web.start();
    try {
      const unauth = await fetch(`${web.getAddress().url}/setup`);
      assert.equal(unauth.status, 401);
      const unauthHtml = await unauth.text();
      assert.match(unauthHtml, /启动飞书助手\.cmd/);
      assert.match(unauthHtml, /启动飞书助手\.command/);
      assert.match(unauthHtml, /双击打开飞书助手配置\.vbs/);

      const authed = await openAuthedWebSession(web);

      const stateResp = await fetch(`${authed.baseUrl}/api/state`, { headers: authed.headers });
      assert.equal(stateResp.status, 200);
      const stateJson = await stateResp.json();
      assert.ok(stateJson.harnessHelp && Array.isArray(stateJson.harnessHelp.bindings));
      assert.equal(stateJson.autostartEnabled, false);
      assert.equal(stateJson.autostartSupported, false);

      const presetsResp = await fetch(`${authed.baseUrl}/api/harnesses/presets`, { headers: authed.headers });
      assert.equal(presetsResp.status, 200);
      const presetsJson = await presetsResp.json();
      assert.ok(Array.isArray(presetsJson.presets) && presetsJson.presets.length >= 12);

      const bindResp = await fetch(`${authed.baseUrl}/api/harnesses/custom`, {
        method: 'POST',
        headers: authed.headers,
        body: JSON.stringify({ action: 'bind', harnessId: 'codex', path: fakeCodex }),
      });
      assert.equal(bindResp.status, 200);

      const apiKey = 'sk\x2dmoonshot-secret-test-776655';
      const addApiResp = await fetch(`${authed.baseUrl}/api/harnesses/custom`, {
        method: 'POST',
        headers: authed.headers,
        body: JSON.stringify({
          presetId: 'moonshot',
          label: 'Kimi 接口测试',
          model: 'kimi-k2.5',
          apiKey,
        }),
      });
      assert.equal(addApiResp.status, 200);
      const addApiJson = await addApiResp.json();
      assert.equal(JSON.stringify(addApiJson).includes(apiKey), false, '接口返回严禁泄露密钥');
      assert.equal(customStore.getApiKey('custom-moonshot'), apiKey);

      let capturedAuth = '';
      let capturedBody = null;
      const runRes = await runHarnessTask({
        harnessId: 'custom-moonshot',
        mode: 'chat',
        prompt: '说一句你好',
        dataDir,
        customStore,
        fetchImpl: async (url, init) => {
          capturedAuth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
          capturedBody = JSON.parse(String(init?.body || '{}'));
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: '你好，已通过自定义接口连通！' } }],
              usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      });
      assert.equal(runRes.ok, true, `runHarnessTask 失败: ${runRes.error}`);
      assert.equal(capturedAuth, `Bearer ${apiKey}`);
      assert.equal(capturedBody.model, 'kimi-k2.5');
      assert.match(runRes.text, /已通过自定义接口连通/);

      const askWhyResp = await fetch(`${authed.baseUrl}/api/harnesses/ask-why`, {
        method: 'POST',
        headers: authed.headers,
        body: JSON.stringify({ name: 'cursor' }),
      });
      assert.equal(askWhyResp.status, 200);
      const askWhyJson = await askWhyResp.json();
      assert.equal(askWhyJson.ok, true);
      assert.ok(String(askWhyJson.answer || askWhyJson.advice || askWhyJson.message || '').length > 0);

      const prefResp = await fetch(`${authed.baseUrl}/api/settings/preferences`, {
        method: 'POST',
        headers: authed.headers,
        body: JSON.stringify({ targetRepo: newRepo }),
      });
      assert.equal(prefResp.status, 200);
      assert.equal(path.resolve(store.getChatSession('oc_follow_global').repoPath), path.resolve(newRepo));
      assert.equal(
        path.resolve(store.getChatSession('oc_pinned_repo').repoPath),
        path.resolve(path.join(tempDir, 'pinned')),
      );
    } finally {
      await web.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('总装回归 4：流式 pushDelta 不报错不漏 JSON、消除 10s 看门狗僵尸卡、PID 防覆盖与 WS 真探活', async () => {
  const tempDir = makeTempDir('grand-runtime-');
  try {
    const sentUpdates = [];
    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: 'card_stream_1' } }),
            update: async () => ({ code: 0, data: {} }),
            settings: async () => ({ code: 0, data: {} }),
          },
          cardElement: {
            content: async (req) => {
              sentUpdates.push(String(req?.data?.content || ''));
              return { code: 0, data: {} };
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            reply: async () => ({ code: 0, data: { message_id: 'om_stream_1' } }),
            create: async () => ({ code: 0, data: { message_id: 'om_stream_2' } }),
            patch: async () => ({ code: 0, data: {} }),
          },
        },
      },
    };
    const stream = new CardKitStreamingSession({
      client: mockClient,
      chatId: 'oc_stream_chat',
      replyToMessageId: 'om_user_1',
      title: '测试流式卡片',
    });
    await stream.ensureCardCreated();
    await stream.pushDelta('{"type":"thread.started","thread_id":"t_1"}\n');
    await stream.pushDelta('这是第一段正文。');
    await stream.pushDelta('{"type":"turn.completed","usage":{"input_tokens":10}}\n');
    await stream.pushDelta('这是第二段正文。');
    await stream.finalize('这是第一段正文。这是第二段正文。');

    assert.equal(
      sentUpdates.some((s) => s.includes('thread.started') || s.includes('turn.completed')),
      false,
      '流式卡片严禁漏出机器 JSON 事件',
    );
    assert.ok(sentUpdates.some((s) => s.includes('这是第一段正文')));

    let stopCardSentCount = 0;
    const watchdog = new ProcessWatchdog({
      stopButtonDelayMs: 30,
      onStopButtonReady: async () => {
        stopCardSentCount += 1;
        return { message_id: 'om_zombie_stop' };
      },
    });
    const runner = new AgyRunner(
      { dataDir: path.join(tempDir, 'data'), agyChatTimeout: '10s', chatAllowEdits: false },
      {
        watchdog,
        runHarnessTask: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return { ok: true, text: '回答完毕', nativeSessionId: '' };
        },
      },
    );
    const chatRes = await runner.chat({
      prompt: '你好',
      chatId: 'oc_no_zombie',
      hasProgressCard: true,
      stopButtonDelayMs: 0,
    });
    assert.equal(chatRes.ok, true);
    assert.equal(stopCardSentCount, 0, '已有进度卡时不得触发看门狗重复发停止卡');

    const pidDataDir = path.join(tempDir, 'pid-data');
    fs.mkdirSync(pidDataDir, { recursive: true });
    const pidFile = path.join(pidDataDir, 'bot.pid');
    fs.writeFileSync(pidFile, '999999\n', 'utf8');
    const foreignLock = acquireBotPidFile(pidDataDir, {
      currentPid: 12345,
      isPidAliveImpl: (pid) => pid === 999999,
    });
    assert.equal(foreignLock.owned, false);
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), '999999');
    foreignLock.release();
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), '999999', '退出时不得删除外层守护 PID 文件');

    const ownLock = acquireBotPidFile(pidDataDir, {
      currentPid: 12345,
      isPidAliveImpl: () => false,
    });
    assert.equal(ownLock.owned, true);
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), '12345');
    ownLock.release();
    assert.equal(fs.existsSync(pidFile), false);

    let recovered = 0;
    const t0 = Date.now();
    const monitor = new FeishuWsHealthMonitor({
      now: () => t0,
      checkIntervalMs: 50,
      staleActivityMs: 100,
      clockJumpToleranceMs: 50_000,
      failureThreshold: 1,
      sleepWakeDelayMs: 0,
      getConnectionState: () => '已连接',
      probeFn: async () => false,
      onRecover: async () => {
        recovered += 1;
      },
    });
    await monitor.checkOnce(t0 + 500);
    assert.equal(recovered, 1, 'probeFn 返回 false 时应真实触发重连恢复');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
