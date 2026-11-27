import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgyRunner,
  assertSafeGitArgs,
  buildChatArgs,
  buildPlanArgs,
  buildSanitizedChildEnv,
  extractStructuredPlan,
  parseAgyJsonOutput,
} from '../src/agy-runner.mjs';
import { createBitableSync } from '../src/bitable.mjs';
import { FeishuAgyBot, parseCommand, splitTextNaturally } from '../src/bot.mjs';
import { matchExactChineseShortcut } from '../src/config-card.mjs';
import { loadConfig, validateRuntimeConfig } from '../src/config.mjs';
import { extractIncomingMessage, parsePostContent } from '../src/feishu.mjs';
import {
  clearSensitiveSecrets,
  createNoopLogger,
  redactSensitive,
  registerSensitiveSecrets,
} from '../src/logger.mjs';
import { createCustomHarnessStore } from '../src/harnesses/custom-store.mjs';
import { BotStore } from '../src/store.mjs';
import { validateSummaryCardPayload } from './contract-schema.test.mjs';

test('parseAgyJsonOutput and extractStructuredPlan parse real agy JSON output shape and block unsafe paths', () => {
  const sampleStdout = JSON.stringify({
    conversation_id: '052ae0e2-93ff-4db4-9527-a7c8d4e5cbeb',
    status: 'SUCCESS',
    response: '已完成分析。',
    duration_seconds: 12.3,
    num_turns: 2,
    usage: { total_tokens: 1500 },
    structured_output: {
      summary: '空指针异常',
      rootCause: 'src/app.mjs 第 42 行未判空',
      fixPlan: '补充空值检查并加单元测试',
      files: ['src/app.mjs'],
      risk: 'low',
    },
  });

  const parsed = parseAgyJsonOutput(sampleStdout);
  assert.equal(parsed.conversationId, '052ae0e2-93ff-4db4-9527-a7c8d4e5cbeb');
  assert.equal(parsed.status, 'SUCCESS');
  assert.equal(parsed.usage.total_tokens, 1500);

  const plan = extractStructuredPlan(parsed);
  assert.equal(plan.summary, '空指针异常');
  assert.deepEqual(plan.files, ['src/app.mjs']);
  assert.equal(plan.risk, 'low');

  // Must reject .env and path traversal
  assert.throws(
    () =>
      extractStructuredPlan({
        structuredOutput: {
          summary: 's',
          rootCause: 'r',
          fixPlan: 'f',
          files: ['.env'],
          risk: 'high',
        },
      }),
    /安全拦截/,
  );
  assert.throws(
    () =>
      extractStructuredPlan({
        structuredOutput: {
          summary: 's',
          rootCause: 'r',
          fixPlan: 'f',
          files: ['../outside.mjs'],
          risk: 'high',
        },
      }),
    /安全拦截/,
  );
});

test('extractStructuredPlan falls back to JSON inside response when structured_output is absent', () => {
  const parsed = parseAgyJsonOutput(
    JSON.stringify({
      conversation_id: 'conv-fallback',
      status: 'SUCCESS',
      response:
        '分析完成：\n```json\n{"summary":"接口超时","rootCause":"未加索引","fixPlan":"新增复合索引","files":["db/migrate.sql"],"risk":"HIGH"}\n```',
    }),
  );
  const plan = extractStructuredPlan(parsed);
  assert.equal(plan.summary, '接口超时');
  assert.equal(plan.risk, 'high');
  assert.deepEqual(plan.files, ['db/migrate.sql']);
});

test('Security guards block dangerous git commands, strip Feishu secrets from child env, and redact sensitive logs', () => {
  assert.throws(() => assertSafeGitArgs(['push', '--force', 'origin', 'main']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['push', '-f']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['push', '--force-with-lease']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['reset', '--hard', 'HEAD~1']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['clean', '-fdx']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['merge', 'fix/bug-1']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['checkout', 'main']), /安全拦截/);
  assert.throws(() => assertSafeGitArgs(['worktree', 'add', '-b', 'main', '/tmp/wt', 'HEAD']), /安全拦截/);

  // Safe git commands pass
  assert.doesNotThrow(() => assertSafeGitArgs(['status', '--porcelain']));
  assert.doesNotThrow(() => assertSafeGitArgs(['worktree', 'add', '-b', 'fix/bug-001', '/tmp/wt', 'HEAD']));

  // Child env strips Feishu/Lark secrets and injects UTF-8
  const sanitized = buildSanitizedChildEnv({
    PATH: 'C:\\Windows',
    FEISHU_APP_ID: 'cli_secret123456',
    FEISHU_APP_SECRET: 'super_secret_val',
    LARK_ENCRYPT_KEY: 'enc_key_123',
    NORMAL_VAR: 'ok',
  });
  assert.equal(sanitized.FEISHU_APP_ID, undefined);
  assert.equal(sanitized.FEISHU_APP_SECRET, undefined);
  assert.equal(sanitized.LARK_ENCRYPT_KEY, undefined);
  assert.equal(sanitized.NORMAL_VAR, 'ok');
  assert.equal(sanitized.PYTHONIOENCODING, 'utf-8');

  // Redaction masks registered secrets, tenant_access_token, Bearer tokens, and App IDs
  registerSensitiveSecrets(['my_real_feishu_secret_999']);
  try {
    const out = redactSensitive(
      'err FEISHU_APP_SECRET=my_real_feishu_secret_999 token=t-g104abcd1234567890 app=cli_demoapp1234567 Bearer xyz1234567890',
    );
    assert.equal(out.includes('my_real_feishu_secret_999'), false);
    assert.equal(out.includes('t-g104abcd1234567890'), false);
    assert.equal(out.includes('cli_demoapp1234567'), false);
    assert.equal(out.includes('xyz1234567890'), false);
    assert.match(out, /\[REDACTED\]/);
  } finally {
    clearSensitiveSecrets();
  }
});

