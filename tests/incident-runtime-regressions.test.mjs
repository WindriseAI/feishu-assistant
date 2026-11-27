import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyRunner, FEISHU_ASSISTANT_CONTEXT_HINT } from '../src/agy-runner.mjs';
import { FeishuAgyBot, extractDiagnosisTargetQuery } from '../src/bot.mjs';
import { extractCardAction } from '../src/feishu.mjs';
import {
  createStreamingOutputAdapter,
  extractStreamDeltaFromJsonEvent,
  parseHarnessOutput,
} from '../src/harnesses/adapters.mjs';
import { CustomHarnessStore } from '../src/harnesses/custom-store.mjs';
import { askReadyAiForDiagnosis, runHarnessDiagnostics } from '../src/harnesses/diagnostic-doctor.mjs';
import { BotStore } from '../src/store.mjs';

function createNoopLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

test('OMP/Pi, OpenCode, Anthropic and Gemini thinking/reasoning events are completely stripped from streaming & final output', () => {
  const ompJsonl = [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-omp-1' }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } }),
    JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Keep it short, one or two paragraphs. Answer first.',
      },
    }),
    JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_end',
        contentIndex: 0,
        content: 'Keep it short, one or two paragraphs. Answer first.',
      },
    }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 1 } }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: '9.9 更大，' } }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: '因为 9.90 > 9.11。' } }),
    JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: '9.9 更大，因为 9.90 > 9.11。' },
    }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Keep it short, one or two paragraphs. Answer first.' },
          { type: 'text', text: '9.9 更大，因为 9.90 > 9.11。' },
        ],
        usage: { input: 100, output: 12, totalTokens: 112 },
      },
    }),
  ].join('\n');

  const streamed = [];
  const adapter = createStreamingOutputAdapter(
    (chunk, stream) => {
      if (stream === 'stdout' && chunk) streamed.push(chunk);
    },
    { structuredJsonStdout: true },
  );
  adapter.push(`${ompJsonl}\n`, 'stdout');
  adapter.flush();

  assert.equal(streamed.join(''), '9.9 更大，因为 9.90 > 9.11。');
  assert.equal(streamed.join('').includes('Keep it short'), false);

  const parsed = parseHarnessOutput({ harnessId: 'omp', exitCode: 0, stdout: ompJsonl });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.text, '9.9 更大，因为 9.90 > 9.11。');
  assert.equal(parsed.text.includes('Keep it short'), false);
  assert.equal(parsed.nativeSessionId, 'sess-omp-1');
  assert.equal(parsed.usage?.totalTokens, 112);

  // OpenCode reasoning part vs text part
  assert.equal(
    extractStreamDeltaFromJsonEvent({ type: 'reasoning', part: { type: 'reasoning', text: 'hidden chain of thought' } }),
    '',
  );
  assert.equal(
    extractStreamDeltaFromJsonEvent({ type: 'text', part: { type: 'text', text: '可见回复' } }),
    '可见回复',
  );

  // Anthropic thinking_delta vs text_delta
  assert.equal(
    extractStreamDeltaFromJsonEvent({ type: 'content_block_delta', delta: { type: 'thinking_delta', text: 'secret thought' } }),
    '',
  );
  assert.equal(
    extractStreamDeltaFromJsonEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '正常回答' } }),
    '正常回答',
  );

  // Gemini thought:true block filtered in assistant content array
  const geminiEvent = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Internal reasoning...', thought: true },
      { type: 'text', text: '最终结论' },
    ],
  };
  assert.equal(extractStreamDeltaFromJsonEvent(geminiEvent), '最终结论');
});

test('AgyRunner.chat injects accurate Feishu command hints unless skipped for internal diagnostics', async () => {
  const captured = [];
  const runner = new AgyRunner(
    { defaultHarness: 'omp', chatAllowEdits: false, agyChatTimeout: '30s' },
    {
      logger: createNoopLogger(),
      harnesses: [{ id: 'omp', name: 'OMP', installed: true, ready: true }],
      runHarnessTask: async (opts) => {
        captured.push(opts.prompt);
        return { ok: true, text: '收到', nativeSessionId: 's1', usage: null };
      },
    },
  );

  await runner.chat({ prompt: '现在能用什么指令？', harnessId: 'omp' });
  assert.equal(captured.length, 1);
  assert.ok(captured[0].includes(FEISHU_ASSISTANT_CONTEXT_HINT));
  assert.match(captured[0], /设置/);
  assert.match(captured[0], /切换AI/);
  assert.match(captured[0], /换目录/);
  assert.match(captured[0], /历史/);
  assert.match(captured[0], /自检/);
  assert.match(captured[0], /用量/);
  assert.match(captured[0], /停止/);

  await runner.chat({ prompt: '内部诊断摘要', harnessId: 'omp', skipFeishuPromptHint: true });
  assert.equal(captured[1].includes('【飞书助手环境说明】'), false);
});

