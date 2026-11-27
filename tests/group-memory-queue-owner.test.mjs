// 群聊多人协作回归：记忆按人 / 按话题分开、同一份记忆排队、改代码只认负责人、/new 只清自己。
// 消息一律先过 extractIncomingMessage，用飞书 im.message.receive_v1 的真实事件格式回放。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyRunner } from '../src/agy-runner.mjs';
import { FeishuAgyBot, detectCodeChangeIntent, scrubGroupErrorText, shouldRouteGroupBugReport } from '../src/bot.mjs';
import {
  COLLEAGUE_CLASSIFY_HEADER,
  MAX_CLASSIFY_REASON,
  buildColleagueClassifyPrompt,
  parseColleagueClassification,
} from '../src/sessions/colleague-classifier.mjs';
import { buildBugDecisionCard, buildDigestCard, buildFixResultCard, scrubPathsForGroup } from '../src/cards.mjs';
import { ContextLedger } from '../src/context-ledger.mjs';
import { extractIncomingMessage } from '../src/feishu.mjs';
import { createNoopLogger } from '../src/logger.mjs';
import { ProcessWatchdog } from '../src/runtime-guards/process-watchdog.mjs';
import {
  buildGroupThreadMemoryKey,
  buildGroupUserMemoryKey,
  chatIdFromMemoryKey,
  resolveMemoryScope,
} from '../src/sessions/conversation-scope.mjs';
import { BotStore } from '../src/store.mjs';

const BOT_OPEN_ID = 'ou_bot_test';
const GROUP = 'oc_group_test';
const OWNER = 'ou_owner_test';
const ALICE = 'ou_colleague_alice';
const BOB = 'ou_colleague_bob';

function tempEnv(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-group-mem-'));
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  return { tmpDir, dataDir, repoDir };
}

let seq = 0;
/** 构造飞书 im.message.receive_v1 事件体（与长连接推送字段一致），再走真实解析。 */
function groupEvent({ sender, text, chatId = GROUP, threadId = '', rootId = '', parentId = '', chatType = 'group', messageType = 'text', content = null }) {
  seq += 1;
  const messageId = `om_evt_${seq}`;
  const mentionText = chatType === 'group' ? `@_user_1 ${text}` : text;
  const data = {
    schema: '2.0',
    header: { event_id: `ev_${seq}`, event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
    event_id: `ev_${seq}`,
    sender: { sender_id: { open_id: sender, union_id: `on_${sender}` }, sender_type: 'user', tenant_key: 't_test' },
    message: {
      message_id: messageId,
      root_id: rootId,
      parent_id: parentId,
      thread_id: threadId,
      create_time: String(Date.now()),
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content: content || JSON.stringify({ text: mentionText }),
      mentions:
        chatType === 'group'
          ? [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID, union_id: 'on_bot' }, name: '本机AI助手', tenant_key: 't_test' }]
          : [],
    },
  };
  return extractIncomingMessage(data, BOT_OPEN_ID);
}

function createFakeFeishu() {
  const out = { replies: [], sentTexts: [], sentCards: [], userTexts: [], userCards: [], replyCards: [] };
  let n = 0;
  out.bridge = {
    getConnectionState: () => '已连接',
    downloadMessageAttachments: async () => ({ saved: [], skipped: [], paths: [] }),
    addMessageReaction: async () => 'r',
    removeMessageReaction: async () => true,
    replyText: async (messageId, text, options) => {
      n += 1;
      out.replies.push({ messageId, text, options });
      return { code: 0, data: { message_id: `om_bot_txt_${n}` } };
    },
    replyCard: async (messageId, card, options) => {
      n += 1;
      out.replyCards.push({ messageId, card, options });
      return { code: 0, data: { message_id: `om_bot_card_${n}` } };
    },
    sendText: async (chatId, text) => {
      n += 1;
      out.sentTexts.push({ chatId, text });
      return { code: 0, data: { message_id: `om_bot_txt_${n}` } };
    },
    sendCard: async (chatId, card) => {
      n += 1;
      out.sentCards.push({ chatId, card });
      return { code: 0, data: { message_id: `om_bot_card_${n}` } };
    },
    updateCardMessage: async () => ({ code: 0 }),
    sendTextToUser: async (openId, text) => {
      out.userTexts.push({ openId, text });
      return { code: 0, data: { message_id: `om_u_${out.userTexts.length}` } };
    },
    sendCardToUser: async (openId, card) => {
      out.userCards.push({ openId, card });
      return { code: 0, data: { message_id: `om_uc_${out.userCards.length}` } };
    },
  };
  return out;
}

function createBot({ dataDir, repoDir, feishu, runner, extraConfig = {} }) {
  return new FeishuAgyBot({
    config: {
      targetRepo: repoDir,
      ownerOpenId: OWNER,
      accessMode: 'group_collab',
      defaultDmMode: 'chat',
      chatAllowEdits: false,
      enableCardKitStreaming: false,
      dataDir,
      ...extraConfig,
    },
    store: new BotStore({ dataDir }),
    runner,
    scheduler: { getNextRunLabel: () => '-' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 60_000,
  });
}

/** 替身 AI 的分类回答：classify 返回 question / bug / change，或一段原样回复（模拟不合法）。分类提问不记进 calls。 */
function isClassifyPrompt(params) {
  return String(params?.prompt || '').startsWith(COLLEAGUE_CLASSIFY_HEADER);
}

function chatRunner(calls, { replyFor = (p) => `答：${p.prompt.slice(-12)}`, classify = () => 'question', classifyCalls = null } = {}) {
  let conv = 0;
  return {
    getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
    chat: async (params) => {
      if (isClassifyPrompt(params)) {
        classifyCalls?.push(params);
        const c = await classify(params);
        const reply = ['question', 'bug', 'change'].includes(c) ? JSON.stringify({ category: c }) : String(c);
        return { ok: true, reply, conversationId: '' };
      }
      calls.push(params);
      conv += 1;
      return { ok: true, reply: replyFor(params), conversationId: params.conversationId || `conv_${conv}` };
    },
  };
}

test('conversation-scope：私聊按会话、群里按人、话题里按话题，复合键能还原群编号', () => {
  assert.equal(resolveMemoryScope({ chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: ALICE }).memoryKey, 'oc_p2p');
  const userKey = resolveMemoryScope({ chatId: GROUP, chatType: 'group', senderOpenId: ALICE });
  assert.equal(userKey.kind, 'group_user');
  assert.equal(userKey.memoryKey, buildGroupUserMemoryKey(GROUP, ALICE));
  const threadKey = resolveMemoryScope({ chatId: GROUP, chatType: 'group', senderOpenId: ALICE, threadId: 'omt_1' });
  assert.equal(threadKey.kind, 'group_thread');
  assert.equal(threadKey.memoryKey, buildGroupThreadMemoryKey(GROUP, 'omt_1'));
  assert.equal(chatIdFromMemoryKey(threadKey.memoryKey), GROUP);
  assert.equal(chatIdFromMemoryKey('oc_p2p'), 'oc_p2p');
});

test('两个同事在同一个群交替 @：记忆各自一份，原生会话互不续接，记忆里记下发言人', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls) });

  await bot.handleMessage(groupEvent({ sender: ALICE, text: '我的订单号是 A-7781，帮我记住' }));
  await bot.handleMessage(groupEvent({ sender: BOB, text: '我负责的模块叫 billing-core' }));
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '刚才我说的订单号是多少' }));
  await bot.handleMessage(groupEvent({ sender: BOB, text: '我负责哪个模块' }));

  assert.equal(calls.length, 4);
  // 每人续接自己的原生会话，不会续接到对方的
  assert.equal(calls[0].conversationId, '');
  assert.equal(calls[1].conversationId, '');
  assert.equal(calls[2].conversationId, 'conv_1');
  assert.equal(calls[3].conversationId, 'conv_2');
  assert.equal(calls[0].sessionKey, buildGroupUserMemoryKey(GROUP, ALICE));
  assert.equal(calls[1].sessionKey, buildGroupUserMemoryKey(GROUP, BOB));
  // 消息仍然回到真实的群里，记忆键只用于记忆
  assert.equal(calls[2].chatId, GROUP);

  const aliceCtx = bot.ledger.getChatContext(buildGroupUserMemoryKey(GROUP, ALICE));
  const bobCtx = bot.ledger.getChatContext(buildGroupUserMemoryKey(GROUP, BOB));
  const aliceText = aliceCtx.turns.map((x) => x.text).join('\n');
  const bobText = bobCtx.turns.map((x) => x.text).join('\n');
  assert.match(aliceText, /A-7781/);
  assert.doesNotMatch(aliceText, /billing-core/);
  assert.match(bobText, /billing-core/);
  assert.doesNotMatch(bobText, /A-7781/);
  assert.equal(aliceCtx.turns[0].speaker, `同事${ALICE.slice(-4)}`);
  // 群级共享那份不再被写入
  assert.equal(bot.ledger.getChatContext(GROUP).turns.length, 0);

  // 原生会话失效后重建：只用自己的记忆重建，不会混入别人的
  bot.ledger.invalidateNativeSession(buildGroupUserMemoryKey(GROUP, BOB), bobCtx.activeHarnessId);
  await bot.handleMessage(groupEvent({ sender: BOB, text: '再说一次我的模块' }));
  const rebuilt = calls[4].prompt;
  assert.match(rebuilt, /billing-core/);
  assert.doesNotMatch(rebuilt, /A-7781/);
});