test('AgyRunner enforces serial execution, detects read-only violation, rejects non-git repo fixes, and falls back when resume fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-runner-'));
  const repoDir = path.join(tmpDir, 'repo');
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    let activeCalls = 0;
    let maxConcurrency = 0;

    const mockExec = async (cmd, args) => {
      if (cmd === 'git') {
        if (args[0] === 'rev-parse') return { code: 0, stdout: 'true\n', stderr: '' };
        if (args[0] === 'branch') return { code: 0, stdout: 'main\n', stderr: '' };
        if (args[0] === 'worktree') {
          const wtPath = args[3];
          fs.mkdirSync(wtPath, { recursive: true });
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'status') return { code: 0, stdout: ' M src/a.mjs\n', stderr: '' };
        if (args[0] === 'diff') return { code: 0, stdout: ' src/a.mjs | 2 +-\n', stderr: '' };
      }

      activeCalls += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCalls);
      await new Promise((r) => setTimeout(r, 25));
      activeCalls -= 1;

      if (args.includes('--resume')) {
        return { code: 1, stdout: '', stderr: 'cannot resume conversation across worktree' };
      }
      if (args.includes('--json-schema')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            conversation_id: 'conv-plan-1',
            status: 'SUCCESS',
            response: 'ok',
            usage: { total_tokens: 320 },
            structured_output: {
              summary: '按钮点击无效',
              rootCause: '事件绑定名写错',
              fixPlan: '改成 onClick',
              files: ['src/a.mjs'],
              risk: 'low',
            },
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          conversation_id: 'conv-fix-2',
          status: 'SUCCESS',
          response: '已完成修复并运行语法检查通过',
          usage: { total_tokens: 640 },
        }),
        stderr: '',
      };
    };

    const config = {
      projectRoot: tmpDir,
      dataDir,
      agyBin: 'agy',
      agyModel: 'gemini-test',
      agyEffort: 'medium',
      agyPlanTimeout: '60s',
      agyFixTimeout: '60s',
      agyChatTimeout: '60s',
      agyDisableSlashCommands: false,
      allowNonGitFix: false,
      maxQueueLength: 20,
      planSchemaPath: path.join(tmpDir, 'schema.json'),
    };

    const planArgs = buildPlanArgs('hello', { ...config, agyPlanTimeout: '0s' });
    assert.equal(planArgs[planArgs.indexOf('--print') + 1], 'hello');
    assert.ok(planArgs.includes('--mode'));
    assert.ok(planArgs.includes('plan'));
    assert.ok(planArgs.includes('--json-schema'));
    assert.equal(planArgs.includes('--disable-slash-commands'), false);
    // 0s must be replaced with non-zero safe timeout
    assert.equal(planArgs[planArgs.indexOf('--print-timeout') + 1], '180s');

    const chatReadOnlyArgs = buildChatArgs('hi', config, 'conv-0');
    assert.equal(chatReadOnlyArgs[chatReadOnlyArgs.indexOf('--resume') + 1], 'conv-0');
    assert.equal(chatReadOnlyArgs[chatReadOnlyArgs.indexOf('--print') + 1], 'hi');
    assert.equal(chatReadOnlyArgs[chatReadOnlyArgs.indexOf('--mode') + 1], 'plan');
    assert.equal(chatReadOnlyArgs.includes('--json-schema'), false);

    const chatEditArgs = buildChatArgs('edit it', { ...config, chatAllowEdits: true }, '');
    assert.equal(chatEditArgs[chatEditArgs.indexOf('--mode') + 1], 'accept-edits');

    const runner = new AgyRunner(config, {
      logger: createNoopLogger(),
      execCommand: mockExec,
    });

    const bug = { id: 'BUG-001', rawText: '点击没反应', repoPath: repoDir, imagePaths: [] };
    const [p1, p2] = await Promise.all([runner.analyzeBug(bug), runner.analyzeBug(bug)]);
    assert.equal(maxConcurrency, 1);
    assert.equal(p1.plan.summary, '按钮点击无效');
    assert.equal(p2.conversationId, 'conv-plan-1');

    const fixResult = await runner.fixBug({
      ...bug,
      agyConversationId: 'conv-plan-1',
      plan: p1.plan,
    });
    assert.match(fixResult.branch, /^fix\/bug-001-/);
    assert.deepEqual(fixResult.changedFiles, ['M src/a.mjs']);
    assert.equal(fixResult.conversationId, 'conv-fix-2');

    // Phase 1 read-only violation detection (git status changed during analyzeBug)
    let statusCall = 0;
    const dirtyRunner = new AgyRunner(config, {
      logger: createNoopLogger(),
      execCommand: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'rev-parse') return { code: 0, stdout: 'true\n', stderr: '' };
        if (cmd === 'git' && args[0] === 'status') {
          statusCall += 1;
          return { code: 0, stdout: statusCall === 1 ? '' : ' M src/dirty.mjs\n', stderr: '' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            conversation_id: 'c1',
            status: 'SUCCESS',
            response: 'ok',
            structured_output: {
              summary: 's',
              rootCause: 'r',
              fixPlan: 'f',
              files: ['src/dirty.mjs'],
              risk: 'low',
            },
          }),
          stderr: '',
        };
      },
    });
    await assert.rejects(() => dirtyRunner.analyzeBug(bug), /安全违规/);

    // Non-git directory must be refused when allowNonGitFix=false
    const nonGitRunner = new AgyRunner(config, {
      logger: createNoopLogger(),
      execCommand: async (cmd) =>
        cmd === 'git'
          ? { code: 128, stdout: '', stderr: 'not a git repository' }
          : { code: 0, stdout: '{}', stderr: '' },
    });
    await assert.rejects(() => nonGitRunner.fixBug(bug), /不是 Git 仓库/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Feishu attachments, Bitable sync/polling, /bind, Card 2.0 approval and idempotent double-click flow', async () => {
  const postParsed = parsePostContent({
    zh_cn: {
      title: '报错截图',
      content: [
        [{ tag: 'text', text: '页面崩溃了' }],
        [{ tag: 'img', image_key: 'img_v3_001' }],
      ],
    },
  });
  assert.equal(postParsed.text, '报错截图\n页面崩溃了');
  assert.deepEqual(postParsed.imageKeys, ['img_v3_001']);

  const incomingPost = extractIncomingMessage(
    {
      header: { event_id: 'evt_100' },
      message: {
        message_id: 'om_100',
        chat_id: 'oc_group1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [{ tag: 'text', text: '@_user_1 /bug 登录报错' }],
              [{ tag: 'img', image_key: 'img_v3_001' }],
              [{ tag: 'file', file_key: 'file_v3_002', file_name: 'error.log' }],
            ],
          },
        }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
    },
    'ou_bot',
  );
  assert.equal(incomingPost.eventId, 'evt_100');
  assert.equal(incomingPost.text, '/bug 登录报错');
  assert.equal(incomingPost.mentionedBot, true);
  assert.equal(incomingPost.attachments.length, 2);
  assert.deepEqual(parseCommand(incomingPost.text), { command: 'bug', arg: '登录报错' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-bot-'));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    const store = new BotStore({ dataDir: path.join(tmpDir, 'data') });
    const sentTexts = [];
    const sentCards = [];
    const analyzedBugs = [];
    const bitableCalls = { create: [], update: [], list: 0 };

    const bitableClient = {
      bitable: {
        v1: {
          appTableRecord: {
            async create(req) {
              bitableCalls.create.push(req.data.fields);
              return { code: 0, data: { record: { record_id: `rec_${bitableCalls.create.length}` } } };
            },
            async update(req) {
              bitableCalls.update.push({ recordId: req.path.record_id, fields: req.data.fields });
              return { code: 0, data: { record: { record_id: req.path.record_id } } };
            },
            async list() {
              bitableCalls.list += 1;
              return {
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      record_id: 'rec_from_sheet_1',
                      fields: {
                        标题: '支付回调验签失败',
                        问题描述: '回调 body 为空时抛异常',
                        状态: '待分析',
                        反馈人: '产品小美',
                      },
                    },
                  ],
                },
              };
            },
          },
        },
      },
    };

    const bitable = createBitableSync({
      client: bitableClient,
      appToken: 'app_demo',
      tableId: 'tbl_demo',
      logger: createNoopLogger(),
    });

    const fakeFeishu = {
      getConnectionState: () => '已连接',
      downloadMessageAttachments: async (_msgId, atts) => ({
        saved: atts.map((a) => ({ ...a, localPath: path.join(tmpDir, a.fileName) })),
        skipped: [],
        paths: atts.map((a) => path.join(tmpDir, a.fileName)),
      }),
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
      sendCardToUser: async (openId, card) => {
        ownerCards.push({ openId, card });
        return { code: 0 };
      },
      sendTextToUser: async (openId, text) => {
        ownerTexts.push({ openId, text });
        return { code: 0 };
      },
    };
    const ownerCards = [];
    const ownerTexts = [];
    const fakeRunner = {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      analyzeBug: async (bug) => {
        analyzedBugs.push(bug);
        return {
          plan: {
            summary: '登录态过期未跳转',
            rootCause: '拦截器漏处理 401',
            fixPlan: '补充 401 跳转登录页',
            files: ['src/http.js'],
            risk: 'low',
          },
          conversationId: 'conv-1',
          usage: { total_tokens: 500 },
        };
      },
      fixBug: async () => ({
        branch: 'fix/bug-001-test',
        worktreePath: '/tmp/wt',
        changedFiles: ['M src/http.js'],
        diffStat: ' src/http.js | 5 +++++',
        responseSummary: '完成修改',
        conversationId: 'conv-2',
        usage: { total_tokens: 900 },
        finishedAt: new Date().toISOString(),
      }),
      chat: async () => ({ reply: '你好，这是只读回答', conversationId: 'conv-chat' }),
    };

    const bot = new FeishuAgyBot({
      config: {
        targetRepo: repoDir,
        reportChatId: '',
        defaultDmMode: 'bug',
        allowedChatIds: [],
        allowedUserIds: [],
        codeApproverUserIds: ['ou_alice', 'ou_boss'],
        maxQueueLength: 20,
        maxDailyRuns: 50,
      },
      store,
      runner: fakeRunner,
      scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
      feishu: fakeFeishu,
      bitable,
      logger: createNoopLogger(),
    });

    // 1. Test /bind command
    await bot.handleMessage({
      messageId: 'om_bind',
      chatId: 'oc_group1',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_alice',
      text: '/bind',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    assert.equal(store.getReportChatId(), 'oc_group1');

    // 2. Test post message with image + file attachments
    await bot.handleMessage(incomingPost);
    await new Promise((r) => setTimeout(r, 40));

    // 需求变更：群里 /bug 登记的问题，排查方案直接私发负责人（状态即为已推送），不再等群里汇总。
    assert.equal(store.getBug('BUG-001').status, 'reported');
    assert.equal(ownerCards.length, 1);
    assert.equal(ownerCards[0].openId, 'ou_alice');
    assert.equal(analyzedBugs[0].imagePaths.length, 2);
    assert.equal(store.getBug('BUG-001').bitableRecordId, 'rec_1');

    // 3. Test digest report + Card JSON 2.0 validation
    const reportRes = await bot.pushDigestReport({ manual: true });
    assert.equal(reportRes.pushed, true);
    assert.equal(store.getBug('BUG-001').status, 'reported');
    // 需求变更：汇总目标是群时，方案卡私发负责人，群里只说一句
    assert.equal(sentCards.length, 0);
    assert.equal(ownerCards.length, 2);
    assert.ok(sentTexts.some((t) => /私发给负责人/.test(t)));
    assert.equal(
      validateSummaryCardPayload(ownerCards[1].card, {
        allowedActions: ['approve_bug', 'reject_bug', 'approve_all'],
      }).ok,
      true,
    );

    // 4. 需求变更：审批只认负责人本人（这里负责人是第一个审批人 ou_alice），其他审批人点同意被拒
    const otherApprover = bot.handleCardAction({
      operatorOpenId: 'ou_boss',
      value: { action: 'approve_bug', bugId: 'BUG-001', digestBugIds: ['BUG-001'] },
    });
    assert.equal(otherApprover.toast.type, 'warning');
    const actionResp = bot.handleCardAction({
      operatorOpenId: 'ou_alice',
      value: { action: 'approve_bug', bugId: 'BUG-001', digestBugIds: ['BUG-001'] },
    });
    assert.equal(actionResp.toast.type, 'success');
    assert.ok(actionResp.card);

    const dupClick = bot.handleCardAction({
      operatorOpenId: 'ou_alice',
      value: { action: 'approve_bug', bugId: 'BUG-001', digestBugIds: ['BUG-001'] },
    });
    assert.equal(dupClick.toast.type, 'info');
    assert.match(dupClick.toast.content, /无需重复操作/);

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(store.getBug('BUG-001').status, 'fixed');
    // 群里不出现任何方案卡或结果卡；修复结果卡私发负责人，群里只收到一句「修好了」
    assert.equal(sentCards.length, 0);
    assert.equal(ownerCards.length, 3);
    assert.ok(sentTexts.some((t) => /BUG-001 已经修好了/.test(t)));

    // Verify Bitable received status transitions including 已修复
    assert.ok(bitableCalls.create.length >= 1);
    assert.ok(bitableCalls.update.some((u) => u.fields['状态'] === '已修复'));
    assert.ok(bitableCalls.update.some((u) => u.fields['修复分支'] === 'fix/bug-001-test'));

    // 5. Test polling pending bugs from Bitable
    const pollRes1 = await bot.pollBitablePendingBugs();
    assert.equal(pollRes1.imported, 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(store.findBugByBitableRecordId('rec_from_sheet_1').status, 'planned');

    // Second poll must not duplicate already imported record
    const pollRes2 = await bot.pollBitablePendingBugs();
    assert.equal(pollRes2.imported, 0);
    assert.equal(pollRes2.skipped, 1);

    // Verify daily token usage ledger recorded runs
    const usage = store.getDailyUsage();
    assert.ok(usage.runs >= 3);
    assert.ok(usage.totalTokens >= 1900);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig defaults to chat-first with optional TARGET_REPO, and bot handles chat, /mode, long replies, and non-git fix guard', async () => {
  const cfg = loadConfig({
    skipEnvFile: true,
    env: {
      FEISHU_APP_ID: 'cli_test_optional_repo',
      FEISHU_APP_SECRET: 'secret_test_value_1234',
    },
  });
  assert.equal(cfg.defaultDmMode, 'chat');
  assert.equal(cfg.chatAllowEdits, false);
  assert.equal(cfg.targetRepo, '');
  assert.ok(cfg.defaultWorkDir && fs.existsSync(cfg.defaultWorkDir));
  assert.deepEqual(validateRuntimeConfig(cfg), []);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-chat-first-'));
  const nonGitDir = path.join(tmpDir, 'plain-folder');
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    // Verify AgyRunner.chat() runs in non-git defaultWorkDir without --json-schema
    const runnerCalls = [];
    const realRunner = new AgyRunner(
      {
        ...cfg,
        projectRoot: tmpDir,
        dataDir: path.join(tmpDir, 'runner-data'),
        defaultWorkDir: nonGitDir,
      },
      {
        logger: createNoopLogger(),
        execCommand: async (cmd, args, opts) => {
          runnerCalls.push({ cmd, args, cwd: opts.cwd });
          return {
            code: 0,
            stdout: JSON.stringify({
              conversation_id: 'conv-non-git-1',
              status: 'SUCCESS',
              response: '这是在非 Git 目录下的直接对话回复',
              usage: { total_tokens: 120 },
            }),
            stderr: '',
          };
        },
      },
    );

    const directRes = await realRunner.chat({ prompt: '你好', repoPath: '' });
    assert.equal(directRes.reply, '这是在非 Git 目录下的直接对话回复');
    assert.equal(directRes.conversationId, 'conv-non-git-1');
    assert.equal(runnerCalls[0].cwd, nonGitDir);
    assert.equal(runnerCalls[0].args.includes('--json-schema'), false);
    assert.equal(runnerCalls[0].args[runnerCalls[0].args.indexOf('--mode') + 1], 'plan');

    // Verify natural text chunking helper
    const longParagraph = `${'第一段内容。\n'.repeat(120)}\n\n${'第二段内容。\n'.repeat(120)}`;
    const chunks = splitTextNaturally(longParagraph, 1000);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((c) => c.length <= 1000));

    // Verify Bot chat-first flow without TARGET_REPO
    const store = new BotStore({ dataDir: path.join(tmpDir, 'bot-data') });
    const sentTexts = [];
    const sentCards = [];
    const chatCalls = [];
    let nextReply = '你好，请问有什么可以帮您？';

    const bot = new FeishuAgyBot({
      config: {
        ...cfg,
        targetRepo: '',
        dataDir: path.join(tmpDir, 'bot-data'),
        defaultWorkDir: nonGitDir,
      },
      store,
      runner: {
        getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
        chat: async (params) => {
          chatCalls.push(params);
          return {
            reply: nextReply,
            conversationId: params.conversationId || `conv-${chatCalls.length}`,
            usage: { total_tokens: 100 },
          };
        },
        analyzeBug: async (bug) => ({
          plan: {
            summary: `分析：${bug.rawText}`,
            rootCause: '空值未判断',
            fixPlan: '增加判空',
            files: ['index.js'],
            risk: 'low',
          },
          conversationId: 'conv-bug-1',
          usage: { total_tokens: 200 },
        }),
        fixBug: async () => {
          throw new Error('should not reach fixBug without git repo');
        },
      },
      scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
      feishu: {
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
      },
      logger: createNoopLogger(),
    });

    // 1. DM without command -> direct chat with Antigravity
    await bot.handleMessage({
      messageId: 'om_dm_1',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '帮我查一下今天的日志结构',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0].repoPath, '');
    assert.equal(chatCalls[0].allowEdits, false);
    assert.equal(store.getChatSession('oc_dm_1').conversationId, 'conv-1');

    // 2. Group @bot without command -> direct chat & keeps group context
    nextReply = '长回复测试\n\n'.repeat(250);
    await bot.handleMessage({
      messageId: 'om_grp_1',
      chatId: 'oc_grp_1',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '总结一下当前架构',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    assert.equal(chatCalls.length, 2);
    assert.equal(sentCards.length, 1); // long reply sent as Card 2.0
    assert.equal(validateSummaryCardPayload(sentCards[0], { allowReadOnlyCard: true }).ok, true);

    // 3. /mode toggles edits & bug/chat
    await bot.handleMessage({
      messageId: 'om_mode_1',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '/mode edits',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    nextReply = '已按允许编辑模式处理';
    await bot.handleMessage({
      messageId: 'om_dm_2',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '继续刚才的问题',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    assert.equal(chatCalls[2].conversationId, 'conv-1');
    assert.equal(chatCalls[2].allowEdits, true);

    // 4. Switch DM to bug mode via /mode bug, verify plain text creates Bug; switch back to chat
    await bot.handleMessage({
      messageId: 'om_mode_2',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '/mode bug',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    await bot.handleMessage({
      messageId: 'om_bug_1',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '导出按钮偶发无响应',
      imageKeys: [],
      attachments: [],
      mentionedBot: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(store.getBug('BUG-001').status, 'planned');

    await bot.pushDigestReport({ chatId: 'oc_dm_1', manual: true });
    assert.equal(store.getBug('BUG-001').status, 'reported');

    // 5. Clicking approve_bug when no git repo configured must warn instead of creating worktree
    const approveWithoutRepo = bot.handleCardAction({
      operatorOpenId: 'ou_owner',
      value: { action: 'approve_bug', bugId: 'BUG-001', digestBugIds: ['BUG-001'] },
    });
    assert.equal(approveWithoutRepo.toast.type, 'warning');
    assert.match(approveWithoutRepo.toast.content, /\/repo/);
    assert.equal(store.getBug('BUG-001').status, 'reported');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bot enforces fail-closed unbound auth, auto-claims first P2P owner, and supports 4-digit pairing code rebind', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-owner-rebind-'));
  try {
    const store = new BotStore({ dataDir: path.join(tmpDir, 'data') });
    const sentTexts = [];
    const sentCards = [];
    const bot = new FeishuAgyBot({
      config: {
        targetRepo: tmpDir,
        defaultDmMode: 'chat',
        chatAllowEdits: false,
        dataDir: path.join(tmpDir, 'data'),
      },
      store,
      runner: {
        getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
        chat: async () => ({ reply: '你好，负责人', conversationId: 'conv-1' }),
      },
      scheduler: { getNextRunLabel: () => '2026-11-26 10:00' },
      feishu: {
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
      },
      logger: createNoopLogger(),
    });

    // 1. Fail-closed when unbound: _isCodeApprover is false and group user cannot /bind or /repo or approve_bug
    assert.equal(bot._isCodeApprover('ou_anyone'), false);
    await bot.handleMessage({
      messageId: 'om_unbound_bind',
      chatId: 'oc_grp_unbound',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_colleague',
      text: '/bind',
      mentionedBot: true,
    });
    assert.match(sentTexts[sentTexts.length - 1], /私聊发任意一句话完成绑定/);
    assert.equal(store.getReportChatId(), '');

    await bot.handleMessage({
      messageId: 'om_unbound_repo',
      chatId: 'oc_grp_unbound',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_colleague',
      text: '/repo',
      mentionedBot: true,
    });
    assert.match(sentTexts[sentTexts.length - 1], /私聊发任意一句话完成绑定/);

    const unboundApprove = bot.handleCardAction({
      chatId: 'oc_grp_unbound',
      operatorOpenId: 'ou_colleague',
      value: { action: 'approve_bug', bugId: 'BUG-001' },
    });
    assert.equal(unboundApprove.toast.type, 'warning');
    assert.match(unboundApprove.toast.content, /完成绑定/);

    // 2. First P2P message auto-claims sole owner without extra spam bubble
    await bot.handleMessage({
      messageId: 'om_first_p2p',
      chatId: 'oc_dm_owner',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner_one',
      text: '设置',
    });
    assert.equal(bot.ownerAccess.isOwner('ou_owner_one'), true);
    assert.equal(bot._isCodeApprover('ou_owner_one'), true);
    assert.equal(bot._isCodeApprover('ou_colleague'), false);
    assert.equal(sentCards.length, 1);

    // 3. 4-digit pairing code rebind: wrong attempts decrement and expire; valid code transfers ownership
    const rebind1 = bot.ownerAccess.startRebindCode();
    assert.match(rebind1.code, /^\d{4}$/);
    const wrongCode = rebind1.code === '0000' ? '1111' : '0000';

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await bot.handleMessage({
        messageId: `om_rebind_bad_${attempt}`,
        chatId: 'oc_dm_new',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_owner_two',
        text: wrongCode,
      });
      assert.match(sentTexts[sentTexts.length - 1], new RegExp(`还剩 ${5 - attempt} 次机会`));
      assert.equal(bot.ownerAccess.isOwner('ou_owner_one'), true);
    }

    await bot.handleMessage({
      messageId: 'om_rebind_bad_5',
      chatId: 'oc_dm_new',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner_two',
      text: wrongCode,
    });
    assert.match(sentTexts[sentTexts.length - 1], /已失效/);

    const rebind2 = bot.ownerAccess.startRebindCode();
    await bot.handleMessage({
      messageId: 'om_rebind_ok',
      chatId: 'oc_dm_new',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner_two',
      text: rebind2.code,
    });
    assert.match(sentTexts[sentTexts.length - 1], /唯一负责人/);
    assert.equal(bot.ownerAccess.isOwner('ou_owner_two'), true);
    assert.equal(bot.ownerAccess.isOwner('ou_owner_one'), false);
    assert.equal(bot._isCodeApprover('ou_owner_two'), true);
    assert.equal(bot._isCodeApprover('ou_owner_one'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FeishuAgyBot runs harness diagnostics for shortcuts, NL questions, and card actions with owner-only bind_discovered_harness_path', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-diag-bot-'));
  try {
    const store = new BotStore({ dataDir: tmpDir });
    const customStore = createCustomHarnessStore({ dataDir: tmpDir });
    const fakeCodexBin = path.join(tmpDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(fakeCodexBin, '@echo off\n', 'utf8');

    const sentCards = [];
    const sentTexts = [];
    const updatedCards = [];
    const diagCalls = [];
    const adviceCalls = [];

    const feishu = {
      async sendCard(chatId, card) {
        sentCards.push({ chatId, card });
        return { data: { message_id: `om_card_${sentCards.length}` } };
      },
      async replyCard(messageId, card) {
        sentCards.push({ replyTo: messageId, card });
        return { data: { message_id: `om_card_${sentCards.length}` } };
      },
      async sendText(chatId, text) {
        sentTexts.push({ chatId, text });
        return { data: { message_id: `om_text_${sentTexts.length}` } };
      },
      async replyText(messageId, text) {
        sentTexts.push({ replyTo: messageId, text });
        return { data: { message_id: `om_text_${sentTexts.length}` } };
      },
      async patchCard(messageId, card) {
        updatedCards.push({ messageId, card });
      },
      async updateCard(tokenOrId, card) {
        updatedCards.push({ tokenOrId, card });
      },
    };

    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'org_open', defaultHarness: 'agy', dataDir: tmpDir },
      feishu,
      store,
      customStore,
      harnesses: [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
      discoverHarnessesFn: async () => [
        { id: 'agy', name: 'Antigravity', installed: true, ready: true },
        { id: 'codex', name: 'Codex', installed: true, ready: Boolean(customStore.getPathOverrides().codex) },
      ],
      runHarnessDiagnosticsFn: async (opts) => {
        diagCalls.push(opts);
        return {
          summaryText: '在非默认目录找到 Codex',
          findings: [
            {
              id: 'codex',
              label: 'Codex',
              category: 'found_in_unlisted_dir',
              discoveredBinPath: fakeCodexBin,
              message: `在非默认目录扫到可执行程序：${fakeCodexBin}`,
            },
          ],
        };
      },
      askReadyAiForDiagnosisFn: async (opts) => {
        adviceCalls.push(opts);
        return {
          ok: true,
          usedAi: true,
          advisorLabel: 'Antigravity',
          advice: '在额外目录找到了 Codex，可点击下方按钮一键绑定启用。',
        };
      },
      logger: createNoopLogger(),
    });

    // Non-owner colleague cannot run machine diagnostics
    await bot.handleMessage({
      messageId: 'om_col_diag',
      chatId: 'oc_col_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_colleague',
      text: '自检',
    });
    assert.equal(diagCalls.length, 0);
    assert.match(sentTexts[sentTexts.length - 1].text, /仅负责人/);

    // Owner sends exact shortcut '诊断'
    await bot.handleMessage({
      messageId: 'om_own_diag',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '诊断',
    });
    assert.equal(diagCalls.length, 1);
    assert.equal(adviceCalls.length, 1);
    const diagCard = sentCards[sentCards.length - 1].card;
    const diagCardJson = JSON.stringify(diagCard);
    assert.match(diagCardJson, /bind_discovered_harness_path/);
    assert.match(diagCardJson, /diagnose_harnesses/);

    // Owner sends natural-language question about why Codex wasn't detected
    await bot.handleMessage({
      messageId: 'om_own_nl_diag',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '为什么检测不到 codex',
    });
    assert.equal(diagCalls.length, 2);
    assert.match(diagCalls[1].targetQuery.toLowerCase(), /codex/);
    assert.equal(adviceCalls.length, 2);

    // Card action diagnose_harnesses: blocked for colleague, succeeds for owner
    const colCardDiag = bot.handleCardAction({
      messageId: 'om_card_1',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_colleague',
      value: { action: 'diagnose_harnesses', targetQuery: 'codex' },
    });
    assert.equal(colCardDiag.toast.type, 'warning');
    assert.match(colCardDiag.toast.content, /仅负责人/);

    const ownCardDiag = bot.handleCardAction({
      messageId: 'om_card_1',
      token: 'tok_diag_1',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      value: { action: 'diagnose_harnesses', targetQuery: 'codex' },
    });
    assert.equal(ownCardDiag.toast.type, 'info');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(diagCalls.length, 3);

    // Card action bind_discovered_harness_path: blocked for colleague, succeeds for owner
    const colBind = bot.handleCardAction({
      messageId: 'om_card_1',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_colleague',
      value: { action: 'bind_discovered_harness_path', harnessId: 'codex', binPath: fakeCodexBin },
    });
    assert.equal(colBind.toast.type, 'warning');
    assert.equal(customStore.getPathOverrides().codex, undefined);

    const ownBind = bot.handleCardAction({
      messageId: 'om_card_1',
      token: 'tok_bind_1',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      value: { action: 'bind_discovered_harness_path', harnessId: 'codex', binPath: fakeCodexBin },
    });
    assert.equal(ownBind.toast.type, 'info');
    assert.equal(customStore.getPathOverrides().codex, path.resolve(fakeCodexBin));
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(updatedCards.some((entry) => JSON.stringify(entry.card).includes('绑定成功')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FeishuAgyBot supports plain Chinese exact shortcuts stop/repo/undo/quota/diagnose with owner isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-cn-shortcuts-'));
  try {
    assert.deepEqual(matchExactChineseShortcut('停止'), { command: 'stop', arg: '', shortcut: '停止' });
    assert.deepEqual(matchExactChineseShortcut('停'), { command: 'stop', arg: '', shortcut: '停' });
    assert.deepEqual(matchExactChineseShortcut('换目录'), { command: 'repo', arg: '', shortcut: '换目录' });
    assert.deepEqual(matchExactChineseShortcut('切项目'), { command: 'repo', arg: '', shortcut: '切项目' });
    assert.deepEqual(matchExactChineseShortcut('撤回'), { command: 'undo', arg: '', shortcut: '撤回' });
    assert.deepEqual(matchExactChineseShortcut('用量'), { command: 'quota', arg: '', shortcut: '用量' });
    assert.deepEqual(matchExactChineseShortcut('额度'), { command: 'quota', arg: '', shortcut: '额度' });
    assert.deepEqual(matchExactChineseShortcut('自检'), { command: 'diagnose', arg: '', shortcut: '自检' });
    assert.deepEqual(matchExactChineseShortcut('诊断'), { command: 'diagnose', arg: '', shortcut: '诊断' });

    const repoDir = path.join(tmpDir, 'demo-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const store = new BotStore({ dataDir: tmpDir });
    const sentCards = [];
    const sentTexts = [];
    const pluginCalls = [];
    const cancelCalls = [];

    const feishu = {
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
    };

    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'org_open', targetRepo: repoDir, dataDir: tmpDir },
      feishu,
      store,
      runner: {
        cancelChat: async (chatId, runId) => {
          cancelCalls.push({ chatId, runId });
        },
      },
      harnesses: [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
      workspacePlugin: {
        commands: {
          '/repo': async (opts) => {
            pluginCalls.push({ cmd: '/repo', opts });
            return { text: 'repo-switcher-ok' };
          },
          '/diff': async (opts) => {
            pluginCalls.push({ cmd: '/diff', opts });
            return { text: 'undo-preview-ok' };
          },
        },
      },
      logger: createNoopLogger(),
    });

    // Colleague is blocked on owner-only shortcuts '换目录', '切项目', and '撤回'
    for (const phrase of ['换目录', '切项目', '撤回']) {
      await bot.handleMessage({
        messageId: `om_col_${phrase}`,
        chatId: 'oc_col_dm',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_colleague',
        text: phrase,
      });
      assert.match(sentTexts[sentTexts.length - 1].text, /仅负责人/);
    }
    assert.equal(pluginCalls.length, 0);

    // Owner triggers '切项目' -> /repo, and '撤回' -> /diff undo view
    await bot.handleMessage({
      messageId: 'om_own_repo',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '切项目',
    });
    assert.equal(pluginCalls[0].cmd, '/repo');

    await bot.handleMessage({
      messageId: 'om_own_undo',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '撤回',
    });
    assert.equal(pluginCalls[1].cmd, '/diff');

    // '用量' and '额度' render quota Card 2.0
    await bot.handleMessage({
      messageId: 'om_own_quota',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '额度',
    });
    assert.match(JSON.stringify(sentCards[sentCards.length - 1].card), /今日用量与额度/);

    // '停' stops an active run in the same chat
    bot._activeRuns.set('oc_own_dm', {
      runId: 'run_stop_1',
      chatId: 'oc_own_dm',
      harnessLabel: 'Antigravity',
      requesterOpenId: 'ou_owner',
      chatType: 'p2p',
      cancelled: false,
      finished: false,
    });
    await bot.handleMessage({
      messageId: 'om_own_stop',
      chatId: 'oc_own_dm',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      text: '停',
    });
    assert.equal(bot._activeRuns.size, 0);
    assert.equal(cancelCalls.length, 1);
    assert.equal(cancelCalls[0].runId, 'run_stop_1');
    assert.match(sentTexts[sentTexts.length - 1].text, /已停止/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
