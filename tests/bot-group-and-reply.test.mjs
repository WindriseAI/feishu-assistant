import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeishuAgyBot, detectBugFeedbackIntent } from '../src/bot.mjs';
import { buildCancelledCard, buildWorkingProgressCard } from '../src/cards.mjs';
import { loadConfig, resolveDefaultWorkDir } from '../src/config.mjs';
import { FeishuBridge, extractIncomingMessage, isBotMentioned, stripMentions } from '../src/feishu.mjs';
import { createNoopLogger } from '../src/logger.mjs';
import { BotStore } from '../src/store.mjs';
import { validateSummaryCardPayload } from './contract-schema.test.mjs';

function createTempEnv(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-group-reply-'));
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { tmpDir, dataDir, repoDir };
}

function createFakeFeishu(tmpDir) {
  const reactionsAdded = [];
  const reactionsRemoved = [];
  const sentTexts = [];
  const repliedTexts = [];
  const sentCards = [];
  const repliedCards = [];
  const patchedCards = [];
  const userTexts = [];
  const userCards = [];
  let cardSeq = 0;

  return {
    userTexts,
    userCards,
    reactionsAdded,
    reactionsRemoved,
    sentTexts,
    repliedTexts,
    sentCards,
    repliedCards,
    patchedCards,
    bridge: {
      getConnectionState: () => '已连接',
      downloadMessageAttachments: async (_msgId, atts) => {
        const saved = atts.map((a, idx) => ({
          ...a,
          localPath: path.join(tmpDir, `att_${idx}_${a.fileName || 'file.png'}`),
        }));
        return {
          saved,
          skipped: [],
          paths: saved.map((s) => s.localPath),
        };
      },
      addMessageReaction: async (messageId, emojiType) => {
        const reactionId = `react_${reactionsAdded.length + 1}`;
        reactionsAdded.push({ messageId, emojiType, reactionId });
        return reactionId;
      },
      removeMessageReaction: async (messageId, reactionId) => {
        reactionsRemoved.push({ messageId, reactionId });
        return true;
      },
      sendText: async (chatId, text) => {
        sentTexts.push({ chatId, text });
        return { code: 0, data: { message_id: `om_txt_${sentTexts.length}` } };
      },
      replyText: async (messageId, text, options) => {
        repliedTexts.push({ messageId, text, options });
        return { code: 0, data: { message_id: `om_rtxt_${repliedTexts.length}` } };
      },
      sendCard: async (chatId, card) => {
        cardSeq += 1;
        const messageId = `om_card_${cardSeq}`;
        sentCards.push({ chatId, card, messageId });
        return { code: 0, data: { message_id: messageId } };
      },
      replyCard: async (messageId, card, options) => {
        cardSeq += 1;
        const outId = `om_rcard_${cardSeq}`;
        repliedCards.push({ replyTo: messageId, card, options, messageId: outId });
        return { code: 0, data: { message_id: outId } };
      },
      updateCardMessage: async (messageId, card) => {
        patchedCards.push({ messageId, card });
        return { code: 0, data: { message_id: messageId } };
      },
      sendTextToUser: async (openId, text) => {
        userTexts.push({ openId, text });
        return { code: 0, data: { message_id: `om_utxt_${userTexts.length}` } };
      },
      sendCardToUser: async (openId, card) => {
        cardSeq += 1;
        userCards.push({ openId, card });
        return { code: 0, data: { message_id: `om_ucard_${cardSeq}` } };
      },
    },
  };
}

test('ops/feishu-permissions.json includes reaction write and group @mention scopes', () => {
  const perms = JSON.parse(
    fs.readFileSync(path.resolve('ops/feishu-permissions.json'), 'utf8'),
  );
  assert.ok(Array.isArray(perms?.scopes?.tenant));
  assert.ok(perms.scopes.tenant.includes('im:message.reactions:write_only'));
  assert.ok(perms.scopes.tenant.includes('im:message.group_at_msg:readonly'));
});