test('话题里追问能接上原问题；别人进话题共享这一份，不带入提问人在群里的其他记忆', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls) });

  await bot.handleMessage(groupEvent({ sender: ALICE, text: '私事：我的工号是 9527' }));
  const root = groupEvent({ sender: ALICE, text: '支付回调为什么要验签' });
  await bot.handleMessage(root);
  // 机器人回复建了话题，之后 Alice 在话题里追问（真实事件里 thread_id 有值、root_id 指向原消息）
  const followUp = groupEvent({ sender: ALICE, text: '那验签失败要怎么处理', threadId: 'omt_thread_1', rootId: root.messageId, parentId: root.messageId });
  await bot.handleMessage(followUp);
  const threadPrompt = calls[2].prompt;
  assert.match(threadPrompt, /支付回调为什么要验签/);
  assert.doesNotMatch(threadPrompt, /9527/);
  assert.equal(calls[2].sessionKey, buildGroupThreadMemoryKey(GROUP, 'omt_thread_1'));

  // Bob 也在这个话题里问，看到的是话题这一份
  await bot.handleMessage(groupEvent({ sender: BOB, text: '补充一下重试策略', threadId: 'omt_thread_1', rootId: root.messageId, parentId: root.messageId }));
  assert.equal(calls[3].sessionKey, buildGroupThreadMemoryKey(GROUP, 'omt_thread_1'));
  assert.equal(calls[3].conversationId, calls[2].conversationId || 'conv_3');
});

test('一个人连发 3 条：同一份记忆按顺序一条一条跑，不并发；后两条看到自己在排队，且续接前一条的会话', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const runner = {
    getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
    chat: async (params) => {
      if (isClassifyPrompt(params)) return { ok: true, reply: '{"category":"question"}' };
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls.push(params);
      const idx = calls.length;
      await new Promise((resolve) => gates.push(resolve));
      active -= 1;
      return { ok: true, reply: `第${idx}条的答复`, conversationId: params.conversationId || `conv_seq_${idx}` };
    },
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });

  const msgs = [1, 2, 3].map((i) => groupEvent({ sender: ALICE, text: `第 ${i} 个问题` }));
  const done = msgs.map((m) => bot.handleMessage(m));
  // 另一个同事同时问，不被 Alice 的队列挡住（全局并发由 runner 控制）
  const bobDone = bot.handleMessage(groupEvent({ sender: BOB, text: '我这边独立的问题' }));

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 2, 'Alice 只有第 1 条在跑，Bob 的独立在跑');
  assert.ok(calls.some((c) => c.prompt.includes('我这边独立的问题')));
  const queueNotes = feishu.replies.filter((r) => /排队中/.test(r.text));
  assert.equal(queueNotes.length, 2);
  assert.deepEqual(queueNotes.map((r) => r.messageId), [msgs[1].messageId, msgs[2].messageId]);
  assert.match(queueNotes[0].text, /前面还有 1 条/);
  assert.match(queueNotes[1].text, /前面还有 2 条/);

  while (gates.length > 0 || calls.length < 4) {
    const g = gates.shift();
    if (g) g();
    await new Promise((r) => setTimeout(r, 10));
  }
  await Promise.all([...done, bobDone]);
  const aliceCalls = calls.filter((c) => c.sessionKey === buildGroupUserMemoryKey(GROUP, ALICE));
  assert.deepEqual(aliceCalls.map((c) => c.prompt.match(/第 (\d) 个问题/)[1]), ['1', '2', '3']);
  // 第 2 条续接第 1 条的会话（排队前没有提前拿旧会话号拼好提示词）
  assert.equal(aliceCalls[1].conversationId, 'conv_seq_1');
  assert.equal(aliceCalls[2].conversationId, 'conv_seq_1');
  assert.ok(maxActive <= 2, '同一份记忆最多同时一条（另一条是 Bob 的）');
});

test('/stop 会把本人排队中的消息一起取消，不影响别人', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const gates = [];
  const runner = {
    getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
    cancelChat: async () => ({}),
    chat: async (params) => {
      if (isClassifyPrompt(params)) return { ok: true, reply: '{"category":"question"}' };
      calls.push(params);
      await new Promise((resolve) => gates.push(resolve));
      return { ok: true, reply: 'ok', conversationId: 'c' };
    },
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });
  const p1 = bot.handleMessage(groupEvent({ sender: ALICE, text: '问题一' }));
  const p2 = bot.handleMessage(groupEvent({ sender: ALICE, text: '问题二' }));
  await new Promise((r) => setTimeout(r, 10));
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '/stop' }));
  assert.ok(feishu.replies.some((r) => /排队中的 1 条也一并取消了/.test(r.text)));
  gates.forEach((g) => g());
  await Promise.all([p1, p2]);
  assert.equal(calls.length, 1, '第二条被取消，没有再跑');
});

test('/new：同事只清自己那份；负责人「/new 全群」清空整个群', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls) });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: 'Alice 的上下文' }));
  await bot.handleMessage(groupEvent({ sender: BOB, text: 'Bob 的上下文' }));

  await bot.handleMessage(groupEvent({ sender: ALICE, text: '/new' }));
  assert.equal(bot.ledger.hasMemory(buildGroupUserMemoryKey(GROUP, ALICE)), false);
  assert.equal(bot.ledger.hasMemory(buildGroupUserMemoryKey(GROUP, BOB)), true);
  assert.match(feishu.replies.at(-1).text, /其他人的不受影响/);

  // 同事想清全群：只清自己的
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '/new 全群' }));
  assert.equal(bot.ledger.hasMemory(buildGroupUserMemoryKey(GROUP, BOB)), true);
  assert.match(feishu.replies.at(-1).text, /只有负责人能清空全群/);

  await bot.handleMessage(groupEvent({ sender: OWNER, text: '负责人的上下文' }));
  await bot.handleMessage(groupEvent({ sender: OWNER, text: '/new 全群' }));
  assert.equal(bot.ledger.hasMemory(buildGroupUserMemoryKey(GROUP, BOB)), false);
  assert.equal(bot.ledger.hasMemory(buildGroupUserMemoryKey(GROUP, OWNER)), false);
  assert.match(feishu.replies.at(-1).text, /所有人的对话记忆/);
});

