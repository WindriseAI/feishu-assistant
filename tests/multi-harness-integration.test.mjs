import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgyRunner } from '../src/agy-runner.mjs';
import { FeishuAgyBot } from '../src/bot.mjs';
import { loadConfig, validateRuntimeConfig } from '../src/config.mjs';
import { ContextLedger } from '../src/context-ledger.mjs';
import { createDoubaoMcpHandlers, pickDefaultHarnessId } from '../src/doubao-handlers.mjs';
import { createDoubaoMcpServer } from '../src/doubao-mcp.mjs';
import { createNoopLogger } from '../src/logger.mjs';
import { BotStore } from '../src/store.mjs';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signHs256Jwt(payload, secret) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`, 'utf8').digest();
  return `${header}.${body}.${base64UrlEncode(sig)}`;
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

test('E2E multi-harness flow: agy 2 turns -> /harness codex -> handoff -> 429 quota card -> switch_and_retry opencode -> Doubao MCP /mcp', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-multi-harness-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Validate config supports --mcp-only / FEISHU_WS_ENABLED=false without Feishu credentials
  const mcpOnlyCfg = loadConfig({
    skipEnvFile: true,
    env: {
      FEISHU_WS_ENABLED: 'false',
      DOUBAO_MCP_ENABLED: 'true',
      DOUBAO_MCP_PORT: '18920',
      DATA_DIR: dataDir,
      TARGET_REPO: repoDir,
    },
  });
  assert.equal(mcpOnlyCfg.doubaoMcpEnabled, true);
  assert.equal(mcpOnlyCfg.doubaoMcpHost, '127.0.0.1');
  assert.equal(mcpOnlyCfg.doubaoMcpPort, 18920);
  assert.deepEqual(validateRuntimeConfig(mcpOnlyCfg), []);
  assert.deepEqual(validateRuntimeConfig({ ...mcpOnlyCfg, feishuWsEnabled: true }, { mcpOnly: true }), []);

  // 2. Discovered harnesses + default selection & fallback
  const discoveredHarnesses = [
    {
      id: 'agy',
      name: 'Antigravity CLI',
      vendor: 'Google',
      region: 'global',
      installed: true,
      ready: true,
      binaryPath: '/mock/agy',
      version: '1.0.0',
      reason: '模型列表探测通过',
      capabilities: { nativeResume: true, jsonSchema: true, planMode: true },
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      vendor: 'OpenAI',
      region: 'global',
      installed: true,
      ready: true,
      binaryPath: '/mock/codex',
      version: '0.50.0',
      reason: 'codex login status 通过',
      capabilities: { nativeResume: true, jsonSchema: false, planMode: true },
    },
    {
      id: 'opencode',
      name: 'OpenCode CLI',
      vendor: 'OpenCode',
      region: 'hybrid',
      installed: true,
      ready: true,
      binaryPath: '/mock/opencode',
      version: '0.20.0',
      reason: 'opencode models 通过',
      capabilities: { nativeResume: true, jsonSchema: false, planMode: true },
    },
    {
      id: 'ark-coding-plan',
      name: '豆包 · 火山方舟 Coding Plan',
      vendor: 'ByteDance / Volcengine Ark',
      region: 'cn',
      installed: true,
      ready: true,
      binaryPath: '/mock/opencode',
      version: 'via opencode',
      reason: '已接入火山方舟 Coding Plan',
      capabilities: { nativeResume: true, jsonSchema: false, planMode: true },
      arkCodingPlan: { detected: true, carrier: 'opencode', models: ['ark-code-latest'] },
    },
    {
      id: 'kimi',
      name: 'Kimi Code CLI',
      vendor: 'Moonshot AI',
      region: 'cn',
      installed: true,
      ready: false,
      binaryPath: '/mock/kimi',
      version: '0.9.0',
      reason: '未登录，请运行 kimi login',
      capabilities: { nativeResume: true, jsonSchema: false, planMode: false },
    },
  ];

  assert.equal(pickDefaultHarnessId(discoveredHarnesses, ''), 'agy');
  assert.equal(pickDefaultHarnessId(discoveredHarnesses, 'kimi'), 'agy');
  assert.equal(pickDefaultHarnessId(discoveredHarnesses, 'opencode'), 'opencode');

  const harnessCalls = [];
  let failNextAgyResume = false;
  let codexShouldQuotaFail = true;

  const mockRunHarnessTask = async (req) => {
    harnessCalls.push({
      harnessId: req.harnessId,
      mode: req.mode,
      prompt: req.prompt,
      nativeSessionId: req.nativeSessionId,
      cwd: req.cwd,
    });

    if (req.harnessId === 'agy') {
      if (failNextAgyResume && req.nativeSessionId) {
        failNextAgyResume = false;
        return {
          ok: false,
          harnessId: 'agy',
          text: '',
          structured: null,
          nativeSessionId: '',
          quotaExhausted: false,
          authRequired: false,
          error: 'session expired: agy-sess-1 not found',
        };
      }
      if (req.mode === 'plan') {
        return {
          ok: true,
          harnessId: 'agy',
          text: '只读分析完成',
          structured: {
            summary: '连接池未释放导致超时',
            rootCause: 'src/db.mjs 漏调 release()',
            fixPlan: '在 finally 中释放连接',
            files: ['src/db.mjs'],
            risk: 'low',
          },
          nativeSessionId: 'agy-plan-1',
          quotaExhausted: false,
          authRequired: false,
          error: '',
        };
      }
      const turnIdx = harnessCalls.filter((c) => c.harnessId === 'agy').length;
      return {
        ok: true,
        harnessId: 'agy',
        text: `AGY 第 ${turnIdx} 次回复：记住暗号 DRAGON-42 与文件 src/order.mjs。`,
        structured: null,
        nativeSessionId: req.nativeSessionId || `agy-sess-${turnIdx}`,
        quotaExhausted: false,
        authRequired: false,
        error: '',
      };
    }

    if (req.harnessId === 'codex') {
      if (codexShouldQuotaFail) {
        return {
          ok: false,
          harnessId: 'codex',
          text: '',
          structured: null,
          nativeSessionId: '',
          quotaExhausted: true,
          authRequired: false,
          error: 'HTTP 429 rate_limit_exceeded: Codex quota exhausted',
        };
      }
      return {
        ok: true,
        harnessId: 'codex',
        text: 'Codex 正常回复：已接手上下文。',
        structured: null,
        nativeSessionId: 'codex-sess-1',
        quotaExhausted: false,
        authRequired: false,
        error: '',
      };
    }

    if (req.harnessId === 'opencode') {
      return {
        ok: true,
        harnessId: 'opencode',
        text: `OpenCode 接力回复：已看到前文 DRAGON-42 和 src/order.mjs，继续完成任务。`,
        structured: null,
        nativeSessionId: 'opencode-sess-1',
        quotaExhausted: false,
        authRequired: false,
        error: '',
      };
    }

    return {
      ok: true,
      harnessId: req.harnessId,
      text: `${req.harnessId} 回复：OK`,
      structured: null,
      nativeSessionId: `${req.harnessId}-sess-1`,
      quotaExhausted: false,
      authRequired: false,
      error: '',
    };
  };

  const mockGitExec = async (cmd, args) => {
    if (cmd === 'git') {
      if (args[0] === 'rev-parse') return { code: 0, stdout: 'true\n', stderr: '' };
      if (args[0] === 'status') return { code: 0, stdout: '', stderr: '' };
      if (args[0] === 'branch') return { code: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'worktree') {
        fs.mkdirSync(args[3], { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'diff') return { code: 0, stdout: ' src/db.mjs | 2 +-\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  const store = new BotStore({ dataDir });
  const ledger = new ContextLedger({ dataDir, defaultHarnessId: 'agy' });
  const runner = new AgyRunner(
    {
      ...mcpOnlyCfg,
      defaultWorkDir: repoDir,
      targetRepo: repoDir,
      dataDir,
    },
    {
      logger: createNoopLogger(),
      execCommand: mockGitExec,
      runHarnessTask: mockRunHarnessTask,
      harnesses: discoveredHarnesses,
      defaultHarnessId: 'agy',
    },
  );

  const sentTexts = [];
  const sentCards = [];
  const fakeFeishu = {
    getConnectionState: () => '已连接',
    downloadMessageAttachments: async () => ({ saved: [], skipped: [], paths: [] }),
    replyText: async (_id, text) => {
      sentTexts.push(text);
      return { code: 0 };
    },
    sendText: async (_chatId, text) => {
      sentTexts.push(text);
      return { code: 0 };
    },
    sendCard: async (_chatId, card) => {
      sentCards.push(card);
      return { code: 0 };
    },
  };

  const bot = new FeishuAgyBot({
    config: {
      ...mcpOnlyCfg,
      targetRepo: repoDir,
      defaultDmMode: 'chat',
      chatAllowEdits: false,
    },
    store,
    runner,
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: fakeFeishu,
    logger: createNoopLogger(),
    ledger,
    harnesses: discoveredHarnesses,
    defaultHarnessId: 'agy',
  });

  const makeDm = (id, text) => ({
    messageId: id,
    chatId: 'oc_e2e_chat',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text,
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });

  // Step 1: Antigravity Turn 1 (fresh) + Turn 2 (native resume)
  await bot.handleMessage(makeDm('m1', '第一轮：帮我记住暗号 DRAGON-42，看看 src/order.mjs'));
  assert.equal(harnessCalls.length, 1);
  assert.equal(harnessCalls[0].harnessId, 'agy');
  assert.equal(harnessCalls[0].nativeSessionId, '');

  await bot.handleMessage(makeDm('m2', '第二轮：src/order.mjs 的支付回调要不要加锁？'));
  assert.equal(harnessCalls.length, 2);
  assert.equal(harnessCalls[1].harnessId, 'agy');
  assert.equal(harnessCalls[1].nativeSessionId, 'agy-sess-1');

  // Also verify resume failure auto-fallback retries once with full ledger context
  failNextAgyResume = true;
  await bot.handleMessage(makeDm('m2b', '第二轮补充：如果原生续接过期请自动接回上下文'));
  assert.equal(harnessCalls.length, 4); // failed resume + fallback retry
  assert.equal(harnessCalls[2].nativeSessionId, 'agy-sess-1');
  assert.equal(harnessCalls[3].nativeSessionId, '');
  assert.match(harnessCalls[3].prompt, /\[跨模型上下文接力 \/ Context Handoff\]/);
  assert.match(harnessCalls[3].prompt, /DRAGON-42/);

  // Step 2: `/harness` without args pushes selector card
  await bot.handleMessage(makeDm('m_panel', '/harness'));
  assert.equal(sentCards.length, 1);
  assert.equal(sentCards[0].schema, '2.0');
  assert.match(sentCards[0].header.title.content, /换个 AI 回答/);

  // Step 3: `/harness codex` switches active harness and announces inherited rounds
  await bot.handleMessage(makeDm('m_sw', '/harness codex'));
  assert.equal(bot.getActiveHarnessId('oc_e2e_chat'), 'codex');
  assert.match(sentTexts[sentTexts.length - 1], /已切到 Codex/);
  assert.match(sentTexts[sentTexts.length - 1], /前文 3 轮上下文已自动继承/);

  // Step 4: Turn 3 sent to Codex injects previous turns & hits 429 quota -> pushes fallback card
  await bot.handleMessage(makeDm('m3', '第三轮：基于前面暗号和 src/order.mjs 给出并发修复建议'));
  const codexCall = harnessCalls[harnessCalls.length - 1];
  assert.equal(codexCall.harnessId, 'codex');
  assert.equal(codexCall.nativeSessionId, '');
  assert.match(codexCall.prompt, /\[跨模型上下文接力 \/ Context Handoff\]/);
  assert.match(codexCall.prompt, /DRAGON-42/);
  assert.match(codexCall.prompt, /src\/order\.mjs/);

  // Quota fallback card must be pushed
  assert.equal(sentCards.length, 2);
  const quotaCard = sentCards[1];
  assert.equal(quotaCard.schema, '2.0');
  assert.match(quotaCard.header.title.content, /额度用完了/);

  // Find the switch_and_retry button for opencode (kimi must not be offered; codex must not be offered)
  const retryButtons = [];
  const walkElements = (elements) => {
    for (const el of elements || []) {
      if (el.tag === 'button' && el.behaviors?.[0]?.value) {
        retryButtons.push(el.behaviors[0].value);
      }
      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        for (const col of el.columns) walkElements(col.elements);
      } else if (Array.isArray(el.elements)) {
        walkElements(el.elements);
      }
    }
  };
  walkElements(quotaCard.body.elements);
  assert.ok(retryButtons.some((v) => v.action === 'switch_and_retry' && v.harnessId === 'opencode'));
  assert.equal(retryButtons.some((v) => v.harnessId === 'codex'), false);
  assert.equal(retryButtons.some((v) => v.harnessId === 'kimi'), false);

  const opencodeBtnVal = retryButtons.find((v) => v.harnessId === 'opencode');
  assert.ok(opencodeBtnVal.pendingPromptId);

  // Step 5: Click `switch_and_retry` to opencode -> fast sync response + async rerun with full context
  const replyCountBeforeRetry = sentTexts.length;
  const clickStart = Date.now();
  const cardResp = bot.handleCardAction({
    chatId: 'oc_e2e_chat',
    operatorOpenId: 'ou_owner',
    value: opencodeBtnVal,
  });
  const clickLatencyMs = Date.now() - clickStart;
  assert.ok(clickLatencyMs < 1000, `card callback should respond fast, took ${clickLatencyMs}ms`);
  assert.equal(cardResp.toast.type, 'success');
  assert.ok(cardResp.card);
  assert.equal(bot.getActiveHarnessId('oc_e2e_chat'), 'opencode');

  await waitUntil(() => sentTexts.length > replyCountBeforeRetry);
  const opencodeCall = harnessCalls[harnessCalls.length - 1];
  assert.equal(opencodeCall.harnessId, 'opencode');
  assert.match(opencodeCall.prompt, /\[跨模型上下文接力 \/ Context Handoff\]/);
  assert.match(opencodeCall.prompt, /DRAGON-42/);
  assert.match(opencodeCall.prompt, /并发修复建议/);
  assert.match(sentTexts[sentTexts.length - 1], /OpenCode 接力回复/);

  // Step 6: Wire real Doubao MCP HTTP server (/mcp) with Bearer + x-aily-jwt
  const bearerToken = 'e2e-doubao-bearer-token-999';
  const ailySecret = 'e2e-aily-jwt-secret-999';
  const handlers = createDoubaoMcpHandlers({
    config: mcpOnlyCfg,
    store,
    runner,
    bot,
    ledger,
    getHarnesses: () => bot.getHarnesses(),
    logger: createNoopLogger(),
  });
  const mcp = createDoubaoMcpServer({
    host: '127.0.0.1',
    port: 0,
    bearerToken,
    ailyJwtSecret: ailySecret,
    handlers,
    logger: createNoopLogger(),
  });
  const addr = await mcp.start();
  t.after(async () => {
    await mcp.close();
  });

  const jwt = signHs256Jwt(
    {
      user_id: 'ou_doubao_leader',
      tenant_id: 'tenant_e2e',
      employee_no: 'EMP007',
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    ailySecret,
  );
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bearerToken}`,
    'x-aily-jwt': jwt,
  };

  // 6a. list_local_harnesses over POST /mcp
  const listRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_local_harnesses', arguments: {} },
    }),
  });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.result.isError, false);
  assert.equal(listJson.result.structuredContent.readyCount, 4);
  assert.equal(listJson.result.structuredContent.activeHarness, 'opencode');

  // 6b. chat_with_harness over POST /mcp (using existing Feishu chatKey inherits all 4 rounds!)
  const mcpChatRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'chat_with_harness',
        arguments: {
          chatKey: 'oc_e2e_chat',
          message: '豆包工作追问：刚刚 OpenCode 接力完之后的下一步是什么？',
        },
      },
    }),
  });
  assert.equal(mcpChatRes.status, 200);
  const mcpChatJson = await mcpChatRes.json();
  assert.equal(mcpChatJson.result.isError, false);
  assert.equal(mcpChatJson.result.structuredContent.ok, true);
  assert.equal(mcpChatJson.result.structuredContent.harnessId, 'opencode');
  assert.match(mcpChatJson.result.structuredContent.reply, /OpenCode 接力回复/);

  // 6c. analyze_bug_readonly + list_pending_bug_plans + apply_approved_bug_fix over /mcp
  const bugAnalyzeRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'analyze_bug_readonly',
        arguments: {
          description: '数据库连接池在高并发下报获取连接超时',
          repoPath: repoDir,
          harnessId: 'agy',
        },
      },
    }),
  });
  const bugAnalyzeJson = await bugAnalyzeRes.json();
  assert.equal(bugAnalyzeJson.result.isError, false);
  assert.equal(bugAnalyzeJson.result.structuredContent.bugId, 'BUG-001');
  assert.equal(bugAnalyzeJson.result.structuredContent.readonlyVerified, true);

  const pendingRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'list_pending_bug_plans',
        arguments: { markReported: true },
      },
    }),
  });
  const pendingJson = await pendingRes.json();
  assert.equal(pendingJson.result.structuredContent.count, 1);
  assert.equal(pendingJson.result.structuredContent.bugs[0].bugId, 'BUG-001');

  // Unconfirmed fix must be blocked by approval guard
  const blockedFixRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'apply_approved_bug_fix',
        arguments: { bugId: 'BUG-001', confirmedByUser: false },
      },
    }),
  });
  const blockedFixJson = await blockedFixRes.json();
  assert.equal(blockedFixJson.result.structuredContent.ok, false);
  assert.match(blockedFixJson.result.structuredContent.error, /安全拦截/);
});