test('FeishuBridge reaction & patch APIs call SDK endpoints and degrade silently on failure', async (t) => {
  const { dataDir } = createTempEnv(t);
  const calls = { create: [], del: [], patch: [] };
  let failReaction = false;

  const mockClient = {
    request: async () => ({ bot: { open_id: 'ou_bot_real', app_name: '研发助手' } }),
    im: {
      v1: {
        messageReaction: {
          create: async (req) => {
            calls.create.push(req);
            if (failReaction) throw new Error('scope missing');
            return { code: 0, data: { reaction_id: 'rx_001' } };
          },
          delete: async (req) => {
            calls.del.push(req);
            if (failReaction) throw new Error('already deleted');
            return { code: 0 };
          },
        },
        message: {
          patch: async (req) => {
            calls.patch.push(req);
            return { code: 0, data: { message_id: req.path.message_id } };
          },
        },
      },
    },
  };

  const bridge = new FeishuBridge(
    { feishuAppId: 'cli_test', feishuAppSecret: 'sec_test', dataDir },
    { client: mockClient, wsClient: { start: async () => {} }, logger: createNoopLogger() },
  );

  await bridge.fetchBotInfo();
  assert.deepEqual(bridge.getBotIdentity(), { openId: 'ou_bot_real', name: '研发助手' });

  const rxId = await bridge.addMessageReaction('om_1', 'Typing');
  assert.equal(rxId, 'rx_001');
  assert.equal(calls.create[0].path.message_id, 'om_1');
  assert.equal(calls.create[0].data.reaction_type.emoji_type, 'Typing');

  const removed = await bridge.removeMessageReaction('om_1', rxId);
  assert.equal(removed, true);
  assert.deepEqual(calls.del[0].path, { message_id: 'om_1', reaction_id: 'rx_001' });

  // Silent degradation when reaction API fails
  failReaction = true;
  assert.equal(await bridge.addMessageReaction('om_2', 'Typing'), '');
  assert.equal(await bridge.removeMessageReaction('om_2', 'rx_x'), false);

  // In-place card patch
  const card = buildWorkingProgressCard({ runId: 'run_1', chatId: 'oc_1', harnessLabel: 'AGY' });
  await bridge.updateCardMessage('om_card_1', card);
  assert.equal(calls.patch.length, 1);
  assert.equal(calls.patch[0].path.message_id, 'om_card_1');
  assert.equal(JSON.parse(calls.patch[0].data.content).schema, '2.0');
});

test('extractIncomingMessage strictly identifies bot mentions in group chats and strips @_user_x', () => {
  const botId = { openId: 'ou_bot', name: '小助手' };

  // 1. Group message with NO mentions must NOT set mentionedBot=true
  const noMention = extractIncomingMessage(
    {
      message: {
        message_id: 'om_g1',
        chat_id: 'oc_g1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '大家中午吃什么' }),
        mentions: [],
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_colleague' } },
    },
    botId,
  );
  assert.equal(noMention.mentionedBot, false);

  // 2. Group message mentioning @_all must NOT trigger bot
  const atAll = extractIncomingMessage(
    {
      message: {
        message_id: 'om_g2',
        chat_id: 'oc_g1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_all 今天发版注意回归' }),
        mentions: [{ key: '@_all', id: { open_id: 'all' }, name: '所有人' }],
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_colleague' } },
    },
    botId,
  );
  assert.equal(atAll.mentionedBot, false);

  // 3. Group message mentioning another colleague must NOT trigger bot
  const atOther = extractIncomingMessage(
    {
      message: {
        message_id: 'om_g3',
        chat_id: 'oc_g1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 帮我看下 PR' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_zhangsan' }, name: '张三' }],
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_colleague' } },
    },
    botId,
  );
  assert.equal(atOther.mentionedBot, false);

  // 4. Group message explicitly mentioning bot triggers and strips placeholder cleanly
  const atBot = extractIncomingMessage(
    {
      message: {
        message_id: 'om_g4',
        chat_id: 'oc_g1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 帮我查下登录接口 500 报错' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小助手' }],
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_colleague' } },
    },
    botId,
  );
  assert.equal(atBot.mentionedBot, true);
  assert.equal(atBot.text, '帮我查下登录接口 500 报错');

  // 5. Post message with `at` node + image detects bot mention and extracts image
  const postAtBot = extractIncomingMessage(
    {
      message: {
        message_id: 'om_g5',
        chat_id: 'oc_g1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [
                { tag: 'at', user_id: 'ou_bot', user_name: '小助手' },
                { tag: 'text', text: ' 页面白屏报错了，见截图' },
              ],
              [{ tag: 'img', image_key: 'img_bug_01' }],
            ],
          },
        }),
        mentions: [],
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_colleague' } },
    },
    botId,
  );
  assert.equal(postAtBot.mentionedBot, true);
  assert.equal(postAtBot.text, '页面白屏报错了，见截图');
  assert.deepEqual(postAtBot.imageKeys, ['img_bug_01']);

  assert.equal(isBotMentioned([], botId), false);
  assert.equal(stripMentions('@_user_1   hello @_user_2', [], botId), 'hello');
});