test('开了改代码的群：同事的消息永远只读且带路径边界，要改代码被拦下转给负责人；负责人本人才可改', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const analyzeCalls = [];
  const runner = {
    ...chatRunner(calls),
    analyzeBug: async (bug) => {
      analyzeCalls.push(bug);
      return {
        plan: { summary: '把登录按钮改成蓝色', rootCause: '样式写死', fixPlan: '改 src/ui/login.css', files: ['src/ui/login.css'], risk: 'low' },
        conversationId: 'conv_an',
      };
    },
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });

  // 负责人在群里开改代码
  await bot.handleMessage(groupEvent({ sender: OWNER, text: '/mode edits' }));
  assert.match(feishu.replies.at(-1).text, /只对你本人的消息生效/);

  // 同事普通提问：照常在群里那条消息下面答，但只读 + 边界提示
  const ask = groupEvent({ sender: ALICE, text: '登录接口的鉴权流程是怎样的' });
  await bot.handleMessage(ask);
  assert.equal(calls.at(-1).allowEdits, false);
  assert.match(calls.at(-1).prompt, /群聊安全边界/);

  // 同事要改代码：不跑可改文件的对话，群里简短确认，方案私发负责人
  const change = groupEvent({ sender: ALICE, text: '帮我把登录按钮改成蓝色' });
  const chatCountBefore = calls.length;
  await bot.handleMessage(change);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, chatCountBefore, '没有以可改文件方式跑');
  assert.equal(analyzeCalls.length, 1);
  const ack = feishu.replies.find((r) => r.messageId === change.messageId);
  assert.match(ack.text, /转给负责人确认/);
  assert.doesNotMatch(ack.text, /login\.css/);
  assert.equal(feishu.userCards.length, 1);
  assert.equal(feishu.userCards[0].openId, OWNER);
  const ownerCardText = JSON.stringify(feishu.userCards[0].card);
  assert.match(ownerCardText, /login\.css/);
  assert.match(ownerCardText, /群里的修改需求/);
  assert.equal(feishu.replyCards.length, 0, '群里不出现审批卡');

  // 负责人本人提问：才真正可以改文件，且不加只读边界
  await bot.handleMessage(groupEvent({ sender: OWNER, text: '把 README 标题改一下' }));
  assert.equal(calls.at(-1).allowEdits, true);
  assert.doesNotMatch(calls.at(-1).prompt, /群聊安全边界/);

  // 同事私聊（开放私聊档时）即使会话开了改文件，也只读 + 边界
  await bot.runPortableChat({
    chatId: 'oc_p2p_alice',
    prompt: '解释一下这个函数',
    allowEdits: true,
    requesterOpenId: ALICE,
    isGroup: false,
  });
  assert.equal(calls.at(-1).allowEdits, false);
  assert.match(calls.at(-1).prompt, /群聊安全边界/);
});

test('同事在白名单里也不算负责人：显式审批人回落不会给同事改文件权限', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({
    dataDir,
    repoDir,
    feishu,
    runner: chatRunner(calls),
    extraConfig: { allowedUserIds: [OWNER, ALICE], chatAllowEdits: true },
  });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '看看入口函数' }));
  assert.equal(calls.at(-1).allowEdits, false);
  assert.match(calls.at(-1).prompt, /群聊安全边界/);
});

test('豆包 / 定时巡检等本机调用不带发言人：改文件开关行为不变', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls) });
  await bot.runPortableChat({ chatId: 'doubao:default', prompt: '你好', allowEdits: true });
  assert.equal(calls.at(-1).allowEdits, true);
  assert.doesNotMatch(calls.at(-1).prompt, /群聊安全边界/);
});

test('detectCodeChangeIntent：明确的动手请求才算，怎么改 / 为什么 这类按普通问题', () => {
  for (const yes of ['帮我把登录按钮改成蓝色', '把首页标题改为欢迎回来', '麻烦加个导出按钮', '能不能新增一个手机号校验', '把按钮文案改成英文']) {
    assert.equal(detectCodeChangeIntent(yes), true, yes);
  }
  for (const no of [
    '怎么把按钮改成蓝色',
    '为什么要验签',
    '帮我解释一下入口逻辑',
    '这个功能怎么用',
    '今天天气怎么样',
    '帮我总结一下这段话',
    '把这段话改成英文',
    '把这句改得礼貌点',
    '帮我做个功能介绍',
    '帮我把周报改成正式一点的语气',
    '帮忙把这封邮件翻译成英文',
  ]) {
    assert.equal(detectCodeChangeIntent(no), false, no);
  }
});

test('runner：同一个群不同人的任务按记忆键跟踪进程，看门狗停止卡仍发回真实群', async (t) => {
  const { dataDir } = tempEnv(t);
  const sentStopCards = [];
  const watchdog = new ProcessWatchdog({
    logger: createNoopLogger(),
    stopButtonDelayMs: 5,
    onStopButtonReady: async ({ chatId }) => {
      sentStopCards.push(chatId);
      return null;
    },
  });
  const releases = [];
  const runner = new AgyRunner(
    { dataDir, agyChatTimeout: '30s', defaultWorkDir: dataDir },
    {
      watchdog,
      runHarnessTask: async ({ onSpawn }) => {
        onSpawn?.(900000 + releases.length);
        await new Promise((resolve) => releases.push(resolve));
        return { ok: true, text: 'done', nativeSessionId: 's' };
      },
    },
  );
  const keyA = buildGroupUserMemoryKey(GROUP, ALICE);
  const keyB = buildGroupUserMemoryKey(GROUP, BOB);
  const a = runner.chat({ prompt: 'a', chatId: GROUP, sessionKey: keyA, harnessId: 'codex' });
  const b = runner.chat({ prompt: 'b', chatId: GROUP, sessionKey: keyB, harnessId: 'codex' });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(runner._activeChatPids.has(keyA));
  assert.ok(runner._activeChatPids.has(keyB));
  assert.equal(runner._activeChatPids.has(GROUP), false);
  assert.ok(watchdog.isChatBusy(keyA) && watchdog.isChatBusy(keyB), '两人都有看门狗保护');
  assert.ok(sentStopCards.length >= 1);
  assert.ok(sentStopCards.every((cid) => cid === GROUP), '停止卡发回真实群编号');
  releases.forEach((r) => r());
  await Promise.all([a, b]);
});

test('ContextLedger：话题只接根消息那一轮，按前缀清全群只删这个群', (t) => {
  const { dataDir } = tempEnv(t);
  const ledger = new ContextLedger({ dataDir });
  const keyA = buildGroupUserMemoryKey(GROUP, ALICE);
  ledger.recordTurn(keyA, { userText: '旧话题', assistantText: '旧答', messageId: 'om_old' });
  ledger.recordTurn(keyA, { userText: '根问题', assistantText: '根答', messageId: 'om_root', speaker: '同事lice' });
  assert.equal(ledger.getMemoryKeyForMessage('om_root'), keyA);
  const threadKey = buildGroupThreadMemoryKey(GROUP, 'omt_x');
  assert.equal(ledger.seedFromMessageRound(threadKey, keyA, 'om_root'), 2);
  const seeded = ledger.getChatContext(threadKey).turns.map((x) => x.text);
  assert.deepEqual(seeded, ['根问题', '根答']);
  assert.equal(ledger.seedFromMessageRound(threadKey, keyA, 'om_old'), 0, '已有记忆不再覆盖');

  ledger.recordTurn(buildGroupUserMemoryKey('oc_other_group', BOB), { userText: '别的群', assistantText: 'x' });
  const removed = ledger.deleteChatContextsWithPrefix(`${GROUP}#`);
  assert.equal(removed, 2);
  assert.equal(ledger.hasMemory(buildGroupUserMemoryKey('oc_other_group', BOB)), true);
  // 落盘后重新加载，消息→记忆映射仍在
  const reloaded = new ContextLedger({ dataDir });
  assert.equal(reloaded.hasMemory(buildGroupUserMemoryKey('oc_other_group', BOB)), true);
});