test('Bot command routing maps AI/settings/doctor shortcuts accurately and never leaks web ghost buttons or fake 0-AI message in Feishu', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-incident-bot-'));
  try {
    const store = new BotStore({ dataDir: tmpDir });
    const customStore = new CustomHarnessStore({ dataDir: tmpDir });
    const sentCards = [];
    const sentTexts = [];
    const feishu = {
      getConnectionState: () => '已连接',
      async sendCard(chatId, card) {
        sentCards.push({ chatId, card });
        return { data: { message_id: `om_c_${sentCards.length}` } };
      },
      async replyCard(messageId, card) {
        sentCards.push({ replyTo: messageId, card });
        return { data: { message_id: `om_c_${sentCards.length}` } };
      },
      async sendText(chatId, text) {
        sentTexts.push({ chatId, text });
        return { data: { message_id: `om_t_${sentTexts.length}` } };
      },
      async replyText(messageId, text) {
        sentTexts.push({ replyTo: messageId, text });
        return { data: { message_id: `om_t_${sentTexts.length}` } };
      },
      async patchCard() {
        return { code: 0 };
      },
    };

    const readyHarnesses = [
      { id: 'agy', name: 'Antigravity', installed: true, ready: true },
      { id: 'codex', name: 'Codex', installed: true, ready: true },
      { id: 'claude', name: 'Claude', installed: true, ready: true },
      { id: 'omp', name: 'OMP', installed: true, ready: true },
    ];

    const discoverCalls = [];
    const sessionCmdCalls = [];

    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'solo', defaultHarness: 'omp', dataDir: tmpDir },
      feishu,
      store,
      customStore,
      harnesses: readyHarnesses,
      runner: {
        getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
        chat: async () => ({ ok: false, reply: '' }), // Force fallback advice to verify real readyHarnesses handling
      },
      scheduler: { getNextRunLabel: () => '明天 09:00' },
      discoverHarnessesFn: async (opts) => {
        discoverCalls.push(opts);
        return readyHarnesses;
      },
      runHarnessDiagnosticsFn: async (opts) =>
        runHarnessDiagnostics({
          ...opts,
          platform: 'win32',
          env: { PATH: 'C:\\Windows\\System32' },
          homeDir: tmpDir,
          existsSync: () => false,
          readdirSync: () => [],
          probePortFn: async () => false,
        }),
      askReadyAiForDiagnosisFn: askReadyAiForDiagnosis,
      workspacePlugin: {
        commands: {
          '/sessions': async (opts) => {
            sessionCmdCalls.push(opts);
            return { text: 'sessions-ok' };
          },
          '/repo': async () => ({ text: 'repo-ok' }),
        },
        cardActions: {
          switch_repo: async (act) => ({ toast: { type: 'success', content: `switched:${act.value.repoId}` } }),
          resume_native_session: async (act) => ({ toast: { type: 'success', content: `resumed:${act.value.sessionRef}` } }),
        },
      },
      logger: createNoopLogger(),
    });

    // 1. All AI switcher slash & Chinese aliases route to AI selector card (NOT diagnostic card)
    for (const cmd of ['/ai', '/harness', '/harnesses', '/model', '/models', '切换AI', '换AI', '选AI']) {
      const before = sentCards.length;
      await bot.handleMessage({
        messageId: `om_ai_${cmd}`,
        chatId: 'oc_dm',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_owner',
        text: cmd,
      });
      assert.equal(sentCards.length, before + 1, `Expected card for ${cmd}`);
      const title = sentCards[sentCards.length - 1].card.header.title.content;
      assert.match(title, /换个 AI 回答/, `Command ${cmd} misrouted to ${title}`);
    }

    // 2. Settings aliases route to config card; status aliases route to status card
    for (const cmd of ['设置', '/settings', '/config']) {
      const before = sentCards.length;
      await bot.handleMessage({
        messageId: `om_cfg_${cmd}`,
        chatId: 'oc_dm',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_owner',
        text: cmd,
      });
      assert.equal(sentCards.length, before + 1, `Expected card for ${cmd}`);
      const title = sentCards[sentCards.length - 1].card.header.title.content;
      assert.match(title, /助手设置/, `Command ${cmd} misrouted to ${title}`);
    }
    for (const cmd of ['/status', '状态']) {
      const before = sentCards.length;
      await bot.handleMessage({
        messageId: `om_st_${cmd}`,
        chatId: 'oc_dm',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_owner',
        text: cmd,
      });
      assert.equal(sentCards.length, before + 1, `Expected status card for ${cmd}`);
      const title = sentCards[sentCards.length - 1].card.header.title.content;
      assert.match(title, /助手状态/, `Command ${cmd} misrouted to ${title}`);
    }

    // 3. '历史' routes to sessions command
    await bot.handleMessage({
      messageId: 'om_hist',
      chatId: 'oc_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '历史',
    });
    assert.equal(sessionCmdCalls.length, 1);

    // 4. Bare '/doctor', '自检', '问诊' run full machine checkup with real readyHarnesses, zero ghost buttons, zero placeholder
    assert.equal(extractDiagnosisTargetQuery('/doctor'), '');
    assert.equal(extractDiagnosisTargetQuery('自检'), '');
    assert.equal(extractDiagnosisTargetQuery('问诊'), '');
    assert.match(extractDiagnosisTargetQuery('自检 kimi').toLowerCase(), /kimi/);

    for (const cmd of ['/doctor', '自检', '问诊']) {
      const before = sentCards.length;
      await bot.handleMessage({
        messageId: `om_doc_${cmd}`,
        chatId: 'oc_dm',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_owner',
        text: cmd,
      });
      assert.equal(sentCards.length, before + 1);
      const cardJson = JSON.stringify(sentCards[sentCards.length - 1].card);
      assert.match(cardJson, /电脑上的 AI 检查结果/);
      assert.match(cardJson, /共 4 款/);
      assert.equal(cardJson.includes('你想连的 AI 工具'), false, 'Must never output placeholder literal');
      assert.equal(cardJson.includes('目前电脑上还没有已登录的可用 AI'), false, 'Must never lie when ready AIs exist');
      assert.equal(cardJson.includes('通过接口密钥添加'), false, 'Feishu card must not show web ghost button');
      assert.equal(cardJson.includes('手动指定路径'), false, 'Feishu card must not show web ghost button');
      assert.match(cardJson, /open_harness_selector/);
    }
    assert.ok(discoverCalls.some((c) => c.customStore === customStore && c.dataDir === tmpDir));

    // 5. Targeted '自检 kimi' diagnoses Kimi specifically without web ghost button wording
    await bot.handleMessage({
      messageId: 'om_doc_kimi',
      chatId: 'oc_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '自检 kimi',
    });
    const kimiCardJson = JSON.stringify(sentCards[sentCards.length - 1].card);
    assert.match(kimiCardJson, /Kimi/);
    assert.equal(kimiCardJson.includes('通过接口密钥添加'), false);
    assert.equal(kimiCardJson.includes('手动指定路径'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractCardAction and FeishuAgyBot.handleCardAction support select_static for AI, repo, session, and permission switches', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-select-static-'));
  try {
    const store = new BotStore({ dataDir: tmpDir });
    const repoSwitchCalls = [];
    const sessionResumeCalls = [];

    const extracted = extractCardAction({
      event_id: 'evt_sel_1',
      context: { open_message_id: 'om_1', open_chat_id: 'oc_dm' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'select_static',
        name: 'select_harness',
        option: 'codex',
        value: { action: 'switch_harness', from: 'config' },
      },
    });
    assert.equal(extracted.tag, 'select_static');
    assert.equal(extracted.option, 'codex');
    assert.equal(extracted.name, 'select_harness');

    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'solo', defaultHarness: 'agy', dataDir: tmpDir },
      feishu: { getConnectionState: () => '已连接', patchCard: async () => ({ code: 0 }), sendCard: async () => ({}) },
      store,
      harnesses: [
        { id: 'agy', name: 'Antigravity', installed: true, ready: true },
        { id: 'codex', name: 'Codex', installed: true, ready: true },
      ],
      workspacePlugin: {
        cardActions: {
          switch_repo: async (act) => {
            repoSwitchCalls.push(act.value.repoId);
            return { toast: { type: 'success', content: 'ok' } };
          },
          resume_native_session: async (act) => {
            sessionResumeCalls.push(act.value.sessionRef);
            return { toast: { type: 'success', content: 'ok' } };
          },
        },
      },
      logger: createNoopLogger(),
    });

    // 1. select_static switch AI
    const aiRes = bot.handleCardAction(extracted);
    assert.equal(aiRes.toast.type, 'success');
    assert.equal(bot.getActiveHarnessId('oc_dm'), 'codex');

    // 2. select_static switch permission level (edits / readonly)
    const editRes = bot.handleCardAction({
      chatId: 'oc_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      tag: 'select_static',
      option: 'edits',
      value: { action: 'switch_permission', from: 'config' },
    });
    assert.equal(editRes.toast.type, 'success');
    assert.equal(bot.getEffectiveChatAllowEdits('oc_dm'), true);

    const roRes = bot.handleCardAction({
      chatId: 'oc_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      tag: 'select_static',
      option: 'readonly',
      value: { action: 'switch_permission', from: 'config' },
    });
    assert.equal(roRes.toast.type, 'success');
    assert.equal(bot.getEffectiveChatAllowEdits('oc_dm'), false);

    // 3. select_static switch repo
    const repoRes = bot.handleCardAction({
      chatId: 'oc_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      tag: 'select_static',
      option: 'repo_demo_1',
      value: { action: 'switch_repo' },
    });
    assert.equal(repoRes.toast.type, 'info');

    // 4. select_static resume native session
    const sessRes = bot.handleCardAction({
      chatId: 'oc_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      tag: 'select_static',
      option: 'sess_native_42',
      value: { action: 'select_session' },
    });
    assert.equal(sessRes.toast.type, 'info');

    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(repoSwitchCalls, ['repo_demo_1']);
    assert.deepEqual(sessionResumeCalls, ['sess_native_42']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