test('Fast reply uses Typing reaction with zero redundant ack bubble and zero progress card', async (t) => {
  const { tmpDir, dataDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);

  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_user', targetRepo: '', defaultDmMode: 'chat', chatAllowEdits: false, dataDir },
    store,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async () => ({ ok: true, reply: '这是干净的正式回复。', conversationId: 'conv-fast' }),
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 300,
  });

  await bot.handleMessage({
    messageId: 'om_fast_1',
    chatId: 'oc_dm_fast',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '今天天气不错，给我总结一下 ESM 模块特点',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });

  // Reaction added immediately and removed after completion
  assert.equal(feishu.reactionsAdded.length, 1);
  assert.equal(feishu.reactionsAdded[0].emojiType, 'Typing');
  assert.equal(feishu.reactionsRemoved.length, 1);
  assert.equal(feishu.reactionsRemoved[0].reactionId, feishu.reactionsAdded[0].reactionId);

  // Zero redundant "收到，正在问本机..." bubble and zero intermediate progress cards
  assert.equal(feishu.repliedTexts.length, 0);
  assert.equal(feishu.sentCards.length, 0);
  assert.equal(feishu.patchedCards.length, 0);
  assert.equal(feishu.sentTexts.length, 1);
  assert.equal(feishu.sentTexts[0].text, '这是干净的正式回复。');
  assert.equal(
    feishu.sentTexts.some((m) => m.text.includes('收到，正在')),
    false,
  );
});

test('Slow reply shows single progress card with stop button and patches it in-place on completion', async (t) => {
  const { tmpDir, dataDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);

  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_user', targetRepo: '', defaultDmMode: 'chat', chatAllowEdits: false, dataDir },
    store,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async () => {
        await new Promise((r) => setTimeout(r, 90));
        return { ok: true, reply: '耗时较长的完整分析结论。', conversationId: 'conv-slow' };
      },
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 25,
  });

  await bot.handleMessage({
    messageId: 'om_slow_1',
    chatId: 'oc_dm_slow',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '帮我梳理一下微服务架构拆分原则',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });

  // Exactly 1 progress card sent, then replaced in-place via updateCardMessage
  assert.equal(feishu.sentTexts.length, 0);
  assert.equal(feishu.sentCards.length, 1);
  const progressCard = feishu.sentCards[0].card;
  assert.equal(progressCard.schema, '2.0');
  assert.equal(progressCard.config.update_multi, true);
  const stopBtn = progressCard.body.elements[1].columns[0].elements[0];
  assert.equal(stopBtn.tag, 'button');
  assert.equal(stopBtn.element_id, 'btn_stop_run');
  assert.equal(stopBtn.behaviors[0].type, 'callback');
  assert.equal(stopBtn.behaviors[0].value.action, 'cancel_active_run');
  assert.equal(stopBtn.behaviors[0].value.chatId, 'oc_dm_slow');
  assert.ok(stopBtn.behaviors[0].value.runId);

  assert.equal(feishu.patchedCards.length, 1);
  assert.equal(feishu.patchedCards[0].messageId, feishu.sentCards[0].messageId);
  assert.match(feishu.patchedCards[0].card.body.elements[0].content, /耗时较长的完整分析结论/);
  assert.equal(
    validateSummaryCardPayload(feishu.patchedCards[0].card, { allowReadOnlyCard: true }).ok,
    true,
  );

  // Typing reaction cleaned up
  assert.equal(feishu.reactionsRemoved.length, 1);
});