test('重启后往群里推汇总：会话类型落盘，群版卡片仍不带涉及文件和代码目录', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu1 = createFakeFeishu();
  const bot1 = createBot({ dataDir, repoDir, feishu: feishu1, runner: chatRunner([]) });
  // 负责人在群里绑定汇总窗口（会话类型被记下）
  await bot1.handleMessage(groupEvent({ sender: OWNER, text: '/bind' }));
  bot1.store.addBug({ sourceChatId: 'oc_p2p_owner', rawText: '导出报错', repoPath: repoDir });
  bot1.store.updateBug('BUG-001', {
    status: 'reported',
    plan: { summary: '导出空指针', rootCause: '未判空', fixPlan: '加判空', files: ['src/secret/export-core.mjs'], risk: 'low' },
  });

  // 模拟重启：新实例、同一份数据目录，内存里什么都没有
  const feishu2 = createFakeFeishu();
  const bot2 = createBot({ dataDir, repoDir, feishu: feishu2, runner: chatRunner([]) });
  const pushed = await bot2.pushDigestReport({ manual: true });
  assert.equal(pushed.pushed, true);
  // 汇总目标是群：方案卡私发负责人，群里只有一句不含细节的话
  assert.equal(feishu2.sentCards.filter((c) => c.chatId === GROUP).length, 0);
  assert.equal(feishu2.userCards.length, 1);
  assert.equal(feishu2.userCards[0].openId, OWNER);
  assert.match(JSON.stringify(feishu2.userCards[0].card), /export-core/);
  const notice = feishu2.sentTexts.find((t) => t.chatId === GROUP);
  assert.ok(notice && !/export-core|涉及文件/.test(notice.text));
});

test('群里引用一条机器人读不到的消息再 @ 它：回一句人话，告诉对方私聊转发', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  feishu.bridge.openApiRequest = async ({ url }) => {
    if (url.startsWith('/open-apis/im/v1/messages/')) {
      const err = new Error('Request failed with status code 400');
      err.response = { status: 400, data: { code: 230027, msg: 'Lack of necessary permissions' } };
      throw err;
    }
    return { code: 0, data: {} };
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls) });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '帮我看看上面这段聊天说了啥', parentId: 'om_forwarded_in_group', rootId: 'om_forwarded_in_group' }));
  assert.equal(calls.length, 1);
  const reply = feishu.replies.find((r) => /私聊转发给我/.test(r.text));
  assert.ok(reply, '要告诉对方读不到、怎么办');
});


test('复核回归：改代码意图 / 群里报故障 —— 复核给的样本全部判对', () => {
  const changeYes = [
    '我们需要新增一个导出功能', '希望支持批量导入', '接口返回加个字段 total', '提个需求：列表支持按时间排序',
    '登录页面加一个记住密码的选项', '帮我实现一个暗黑模式', '新增一个搜索框', '可以把按钮放大一点吗', '帮我改一下这个bug',
    '导出的 Excel 里加上创建时间这一列', '订单页面增加一个搜索框', '请把用户名字段的长度限制放宽到 50',
    '希望首页加一个公告栏', '这个弹窗能不能去掉', '页面上的 logo 换成新的', '后台能不能加个批量删除', '支持一下暗色模式', '请修复登录页的样式问题',
  ];
  const changeNo = [
    '把周五的例会改成周四', '帮我把明天的会议改成下午三点', '把这个表格里的重复行去掉', '把我们的口号换成更有力的', '请把标题改成大写',
    '帮忙把下面的内容改成表格', '把这个文档里的错别字改掉', '帮我把这个数据换成百分比', '把我们的价格表改成含税价', '帮我实现一个快速排序',
    '帮我做个功能清单', '今天下午几点开会',
  ];
  for (const x of changeYes) assert.equal(detectCodeChangeIntent(x), true, x);
  for (const x of changeNo) assert.equal(detectCodeChangeIntent(x), false, x);

  const bugYes = ['点提交订单报错 500 了', '线上支付回调一直失败', '这个页面一直转圈', '登录后白屏了'];
  const bugNo = [
    'Python 报错 KeyError 怎么解决', '为什么我的钉钉登录失败了', 'git 提交失败怎么办', '请问接口超时怎么调整',
    '帮我看看这个正则为什么匹配失败', '崩溃日志怎么看', '帮我翻译一下这个报错信息', '帮我总结一下昨天的报错群聊',
  ];
  for (const x of bugYes) assert.equal(shouldRouteGroupBugReport(x), true, x);
  for (const x of bugNo) assert.equal(shouldRouteGroupBugReport(x), false, x);
});

test('复核回归：没绑汇总窗口、私发负责人失败过，定时汇总也不会把方案卡推进群', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  let ownerDmDown = true;
  const origCard = feishu.bridge.sendCardToUser;
  feishu.bridge.sendCardToUser = async (...args) => {
    if (ownerDmDown) throw new Error('230013 Bot has NO availability to this user');
    return origCard(...args);
  };
  const runner = {
    ...chatRunner([]),
    analyzeBug: async () => ({
      plan: {
        summary: '超时',
        rootCause: '在 src/billing/secret-module.mjs 未设超时',
        fixPlan: '改 src/billing/secret-module.mjs',
        files: ['src/billing/secret-module.mjs'],
        risk: 'low',
      },
      conversationId: 'c',
    }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '支付回调报错 500 了' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bot.store.getBug('BUG-001').status, 'planned', '私发失败时留着等下次');

  // 定时汇总：目标回落到最近报问题的群，也只能私发负责人
  ownerDmDown = false;
  const res = await bot.pushDigestReport({ manual: false });
  assert.equal(res.delivered, 'owner');
  assert.equal(feishu.sentCards.filter((c) => c.chatId === GROUP).length, 0);
  assert.ok(!feishu.sentTexts.some((x) => /secret-module/.test(x.text)));
  assert.equal(bot.store.getBug('BUG-001').status, 'reported');
});

test('复核回归：从没见过的会话先查飞书确认类型；只有负责人本人的私聊才直接发卡，同事私聊改私发负责人', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  feishu.bridge.openApiRequest = async ({ url }) => {
    if (url.endsWith('/oc_unknown_p2p')) return { code: 0, data: { chat_mode: 'p2p' } };
    if (url.endsWith('/oc_unknown_group')) return { code: 0, data: { chat_mode: 'group', name: '某群' } };
    return { code: 404 };
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner([]) });
  const card = (isGroup) => ({ marker: isGroup ? 'group' : 'full' });
  // 同事的私聊（开了「同事私聊也可用」）：不直接发
  const colleague = await bot._sendInternalCard('oc_unknown_p2p', card);
  assert.equal(colleague.delivered, 'owner');
  assert.equal(feishu.sentCards.filter((c) => c.chatId === 'oc_unknown_p2p').length, 0);
  // 负责人本人的私聊：直接发
  bot.store.setOwnerP2pChatId('oc_unknown_p2p');
  const a = await bot._sendInternalCard('oc_unknown_p2p', card);
  assert.equal(a.delivered, 'chat');
  assert.equal(feishu.sentCards.at(-1).chatId, 'oc_unknown_p2p');
  const b = await bot._sendInternalCard('oc_unknown_group', card, { groupNotice: '已私发负责人' });
  assert.equal(b.delivered, 'owner');
  assert.equal(feishu.sentCards.filter((c) => c.chatId === 'oc_unknown_group').length, 0);
  assert.equal(feishu.sentTexts.at(-1).text, '已私发负责人');
  assert.equal(bot.store.getChatType('oc_unknown_group'), 'group', '查到的类型落盘');
});

test('复核回归：同事不能改群的工作方式；白名单里的同事不能点审批', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner([]), extraConfig: { allowedUserIds: [OWNER, ALICE] } });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '/mode bug' }));
  assert.match(feishu.replies.at(-1).text, /只有负责人能改/);
  assert.equal(bot.getEffectiveMode(GROUP), 'chat');
  bot.store.addBug({ sourceChatId: GROUP, rawText: 'x', repoPath: repoDir });
  bot.store.updateBug('BUG-001', { status: 'reported', plan: { summary: 's', files: [] } });
  const denied = bot.handleCardAction({ chatId: 'oc_x', operatorOpenId: ALICE, value: { action: 'approve_bug', bugId: 'BUG-001' } });
  assert.equal(denied.toast.type, 'warning');
  assert.equal(bot.store.getBug('BUG-001').status, 'reported');
});

test('复核回归：话题里 /new 后不再把根消息那一轮接回来；/new 时正在跑的旧任务不写回记忆', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  let gate = null;
  const runner = {
    getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
    chat: async (params) => {
      if (isClassifyPrompt(params)) return { ok: true, reply: '{"category":"question"}' };
      calls.push(params);
      if (params.prompt.includes('慢任务')) {
        await new Promise((resolve) => {
          gate = resolve;
        });
      }
      return { ok: true, reply: `答${calls.length}`, conversationId: `c${calls.length}` };
    },
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });
  const root = groupEvent({ sender: ALICE, text: '根问题 ROOTQ' });
  await bot.handleMessage(root);
  const inThread = { threadId: 'omt_z', rootId: root.messageId, parentId: root.messageId };
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '追问', ...inThread }));
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '/new', ...inThread }));
  await bot.handleMessage(groupEvent({ sender: BOB, text: '说说重试策略', ...inThread }));
  assert.doesNotMatch(calls.at(-1).prompt, /ROOTQ/);

  // 慢任务跑到一半发 /new
  const slow = bot.handleMessage(groupEvent({ sender: BOB, text: '慢任务 SLOWX' }));
  await new Promise((r) => setTimeout(r, 20));
  await bot.handleMessage(groupEvent({ sender: BOB, text: '/new' }));
  gate();
  await slow;
  const bobCtx = bot.ledger.getChatContext(buildGroupUserMemoryKey(GROUP, BOB));
  assert.ok(!bobCtx.turns.some((x) => /SLOWX/.test(x.text)), '清空后旧任务结果不写回');
});

test('复核回归：话题群按群处理；链接后的全角标点不算进链接；二维码与浏览器链接分开', async () => {
  const msg = extractIncomingMessage(
    {
      sender: { sender_id: { open_id: ALICE }, sender_type: 'user' },
      message: {
        message_id: 'om_tg',
        chat_id: 'oc_topic',
        chat_type: 'topic_group',
        thread_id: 'omt_1',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 hi' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID } }],
      },
    },
    BOT_OPEN_ID,
  );
  assert.equal(msg.chatType, 'group');
  assert.equal(resolveMemoryScope(msg).kind, 'group_thread');

  const { extractFeishuDocLinks } = await import('../src/infra/feishu-doc-reader.mjs');
  assert.equal(
    extractFeishuDocLinks('看 https://a.feishu.cn/wiki/Wk1Wk2Wk3Wk4?from=x，还有别的')[0].url,
    'https://a.feishu.cn/wiki/Wk1Wk2Wk3Wk4?from=x',
  );

  const { appendRegistrationAddons } = await import('../src/onboarding/qr-registration.mjs');
  const longUrl = `https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&pad=${'x'.repeat(150)}`;
  assert.ok(appendRegistrationAddons(longUrl, undefined, { maxBytes: Infinity }).includes('addons='), '浏览器链接始终带 addons');
  assert.ok(!appendRegistrationAddons(longUrl).includes('addons='), '二维码放不下才退回短链接');
});

test('复核回归：只配使用白名单、没配负责人时，白名单里的人不会被直接当成负责人', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = new FeishuAgyBot({
    config: { targetRepo: repoDir, allowedUserIds: [ALICE, BOB], chatAllowEdits: true, enableCardKitStreaming: false, dataDir },
    store: new BotStore({ dataDir }),
    runner: chatRunner(calls),
    scheduler: { getNextRunLabel: () => '-' },
    feishu: feishu.bridge,
    logger: createNoopLogger(),
    progressCardDelayMs: 60_000,
  });
  assert.equal(bot._isOwnerSender(ALICE), false);
  assert.equal(bot.ownerAccess.getState().ownerOpenId, '');
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '看看入口函数' }));
  assert.equal(calls.at(-1).allowEdits, false);
});

test('第三轮回归：群版路径遮挡 —— 绝对目录、无扩展名路径都遮，网址和 A/B 类不误伤', () => {
  const out = scrubPathsForGroup(
    String.raw`改 C:\work\a.py、D:\code\secret-repo、~/work/payroll、/home/u/p/x、internal/payments/handler、logs/bot.log、read/write；见 https://x.com/a/b/c.js；A/B、TCP/IP、and/or、2026/11/27`,
  );
  assert.doesNotMatch(out, /secret-repo|payroll|internal\/payments|bot\.log|a\.py|\/home\/u/);
  assert.match(out, /read\/write/);
  assert.match(out, /https:\/\/x\.com\/a\/b\/c\.js/);
  assert.match(out, /A\/B、TCP\/IP、and\/or、2026\/11\/27/);
});

test('第三轮回归：私发负责人一直失败时按递增间隔多次补推（最多 5 次）', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  feishu.bridge.sendCardToUser = async () => {
    throw new Error('down');
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner([]) });
  bot.store.addBug({ sourceChatId: GROUP, rawText: 'x', repoPath: repoDir });
  bot.store.updateBug('BUG-001', { status: 'planned', plan: { summary: 's', files: [] } });
  let scheduled = 0;
  for (let i = 0; i < 7; i += 1) {
    await bot.pushDigestReport({});
    if (bot._ownerDigestRetryTimer) {
      scheduled += 1;
      clearTimeout(bot._ownerDigestRetryTimer);
      bot._ownerDigestRetryTimer = null;
    }
  }
  assert.equal(scheduled, 5, '最多排 5 次补推');
  assert.equal(feishu.sentCards.filter((c) => c.chatId === GROUP).length, 0);
});