test('Emergency stop button (cancel_active_run) and /stop command abort active run cleanly', async (t) => {
  const { tmpDir, dataDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);
  let killCount = 0;
  let resolveRun1;
  let rejectRun2;

  let callIndex = 0;
  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_user', targetRepo: '', defaultDmMode: 'chat', chatAllowEdits: false, dataDir },
    store,
    runner: {
      getQueueStatus: () => ({ running: true, activeTask: '对话中', queueLength: 0, maxQueueLength: 20 }),
      killActiveProcesses: async () => {
        killCount += 1;
      },
      chat: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          return new Promise((resolve) => {
            resolveRun1 = resolve;
          });
        }
        return new Promise((_resolve, reject) => {
          rejectRun2 = reject;
        });
      },
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 20,
  });

  // Case A: Stop via card button
  const run1Promise = bot.handleMessage({
    messageId: 'om_stop_btn_1',
    chatId: 'oc_stop_1',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '深度分析一份很长的材料',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(feishu.sentCards.length, 1);
  const stopBtnValue =
    feishu.sentCards[0].card.body.elements[1].columns[0].elements[0].behaviors[0].value;
  assert.equal(stopBtnValue.action, 'cancel_active_run');

  // Unrelated third party cannot force-stop owner's P2P task under group_collab or solo mode
  const thirdPartyStopGroupCollab = bot.handleCardAction({
    chatId: 'oc_stop_1',
    operatorOpenId: 'ou_colleague',
    value: stopBtnValue,
  });
  assert.equal(thirdPartyStopGroupCollab.toast.type, 'warning');
  assert.equal(killCount, 0);

  bot.setAccessMode('solo');
  const thirdPartyStopSolo = bot.handleCardAction({
    chatId: 'oc_stop_1',
    operatorOpenId: 'ou_colleague',
    value: stopBtnValue,
  });
  assert.equal(thirdPartyStopSolo.toast.type, 'warning');
  assert.equal(killCount, 0);
  bot.setAccessMode('group_collab');

  const cardResp = bot.handleCardAction({
    chatId: 'oc_stop_1',
    operatorOpenId: 'ou_user',
    value: stopBtnValue,
  });
  assert.equal(cardResp.toast.type, 'info');
  assert.match(cardResp.toast.content, /已停止/);
  assert.equal(cardResp.card.data.header.template, 'grey');
  assert.equal(
    validateSummaryCardPayload(cardResp.card.data, { allowReadOnlyCard: true }).ok,
    true,
  );

  // Double-clicking stop is idempotent
  const dupStop = bot.handleCardAction({
    chatId: 'oc_stop_1',
    operatorOpenId: 'ou_user',
    value: stopBtnValue,
  });
  assert.match(dupStop.toast.content, /已结束或已停止/);

  // Even when underlying promise resolves late, bot must NOT send any late answer
  resolveRun1({ ok: true, reply: '迟到的回答不应发出', conversationId: 'conv-late' });
  await run1Promise;
  assert.equal(killCount, 1);
  assert.equal(feishu.sentTexts.length, 0);
  assert.equal(feishu.patchedCards.length, 0);
  assert.equal(feishu.reactionsRemoved.length, 1);

  // Case B: Stop via /stop slash command
  const run2Promise = bot.handleMessage({
    messageId: 'om_stop_cmd_1',
    chatId: 'oc_stop_2',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '再跑一个慢任务',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  await new Promise((r) => setTimeout(r, 45));
  await bot.handleMessage({
    messageId: 'om_stop_cmd_2',
    chatId: 'oc_stop_2',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '/stop',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  rejectRun2(new Error('killed by SIGTERM'));
  await run2Promise;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(killCount, 2);
  assert.equal(feishu.patchedCards.length, 1);
  assert.equal(feishu.patchedCards[0].card.header.title.content, '已停止本次任务');
  assert.equal(feishu.sentTexts.length, 0);

  // /stop when idle replies cleanly
  await bot.handleMessage({
    messageId: 'om_stop_idle',
    chatId: 'oc_stop_2',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '/stop',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.match(feishu.repliedTexts[feishu.repliedTexts.length - 1].text, /没有正在执行的任务/);
  assert.equal(buildCancelledCard().schema, '2.0');
});

test('Group chat ignores unmentioned messages, lets colleagues ask via thread reply, auto-triggers read-only bug analysis + approval card, and enforces separate code approver', async (t) => {
  const { tmpDir, dataDir, repoDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);
  const chatCalls = [];
  const analyzeCalls = [];
  const fixCalls = [];

  const bot = new FeishuAgyBot({
    config: {
      targetRepo: repoDir,
      defaultDmMode: 'chat',
      chatAllowEdits: false,
      allowedUserIds: ['ou_owner'],
      codeApproverUserIds: ['ou_approver'],
      dataDir,
    },
    store,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async (params) => {
        if (String(params?.prompt || '').startsWith('【消息分类】')) return { ok: true, reply: '{"category":"question"}' };
        chatCalls.push(params);
        return { ok: true, reply: '群聊正常回答', conversationId: 'conv-grp' };
      },
      analyzeBug: async (bug, opts) => {
        analyzeCalls.push({ bug, opts });
        return {
          plan: {
            summary: '订单提交空指针异常',
            rootCause: 'src/order.mjs 未判空',
            fixPlan: '补充空值保护与单测',
            files: ['src/order.mjs'],
            risk: 'low',
          },
          conversationId: 'conv-bug-auto',
          usage: { total_tokens: 300 },
        };
      },
      fixBug: async (bug, opts) => {
        fixCalls.push({ bug, opts });
        return {
          branch: 'fix/bug-001-order',
          worktreePath: '/tmp/wt-order',
          changedFiles: ['M src/order.mjs'],
          diffStat: ' src/order.mjs | 2 ++',
          responseSummary: '已修复',
          conversationId: 'conv-fix-1',
          usage: { total_tokens: 400 },
          finishedAt: new Date().toISOString(),
        };
      },
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 500,
  });

  // 1. Unmentioned chatter & unknown slash text in group are silently ignored
  await bot.handleMessage({
    messageId: 'om_g_ignore_1',
    chatId: 'oc_team_group',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_colleague',
    text: '线上刚刚报错 500 了，谁看下',
    imageKeys: [],
    attachments: [],
    mentionedBot: false,
  });
  await bot.handleMessage({
    messageId: 'om_g_ignore_2',
    chatId: 'oc_team_group',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_colleague',
    text: '/unknown_tool foo',
    imageKeys: [],
    attachments: [],
    mentionedBot: false,
  });
  assert.equal(chatCalls.length, 0);
  assert.equal(analyzeCalls.length, 0);
  assert.equal(feishu.reactionsAdded.length, 0);
  assert.equal(feishu.sentTexts.length, 0);
  assert.equal(feishu.repliedTexts.length, 0);

  // 2. Colleague @mentions bot with normal question -> allowed despite allowedUserIds=['ou_owner'], replies in thread!
  await bot.handleMessage({
    messageId: 'om_g_ask_1',
    chatId: 'oc_team_group',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_colleague',
    text: '@_user_1 帮我解释一下 TypeError 是什么意思',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(chatCalls.length, 1);
  assert.equal(analyzeCalls.length, 0);
  assert.equal(chatCalls[0].prompt.includes('@_user_1'), false);
  assert.equal(feishu.repliedTexts.length, 1);
  assert.equal(feishu.repliedTexts[0].messageId, 'om_g_ask_1');
  assert.deepEqual(feishu.repliedTexts[0].options, { replyInThread: true });

  // 3. 需求变更：同事在群里报 bug -> 群里只简短确认一句；只读排查在后台跑，方案和审批卡私发负责人。
  await bot.handleMessage({
    messageId: 'om_g_bug_1',
    chatId: 'oc_team_group',
    chatType: 'group',
    msgType: 'post',
    senderOpenId: 'ou_colleague',
    text: '@_user_1 点提交订单报错 500 了，见截图',
    imageKeys: ['img_err_500'],
    attachments: [{ key: 'img_err_500', type: 'image', fileName: 'err500.png' }],
    mentionedBot: true,
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(analyzeCalls.length, 1);
  assert.equal(analyzeCalls[0].bug.imagePaths.length, 1);
  assert.match(analyzeCalls[0].bug.imagePaths[0], /err500\.png$/);
  assert.equal(fixCalls.length, 0); // strictly read-only until approved!
  // 群里：没有审批卡，只有一句简短确认，且不带文件名等内部信息
  assert.equal(feishu.repliedCards.length, 0);
  const groupAck = feishu.repliedTexts.find((r) => r.messageId === 'om_g_bug_1');
  assert.ok(groupAck, '群里应简短确认');
  assert.match(groupAck.text, /BUG-001/);
  assert.match(groupAck.text, /负责人/);
  assert.doesNotMatch(groupAck.text, /src\/order\.mjs/);
  assert.equal(feishu.sentCards.filter((c) => c.chatId === 'oc_team_group').length, 0);
  // 负责人私聊：收到带完整方案的审批卡
  assert.equal(feishu.userCards.length, 1);
  assert.equal(feishu.userCards[0].openId, 'ou_approver');
  const approvalCard = feishu.userCards[0].card;
  assert.match(JSON.stringify(approvalCard), /src\/order\.mjs/);
  assert.equal(
    validateSummaryCardPayload(approvalCard, {
      allowedActions: ['approve_bug', 'reject_bug', 'approve_all'],
    }).ok,
    true,
  );
  assert.equal(feishu.sentTexts.length, 0);

  // 4. Colleague clicking "同意修改" is rejected by separate codeApproverUserIds
  const denyResp = bot.handleCardAction({
    chatId: 'oc_team_group',
    operatorOpenId: 'ou_colleague',
    value: { action: 'approve_bug', bugId: 'BUG-001' },
  });
  assert.equal(denyResp.toast.type, 'warning');
  assert.match(denyResp.toast.content, /审批/);
  assert.equal(fixCalls.length, 0);

  // 5. 负责人在私聊卡片上点「同意修改」才动手；结果回到负责人私聊，原群只收到一句「修好了」
  const allowResp = bot.handleCardAction({
    chatId: 'oc_owner_p2p',
    chatType: 'p2p',
    operatorOpenId: 'ou_approver',
    value: { action: 'approve_bug', bugId: 'BUG-001' },
  });
  assert.equal(allowResp.toast.type, 'success');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fixCalls.length, 1);
  // 点按钮的会话是不是私聊拿不准时（卡片回调不带会话类型），结果卡按负责人 open_id 私发
  assert.ok(
    feishu.sentCards.some((c) => c.chatId === 'oc_owner_p2p') || feishu.userCards.length === 2,
    '修复结果发回负责人私聊',
  );
  assert.equal(feishu.sentCards.filter((c) => c.chatId === 'oc_team_group').length, 0);
  const groupDone = feishu.repliedTexts.filter((r) => r.messageId === 'om_g_bug_1').pop();
  assert.match(groupDone.text, /BUG-001 已经修好了/);
  assert.doesNotMatch(groupDone.text, /fix\/bug-001|order\.mjs/);
});

test('Natural-language bug without repoPath answers normally with gentle /repo hint, and daily chat images pass local paths to model', async (t) => {
  const { tmpDir, dataDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);
  const chatCalls = [];

  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_user', targetRepo: '', defaultDmMode: 'chat', chatAllowEdits: false, dataDir },
    store,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async (params) => {
        if (String(params?.prompt || '').startsWith('【消息分类】')) return { ok: true, reply: '{"category":"question"}' };
        chatCalls.push(params);
        return { ok: true, reply: '已查看内容并给出分析。', conversationId: 'conv-norepo' };
      },
      analyzeBug: async () => {
        throw new Error('analyzeBug should not be called when repoPath is empty');
      },
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 500,
  });

  // 1. Bug report without repo -> normal answer + gentle /repo hint
  await bot.handleMessage({
    messageId: 'om_norepo_1',
    chatId: 'oc_dm_norepo',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_user',
    text: '登录接口返回 500 报错了，帮我看下可能原因',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(chatCalls.length, 1);
  assert.equal(feishu.sentTexts.length, 1);
  assert.match(feishu.sentTexts[0].text, /已查看内容并给出分析/);
  assert.match(feishu.sentTexts[0].text, /\/repo/);

  // 2. Daily chat pure screenshot -> downloads image and forwards local path to runner.chat
  await bot.handleMessage({
    messageId: 'om_img_1',
    chatId: 'oc_dm_norepo',
    chatType: 'p2p',
    msgType: 'image',
    senderOpenId: 'ou_user',
    text: '',
    imageKeys: ['img_daily_1'],
    attachments: [{ key: 'img_daily_1', type: 'image', fileName: 'screen.png' }],
    mentionedBot: true,
  });
  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[1].imagePaths.length, 1);
  assert.match(chatCalls[1].imagePaths[0], /screen\.png$/);

  // Intent helper edge checks
  assert.equal(detectBugFeedbackIntent('帮我解释一下 TypeError 的含义'), false);
  assert.equal(detectBugFeedbackIntent('给出并发修复建议'), false);
  assert.equal(detectBugFeedbackIntent('TypeError: Cannot read properties of undefined'), true);
});

test('/model and /harness unify selector card, handle switch_model/switch_effort callbacks, and forward activeModel & activeEffort to runner', async (t) => {
  const { tmpDir, dataDir, repoDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);
  const chatCalls = [];
  const analyzeCalls = [];

  const bot = new FeishuAgyBot({
    config: { targetRepo: repoDir, defaultDmMode: 'chat', chatAllowEdits: false, dataDir },
    store,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async (params) => {
        if (String(params?.prompt || '').startsWith('【消息分类】')) return { ok: true, reply: '{"category":"question"}' };
        chatCalls.push(params);
        return { ok: true, reply: 'OK', conversationId: 'conv-m1' };
      },
      analyzeBug: async (bug, opts) => {
        analyzeCalls.push({ bug, opts });
        return {
          plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: ['a.js'], risk: 'low' },
          conversationId: 'conv-a1',
        };
      },
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 500,
  });

  // Both /model and /harness send selector card
  await bot.handleMessage({
    messageId: 'om_m1',
    chatId: 'oc_m',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_u',
    text: '/model',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  await bot.handleMessage({
    messageId: 'om_m2',
    chatId: 'oc_m',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_u',
    text: '/harness',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(feishu.sentCards.length, 2);
  assert.equal(feishu.sentCards[0].card.schema, '2.0');
  assert.equal(feishu.sentCards[1].card.schema, '2.0');

  // Card callbacks: switch_model & switch_effort (even when ledger has no setActiveModel/setActiveEffort)
  const modelResp = bot.handleCardAction({
    chatId: 'oc_m',
    operatorOpenId: 'ou_u',
    value: { action: 'switch_model', model: 'gemini-4-neon-high' },
  });
  assert.equal(modelResp.toast.type, 'success');
  assert.ok(modelResp.card?.data);

  const effortResp = bot.handleCardAction({
    chatId: 'oc_m',
    operatorOpenId: 'ou_u',
    value: { action: 'switch_effort', effort: 'high' },
  });
  assert.equal(effortResp.toast.type, 'success');
  assert.ok(effortResp.card?.data);

  // Subsequent chat & auto-bug calls receive activeModel and activeEffort
  await bot.handleMessage({
    messageId: 'om_m3',
    chatId: 'oc_m',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_u',
    text: '简单介绍一下事件循环',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(chatCalls[0].activeModel, 'gemini-4-neon-high');
  assert.equal(chatCalls[0].activeEffort, 'high');

  await bot.handleMessage({
    messageId: 'om_m4',
    chatId: 'oc_m',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_u',
    text: '支付接口报错 500 挂了，帮忙排查',
    imageKeys: [],
    attachments: [],
    mentionedBot: true,
  });
  assert.equal(analyzeCalls[0].opts.activeModel, 'gemini-4-neon-high');
  assert.equal(analyzeCalls[0].opts.activeEffort, 'high');
});

test('Group @mention slash gate (P2-4), isolated defaultWorkDir (P1-5), owner group privacy & path boundary (P0-4, P1-8), and syncGlobalTargetRepo (P2-2)', async (t) => {
  const { tmpDir, dataDir, repoDir } = createTempEnv(t);
  const altRepo = path.join(tmpDir, 'alt-repo');
  const nextGlobalRepo = path.join(tmpDir, 'next-global-repo');
  fs.mkdirSync(altRepo, { recursive: true });
  fs.mkdirSync(nextGlobalRepo, { recursive: true });

  // P1-5 & P2-4 & P2-5 config parsing
  const isolatedCfg = loadConfig({
    skipEnvFile: true,
    env: {
      DATA_DIR: dataDir,
      CODE_APPROVER_USER_IDS: 'ou_approver_1',
      ALLOW_UNMENTIONED_GROUP_SLASH: 'false',
    },
  });
  assert.notEqual(resolveDefaultWorkDir({ DATA_DIR: dataDir }), os.homedir());
  assert.equal(isolatedCfg.defaultWorkDir, path.join(dataDir, 'chat-workspace'));
  assert.ok(fs.existsSync(isolatedCfg.defaultWorkDir));
  assert.deepEqual(isolatedCfg.codeApproverUserIds, ['ou_approver_1']);
  assert.equal(isolatedCfg.allowUnmentionedGroupSlash, false);

  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);
  const capturedPrompts = [];
  const bot = new FeishuAgyBot({
    config: {
      targetRepo: repoDir,
      ownerOpenId: 'ou_owner',
      allowUnmentionedGroupSlash: false,
      enableCardKitStreaming: false,
      dataDir,
    },
    store,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async (params) => {
        if (String(params?.prompt || '').startsWith('【消息分类】')) return { ok: true, reply: '{"category":"question"}' };
        capturedPrompts.push(params);
        return { ok: true, reply: '已安全解答。', conversationId: 'conv-grp-1' };
      },
    },
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 500,
  });

  // Unmentioned slash command in group must NOT hijack other bots
  for (const cmdText of ['/status', '/help', '/new']) {
    await bot.handleMessage({
      messageId: `om_unmentioned_${cmdText}`,
      chatId: 'oc_grp_shared',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: cmdText,
      mentionedBot: false,
    });
  }
  assert.equal(feishu.repliedCards.length, 0);
  assert.equal(feishu.repliedTexts.length, 0);

  // @mentioned /sessions, /repo, /diff inside group are blocked even for owner to protect PC privacy
  for (const privCmd of ['/sessions', '/repo', '/diff']) {
    const beforeReplies = feishu.repliedTexts.length;
    await bot.handleMessage({
      messageId: `om_grp_priv_${privCmd}`,
      chatId: 'oc_grp_shared',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: `@_user_1 ${privCmd}`,
      mentionedBot: true,
    });
    assert.equal(feishu.repliedTexts.length, beforeReplies + 1);
    assert.match(feishu.repliedTexts[feishu.repliedTexts.length - 1].text, /私聊/);
  }
  const blockedCardAction = bot.handleCardAction({
    chatId: 'oc_grp_shared',
    chatType: 'group',
    operatorOpenId: 'ou_owner',
    value: { action: 'open_repo_switcher', from: 'config' },
  });
  assert.equal(blockedCardAction.toast.type, 'warning');
  assert.match(blockedCardAction.toast.content, /私聊/);

  // Group read-only prompt carries path boundary prefix
  await bot.handleMessage({
    messageId: 'om_grp_ro_1',
    chatId: 'oc_grp_shared',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_colleague',
    text: '@_user_1 帮我解释一下入口逻辑',
    mentionedBot: true,
  });
  assert.match(capturedPrompts[0].prompt, /群聊安全边界/);
  assert.match(capturedPrompts[0].prompt, /~\/\.ssh/);

  // P2-2: syncGlobalTargetRepo updates chats following default repo and preserves explicit /repo override
  store.setChatSession('oc_dm_follow', { repoPath: repoDir, repoFollowsGlobal: true });
  store.setChatSession('oc_dm_custom', { repoPath: altRepo, repoFollowsGlobal: false });
  const syncRes = bot.syncGlobalTargetRepo(nextGlobalRepo);
  assert.equal(syncRes.updatedCount, 2);
  assert.equal(bot.getEffectiveRepo('oc_dm_follow'), path.resolve(nextGlobalRepo));
  assert.equal(bot.getEffectiveRepo('oc_dm_custom'), path.resolve(altRepo));
});

test('Multi-concurrent group runs isolate cancellation & Typing reactions (P1-7), safe onDelta & single card (P0-5, P1-9), and 429 cooldown (P1-10)', async (t) => {
  const { tmpDir, dataDir } = createTempEnv(t);
  const store = new BotStore({ dataDir });
  const feishu = createFakeFeishu(tmpDir);
  feishu.bridge.client = { im: { message: {} } };

  const appended = [];
  const finalized = [];
  const cancelCalls = [];
  const watchdogCards = [];
  const fakeWatchdog = {
    onStopButtonReady: (payload) => watchdogCards.push(payload),
  };

  let resolvers = {};
  let nextMode = 'concurrent';
  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_owner', accessMode: 'group_collab', enableCardKitStreaming: true, dataDir },
    store,
    watchdog: fakeWatchdog,
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      cancelChat: async (chatId, runId) => {
        cancelCalls.push({ chatId, runId });
      },
      chat: async ({ prompt, requesterOpenId, onDelta, stopButtonDelayMs, hasProgressCard }) => {
        if (String(prompt || '').startsWith('【消息分类】')) return { ok: true, reply: '{"category":"question"}' };
        if (nextMode === 'stream_json') {
          assert.equal(stopButtonDelayMs, 0);
          assert.equal(hasProgressCard, true);
          onDelta?.('{"type":"thread.started","thread_id":"t_1"}\n');
          onDelta?.('正常回答文本');
          onDelta?.('__THROW__');
          return { ok: true, reply: '完整回答内容', conversationId: 'c_stream' };
        }
        if (nextMode === 'rate_limit') {
          return { ok: false, quotaExhausted: true, error: 'HTTP 429 Too Many Requests' };
        }
        return new Promise((resolve) => {
          resolvers[requesterOpenId] = resolve;
        });
      },
    },
    createStreamingSession: () => ({
      appendDelta(chunk) {
        if (chunk === '__THROW__') throw new Error('cardkit boom');
        appended.push(chunk);
      },
      async finalize(text) {
        finalized.push(text);
      },
      async abort() {},
    }),
    scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 25,
  });

  // 1. P1-7: Two colleagues ask concurrently in the same group
  const pA = bot.handleMessage({
    messageId: 'om_conc_a',
    chatId: 'oc_grp_conc',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_user_a',
    text: '@_user_1 问题 A',
    mentionedBot: true,
  });
  const pB = bot.handleMessage({
    messageId: 'om_conc_b',
    chatId: 'oc_grp_conc',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_user_b',
    text: '@_user_1 问题 B',
    mentionedBot: true,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(bot._getActiveRunsForChat('oc_grp_conc').length, 2);

  // Watchdog duplicate 10s card suppressed while active direct-ask run has progress card
  await fakeWatchdog.onStopButtonReady({ chatId: 'oc_grp_conc', card: { title: 'dup' } });
  assert.equal(watchdogCards.length, 0);

  // User A stops via Chinese shortcut -> stops ONLY User A's run, User B stays active
  await bot.handleMessage({
    messageId: 'om_stop_a',
    chatId: 'oc_grp_conc',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_user_a',
    text: '@_user_1 停止',
    mentionedBot: true,
  });
  assert.equal(bot._getActiveRunsForChat('oc_grp_conc').length, 1);
  assert.equal(bot._getActiveRunsForChat('oc_grp_conc')[0].requesterOpenId, 'ou_user_b');

  // Resolve User B -> removes User B's Typing reaction and clears active runs
  resolvers.ou_user_b({ ok: true, reply: '问题 B 回答', conversationId: 'conv_b' });
  resolvers.ou_user_a?.({ ok: true, reply: 'late A', conversationId: 'conv_a' });
  await Promise.all([pA, pB]);
  assert.equal(bot._getActiveRunsForChat('oc_grp_conc').length, 0);
  assert.ok(feishu.reactionsRemoved.length >= 2);

  // 2. P0-5 + P1-9: onDelta skips raw JSON event envelopes, survives throw, and never fires 45s duplicate notify
  let longNotifyCalls = 0;
  bot.longTaskNotifier = {
    thresholdMs: 0,
    notifyIfLongTask: async () => {
      longNotifyCalls += 1;
    },
  };
  nextMode = 'stream_json';
  await bot.handleMessage({
    messageId: 'om_stream_1',
    chatId: 'oc_dm_stream',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '流式测试',
  });
  assert.deepEqual(appended, ['正常回答文本']);
  assert.equal(finalized[0], '完整回答内容');
  assert.equal(longNotifyCalls, 0, '直接问答全程单卡演进，不追发 longTaskNotifier 卡片');

  // 3. P1-10: 429 triggers 60s cooldown so next call skips redundant runner execution
  let runnerInvokeCount = 0;
  const origChat = bot.runner.chat;
  bot.runner.chat = async (params) => {
    runnerInvokeCount += 1;
    return origChat(params);
  };
  nextMode = 'rate_limit';
  await bot.handleMessage({
    messageId: 'om_429_1',
    chatId: 'oc_dm_429',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '触发限流一',
  });
  assert.equal(runnerInvokeCount, 1);
  await bot.handleMessage({
    messageId: 'om_429_2',
    chatId: 'oc_dm_429',
    chatType: 'p2p',
    msgType: 'text',
    senderOpenId: 'ou_owner',
    text: '触发限流二',
  });
  assert.equal(runnerInvokeCount, 1, '冷却期内不再盲目打死上游 429 接口');
  assert.match(feishu.repliedTexts[feishu.repliedTexts.length - 1].text, /冷却/);
});