test('复核回归（同事私聊也可用档）：同事私聊 /report 被拒、/list 只看自己、私聊报 bug 方案私发负责人', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const runner = {
    ...chatRunner([]),
    analyzeBug: async () => ({
      plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: ['src/secret/a.mjs'], risk: 'low' },
      conversationId: 'a',
    }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner, extraConfig: { accessMode: 'org_open' } });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '支付回调报错 500 了' }));
  await new Promise((r) => setTimeout(r, 20));
  await bot.handleMessage(groupEvent({ sender: BOB, text: '/report', chatId: 'oc_bob_p2p', chatType: 'p2p' }));
  assert.match(feishu.replies.at(-1).text, /只发给负责人看/);
  await bot.handleMessage(groupEvent({ sender: BOB, text: '登录页面报错 500 了', chatId: 'oc_bob_p2p', chatType: 'p2p' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.match(feishu.replies.at(-1).text, /转给负责人看了/);
  await bot.handleMessage(groupEvent({ sender: BOB, text: '/list', chatId: 'oc_bob_p2p', chatType: 'p2p' }));
  const toBob = [...feishu.sentCards.filter((c) => c.chatId === 'oc_bob_p2p'), ...feishu.replyCards].map((c) => JSON.stringify(c.card)).join('');
  assert.doesNotMatch(toBob, /secret|支付回调/, '同事看不到别人的问题和方案');
  assert.equal(feishu.userCards.length, 2, '两条方案都私发负责人');
});

test('单人限流：同事一小时内最多转给负责人 5 条，第 6 条照样登记但先不打扰负责人；负责人本人不限', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const runner = {
    ...chatRunner([]),
    analyzeBug: async () => ({ plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: [], risk: 'low' }, conversationId: 'a' }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });
  for (let i = 1; i <= 6; i += 1) {
    await bot.handleMessage(groupEvent({ sender: ALICE, text: `第${i}个页面报错 500 了，编号 X${i * 7919}` }));
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bot.store.listBugs().length, 6, '超额的那条也登记');
  assert.match(feishu.replies.at(-1).text, /这一小时已经转给负责人 5 条了，这条先排着/);
  assert.equal(feishu.userCards.length, 5, '负责人只被打扰 5 次');
  assert.equal(bot.store.listBugs().at(-1).status, 'queued');
  await bot.handleMessage(groupEvent({ sender: OWNER, text: '订单页报错 500 了，编号 Y1' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(feishu.userCards.length, 6, '负责人不受限流');
});

test('话题里 /new 只清发言人自己问的那几轮，别人的保留，底层会话从记忆重建', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls) });
  const root = groupEvent({ sender: ALICE, text: '讲讲 ALICEROOT 的退款逻辑' });
  await bot.handleMessage(root);
  const inThread = { threadId: 'omt_keep', rootId: root.messageId, parentId: root.messageId };
  await bot.handleMessage(groupEvent({ sender: BOB, text: 'BOBQ1 补充问一下重试', ...inThread }));
  await bot.handleMessage(groupEvent({ sender: ALICE, text: 'ALICEQ2 再问一下超时', ...inThread }));
  await bot.handleMessage(groupEvent({ sender: BOB, text: '/new', ...inThread }));
  assert.match(feishu.replies.at(-1).text, /你在这个话题里/);
  const key = buildGroupThreadMemoryKey(GROUP, 'omt_keep');
  const texts = bot.ledger.getChatContext(key).turns.map((x) => x.text).join(' / ');
  assert.doesNotMatch(texts, /BOBQ1/);
  assert.match(texts, /ALICEROOT/);
  assert.match(texts, /ALICEQ2/);
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '继续', ...inThread }));
  assert.equal(calls.at(-1).conversationId, '', '底层会话作废，从记忆重建');
  assert.doesNotMatch(calls.at(-1).prompt, /BOBQ1/);
  assert.match(calls.at(-1).prompt, /ALICEQ2/);
});


const visibleToColleagues = (feishu) =>
  JSON.stringify([feishu.replies, feishu.sentTexts, feishu.sentCards, feishu.replyCards]);

test('第十轮 M1：群里和同事私聊发 /list 只看到报告人原话（路径遮挡），看不到 AI 分析摘要', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const runner = {
    ...chatRunner([]),
    analyzeBug: async () => ({
      plan: { summary: '导出超时：src/billing/secret-module.mjs 第42行没处理', rootCause: 'r', fixPlan: 'f', files: [], risk: 'low' },
      conversationId: 'a',
    }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner, extraConfig: { accessMode: 'org_open' } });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '导出报表报错 500 了，日志在 D:\\logs\\export.log' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bot.store.listBugs()[0].plan?.summary.includes('secret-module'), true, '负责人那边有分析');
  await bot.handleMessage(groupEvent({ sender: BOB, text: '/list' }));
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '/list', chatId: 'oc_alice_p2p', chatType: 'p2p' }));
  const seen = visibleToColleagues(feishu);
  assert.doesNotMatch(seen, /secret-module|导出超时|第42行|export\.log|logs\\\\export/);
  assert.match(seen, /导出报表报错 500/);
  assert.doesNotMatch(seen, /发 \/report/, '群版不提示只有负责人能用的 /report');

  // 同一类：群版的修好卡、拍板卡、汇总卡也只用原话
  const bug = { ...bot.store.listBugs()[0], status: 'fixed', fixResult: { branch: 'fix/x', changedFiles: ['M src/billing/secret-module.mjs'] } };
  for (const card of [
    buildFixResultCard(bug, { isGroup: true }),
    buildBugDecisionCard({ ...bug, status: 'approved' }, '', { isGroup: true }),
    buildDigestCard([{ ...bug, status: 'reported' }], { isGroup: true }),
  ]) {
    const txt = JSON.stringify(card);
    assert.doesNotMatch(txt, /secret-module|导出超时|第42行|export\.log/);
    assert.match(txt, /导出报表报错 500/);
  }
});

test('第十轮 L6：重复发同一句不占额度；限流记录落盘、重启不清零；超额那条到点自动转给负责人', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const runner = {
    ...chatRunner([]),
    analyzeBug: async () => ({ plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: [], risk: 'low' }, conversationId: 'a' }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });
  for (let i = 0; i < 6; i += 1) {
    await bot.handleMessage(groupEvent({ sender: ALICE, text: '首页报错 500 了，编号 SAME1' }));
  }
  for (let i = 2; i <= 5; i += 1) {
    await bot.handleMessage(groupEvent({ sender: ALICE, text: `第${i}个页面报错 500 了，编号 Z${i * 131}` }));
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bot.store.listBugs().length, 5);
  assert.equal(feishu.userCards.length, 5, '重复发的不占额度，5 条都转到了');
  assert.doesNotMatch(feishu.replies.map((r) => r.text).join('\n'), /先排着/);

  // 重启：新实例读同一份数据，第 6 条仍被限流
  const feishu2 = createFakeFeishu();
  const bot2 = createBot({ dataDir, repoDir, feishu: feishu2, runner });
  await bot2.handleMessage(groupEvent({ sender: ALICE, text: '支付页报错 500 了，编号 Z999' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.match(feishu2.replies.at(-1).text, /先排着/);
  assert.equal(feishu2.userCards.length, 0);
  for (const timer of (bot2._deferredRouteTimers || new Map()).values()) clearTimeout(timer);

  // 到点自动转：只有 1 个额度在 1 秒后腾出，排着的 3 条只转最早那 1 条，其余接着等
  const { dataDir: d3, repoDir: r3 } = tempEnv(t);
  const feishu3 = createFakeFeishu();
  const bot3 = createBot({ dataDir: d3, repoDir: r3, feishu: feishu3, runner });
  const now = Date.now();
  bot3.store.addOwnerRouteHit(BOB, now - 60 * 60 * 1000 + 300);
  for (let i = 0; i < 4; i += 1) bot3.store.addOwnerRouteHit(BOB, now - 1000 + i);
  for (const page of ['库存页', '商品页', '会员页']) {
    await bot3.handleMessage(groupEvent({ sender: BOB, text: `${page}报错 500 了，编号 W-${page.length}${page}` }));
    assert.match(feishu3.replies.at(-1).text, /先排着/);
  }
  assert.equal(feishu3.userCards.length, 0);
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(feishu3.userCards.length, 1, '额度腾出 1 个，只转 1 条');
  assert.match(JSON.stringify(feishu3.userCards[0].card), /库存页报错/);
  assert.equal(bot3.store.listBugs().filter((b) => b.routeDeferred).length, 2, '另外两条还排着');

  // 重启接上：新实例恢复待办时，排着的两条不会被立刻分析、私发负责人
  for (const timer of bot3._deferredRouteTimers.values()) clearTimeout(timer);
  const feishu4 = createFakeFeishu();
  const bot4 = createBot({ dataDir: d3, repoDir: r3, feishu: feishu4, runner });
  bot4.resumePendingWork();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(feishu4.userCards.length, 0, '重启不绕过限流');
  assert.equal(bot4._deferredRouteTimers.size, 2);
  for (const timer of bot4._deferredRouteTimers.values()) clearTimeout(timer);
});

test('第十轮 L7：话题里有分不清是谁问的旧记录时，/new 如实说明，不谎称已清空', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner([]) });
  const root = groupEvent({ sender: ALICE, text: '讲讲 LEGACYROOT 的退款逻辑' });
  await bot.handleMessage(root);
  const inThread = { threadId: 'omt_legacy', rootId: root.messageId, parentId: root.messageId };
  await bot.handleMessage(groupEvent({ sender: BOB, text: 'BOBLEGACY 补充问一下', ...inThread }));
  const key = buildGroupThreadMemoryKey(GROUP, 'omt_legacy');
  const ctx = bot.ledger.state.chats[key];
  for (const turn of ctx.turns) delete turn.speakerId; // 模拟升级前的旧记录
  bot.ledger.save();
  await bot.handleMessage(groupEvent({ sender: OWNER, text: '/new', ...inThread }));
  const text = feishu.replies.at(-1).text;
  assert.doesNotMatch(text, /已清空/);
  assert.match(text, /没有找到你问过的内容/);
  assert.match(text, /分不清是谁问的，没有动/);
  assert.ok(bot.ledger.getChatContext(key).turns.length > 0, '别人的旧记录没被误删');
});

test('第十一轮 L5：群版修好卡和失败卡不显示分支名、AI 修复说明、改动统计和带路径的失败原因', () => {
  const base = { id: 'BUG-777', rawText: '导出报表报错 500', plan: { summary: 'AI 摘要 secret' } };
  const okCard = JSON.stringify(
    buildFixResultCard(
      {
        ...base,
        status: 'fixed',
        fixResult: {
          branch: 'fix/secretbranch',
          responseSummary: '修好了 src/billing/secret-module.mjs 的超时',
          diffStat: ' src/billing/secret-module.mjs | 3 ++-',
          changedFiles: ['M src/billing/secret-module.mjs'],
        },
      },
      { isGroup: true },
    ),
  );
  assert.doesNotMatch(okCard, /secretbranch|secret-module|AI 的说明|改动统计|AI 摘要/);
  assert.match(okCard, /导出报表报错 500/);
  const failCard = JSON.stringify(
    buildFixResultCard(
      { ...base, status: 'failed', fixResult: { branch: 'fix/secretbranch', error: 'D:\\code\\secret\\a.mjs 写入失败' } },
      { isGroup: true },
    ),
  );
  assert.doesNotMatch(failCard, /secretbranch|secret|写入失败|D:/);
  // 负责人版照常完整
  const ownerCard = JSON.stringify(
    buildFixResultCard({ ...base, status: 'fixed', fixResult: { branch: 'fix/secretbranch', responseSummary: '说明', changedFiles: [] } }),
  );
  assert.match(ownerCard, /fix\/secretbranch/);
  assert.match(ownerCard, /AI 的说明/);
});

test('第十一轮 L6：排队条数有上限（每人 10 条），排着的不提前同步多维表格', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const runner = {
    ...chatRunner([]),
    analyzeBug: async () => ({ plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: [], risk: 'low' }, conversationId: 'a' }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner });
  const synced = [];
  bot._syncBugToBitable = async (id) => {
    synced.push(id);
  };
  for (let i = 1; i <= 17; i += 1) {
    await bot.handleMessage(groupEvent({ sender: ALICE, text: `第${i}个页面报错 500 了，编号 Q${i * 977}` }));
  }
  await new Promise((r) => setTimeout(r, 30));
  const bugs = bot.store.listBugs();
  assert.equal(bugs.length, 15, '5 条转负责人 + 10 条排队，第 16、17 条不登记');
  assert.equal(bugs.filter((b) => b.routeDeferred).length, 10);
  assert.match(feishu.replies.at(-1).text, /已经有 10 条排着等负责人了/);
  assert.equal(feishu.userCards.length, 5);
  assert.equal(new Set(synced).size, 5, '只有真转给负责人的 5 条同步了多维表格');
  assert.ok(bugs.filter((b) => b.routeDeferred).every((b) => !synced.includes(b.id)), '排着的一条都没同步');
  for (const timer of bot._deferredRouteTimers.values()) clearTimeout(timer);
});



test('分类结果校验：只认 {"category":"question|bug|change"}（可带不超过 200 字的 reason），其余一律不合法', () => {
  for (const [reply, cat] of [
    ['{"category":"question"}', 'question'],
    [' {"category":"bug"} ', 'bug'],
    ['```json\n{"category":"change"}\n```', 'change'],
    ['{"category":"BUG","reason":"页面报错"}', 'bug'],
  ]) {
    assert.deepEqual(parseColleagueClassification(reply), { ok: true, category: cat }, reply);
  }
  for (const reply of [
    '', '普通问题', 'bug', '{"category":"故障"}', '{"category":"other"}', '{"category":1}', '{"kind":"bug"}',
    '{"category":"bug","extra":1}', `{"category":"bug","reason":"${'长'.repeat(201)}"}`, '[{"category":"bug"}]', '{"category":"bug"',
  ]) {
    assert.equal(parseColleagueClassification(reply).ok, false, reply);
  }
  const p = buildColleagueClassifyPrompt('登录页白屏 X'.repeat(500));
  assert.ok(p.startsWith(COLLEAGUE_CLASSIFY_HEADER));
  assert.match(p, /不要调用任何工具/);
  assert.ok(p.length < 2600, '超长消息截断');
});

test('同事在群里问普通问题：先分类（只读、不续接会话、在空目录里、不带项目目录），再照常回答；回答提示词里没有任何分类说明', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const classifyCalls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls, { classifyCalls, replyFor: () => 'SSO 是单点登录 ANSWERBODY' }) });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '帮我讲讲 SSO 是什么' }));
  assert.equal(classifyCalls.length, 1);
  const c = classifyCalls[0];
  assert.equal(c.allowEdits, false);
  assert.equal(c.isGroup, true);
  assert.equal(c.strictReadonly, true, "和豆包转交一样强制只读");
  assert.equal(c.conversationId, '');
  assert.ok(c.repoPath.endsWith('classify-sandbox') && !c.repoPath.startsWith(repoDir), '不在项目目录里跑');
  assert.equal(c.skipFeishuPromptHint, true);
  assert.match(c.prompt, /帮我讲讲 SSO 是什么/);
  assert.equal(calls.length, 1, '分类之后照常回答一次');
  assert.doesNotMatch(calls[0].prompt, /消息分类|category/);
  assert.match(visibleToColleagues(feishu), /ANSWERBODY/);
  assert.equal(bot.store.listBugs().length, 0);
});

test('分类为报故障 / 要改代码：不回答，群里只简短确认，方案私发负责人；类型照分类结果', async (t) => {
  for (const [cat, ackRe] of [['bug', /转给负责人看了/], ['change', /转给负责人确认了/]]) {
    const { dataDir, repoDir } = tempEnv(t);
    const feishu = createFakeFeishu();
    const calls = [];
    const runner = {
      ...chatRunner(calls, { classify: () => cat }),
      analyzeBug: async () => ({ plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: ['src/x.mjs'], risk: 'low' }, conversationId: 'a' }),
    };
    const bot = createBot({ dataDir, repoDir, feishu, runner });
    await bot.handleMessage(groupEvent({ sender: ALICE, text: '订单页打开以后什么都看不到' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 0, `${cat}：不回答`);
    const bugs = bot.store.listBugs();
    assert.equal(bugs.length, 1);
    assert.equal(bugs[0].requestKind, cat);
    assert.match(visibleToColleagues(feishu), ackRe);
    assert.doesNotMatch(visibleToColleagues(feishu), /src\/x\.mjs/);
    assert.equal(feishu.userCards.length, 1, '方案卡私发负责人');
  }
});

test('分类异常（不合法、调用报错、额度用完、超时）一律按报故障转负责人，并记一条分类异常，重启后还能查到', async (t) => {
  const cases = [
    ['invalid', { classify: () => '我觉得是普通问题' }],
    ['error', { classify: () => { throw new Error('CLI 崩了'); } }],
    ['error', { classifyResult: { ok: false, quotaExhausted: true, error: '额度用完' } }],
    ['timeout', { classify: () => new Promise(() => {}) }],
  ];
  for (const [reason, opt] of cases) {
    const { dataDir, repoDir } = tempEnv(t);
    const feishu = createFakeFeishu();
    const calls = [];
    const base = chatRunner(calls, opt.classify ? { classify: opt.classify } : {});
    const runner = {
      ...base,
      chat: async (params) => {
        if (opt.classifyResult && isClassifyPrompt(params)) return opt.classifyResult;
        return base.chat(params);
      },
      analyzeBug: async () => ({ plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: [], risk: 'low' }, conversationId: 'a' }),
    };
    const warns = [];
    const bot = createBot({ dataDir, repoDir, feishu, runner, extraConfig: { colleagueClassifyTimeoutMs: 50 } });
    bot.logger = { ...bot.logger, warn: (m, meta) => warns.push({ m, meta }) };
    const ev = groupEvent({ sender: ALICE, text: '帮我看看这个' });
    await bot.handleMessage(ev);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls.length, 0, `${reason}：不回答`);
    assert.equal(bot.store.listBugs().length, 1, `${reason}：转负责人`);
    const misses = bot.store.getRouteMisses();
    assert.equal(misses.length, 1, reason);
    assert.equal(misses[0].reason, reason);
    assert.equal(misses[0].messageId, ev.messageId);
    assert.ok(warns.some((w) => /分类异常/.test(w.m)), `${reason}：日志里能搜到`);
    const again = createBot({ dataDir, repoDir, feishu: createFakeFeishu(), runner: chatRunner([]) });
    assert.equal(again.store.getRouteMisses().length, 1, '落盘');
  }
});

test('负责人本人的消息不分类；规则一眼认出的报故障直接转负责人，不多问一次 AI；同事私聊（开放档）也先分类', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const classifyCalls = [];
  const runner = {
    ...chatRunner(calls, { classifyCalls }),
    analyzeBug: async () => ({ plan: { summary: 's', rootCause: 'r', fixPlan: 'f', files: [], risk: 'low' }, conversationId: 'a' }),
  };
  const bot = createBot({ dataDir, repoDir, feishu, runner, extraConfig: { accessMode: 'org_open' } });
  await bot.handleMessage(groupEvent({ sender: OWNER, text: '讲讲退款流程' }));
  assert.equal(classifyCalls.length, 0, '负责人不分类');
  assert.equal(calls.length, 1);
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '订单页报错 500 了，编号 R1' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(classifyCalls.length, 0, '规则快速通道');
  assert.equal(bot.store.listBugs().length, 1);
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '帮我讲讲 OAuth', chatId: 'oc_alice_p2p', chatType: 'p2p' }));
  assert.equal(classifyCalls.length, 1, '同事私聊也分类');
  assert.equal(calls.length, 2);
});

test('兜底：发给同事的报错不露内部提示词（安全边界、分类提示词，折行或截一段也认）；正常报错原样显示', () => {
  const boundary = '【群聊安全边界】当前处于多人项目群只读问答模式，严禁读取、列出或总结当前工作目录以外的上级路径';
  for (const w of [10, 16, 30]) {
    for (let i = 0; i + w <= boundary.length; i += 4) {
      const folded = boundary.slice(i, i + w).replace(/(.{6})/g, '$1\n');
      assert.match(scrubGroupErrorText(`CLI 出错：${folded}`), /已隐藏/, `${w}@${i}`);
    }
  }
  assert.match(scrubGroupErrorText(`CLI 出错：${buildColleagueClassifyPrompt('x').slice(0, 60)}`), /已隐藏/);
  for (const e of [
    'chmod: cannot access to owner file', 'Error: 流量分流策略未生效', 'ENOENT: no such file ~/.codex/config.toml',
    'Request failed with status code 429', '命令执行超时（180 秒）',
  ]) {
    assert.equal(scrubGroupErrorText(e), e, e);
  }
});

test('切换 AI 重跑同事的待答问题：直接换 AI 回答，不再分类、不登记 BUG', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const classifyCalls = [];
  const bot = createBot({ dataDir, repoDir, feishu, runner: chatRunner(calls, { classifyCalls, replyFor: () => '重跑后的回答 RETRYBODY' }) });
  bot._rememberChatType(GROUP, 'group');
  const msg = groupEvent({ sender: ALICE, text: '消息推送一般怎么配置' });
  const pendingPromptId = bot.ledger.savePendingPrompt({
    chatId: GROUP,
    userText: '消息推送一般怎么配置',
    memoryKey: buildGroupUserMemoryKey(GROUP, ALICE),
    requesterOpenId: ALICE,
    isGroup: true,
    sourceMessageId: msg.messageId,
  });
  await bot._executeSwitchAndRetry({ chatId: GROUP, targetHarnessId: 'agy', pending: bot.ledger.consumePendingPrompt(pendingPromptId) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(classifyCalls.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(bot.store.listBugs().length, 0);
  assert.match(visibleToColleagues(feishu), /RETRYBODY/);
});

test('分类理由字数：提示词里说的上限和校验用的是同一个数', () => {
  assert.match(buildColleagueClassifyPrompt('x'), new RegExp(`不超过 ${MAX_CLASSIFY_REASON} 字`));
  assert.equal(parseColleagueClassification(JSON.stringify({ category: 'bug', reason: '长'.repeat(MAX_CLASSIFY_REASON) })).ok, true);
  assert.equal(parseColleagueClassification(JSON.stringify({ category: 'bug', reason: '长'.repeat(MAX_CLASSIFY_REASON + 1) })).ok, false);
});

test('分类用的空目录每次用完都清空，目录本身留着', async (t) => {
  const { dataDir, repoDir } = tempEnv(t);
  const feishu = createFakeFeishu();
  const calls = [];
  const bot = createBot({
    dataDir,
    repoDir,
    feishu,
    runner: chatRunner(calls, {
      classify: (p) => {
        fs.writeFileSync(path.join(p.repoPath, 'cache.tmp'), 'x');
        fs.mkdirSync(path.join(p.repoPath, '.cli-cache'), { recursive: true });
        return 'question';
      },
    }),
  });
  await bot.handleMessage(groupEvent({ sender: ALICE, text: '帮我讲讲 SSO 是什么' }));
  const dir = path.join(dataDir, 'classify-sandbox');
  assert.ok(fs.existsSync(dir));
  assert.deepEqual(fs.readdirSync(dir), []);
});
