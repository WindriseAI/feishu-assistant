import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hasRuntimeDependencies } from '../bin/feishu-harness-bot.mjs';
import { createOwnerAccessController } from '../src/auth/owner-access.mjs';
import {
  FeishuAgyBot,
  detectHarnessDiagnosisIntent,
  extractDiagnosisTargetQuery,
  matchFallbackChineseShortcut,
} from '../src/bot.mjs';
import { buildDigestCard, buildHelpCard, buildSelect } from '../src/cards.mjs';
import { buildConfigCard } from '../src/config-card.mjs';
import { ContextLedger } from '../src/context-ledger.mjs';
import { FeishuBridge, extractCardAction } from '../src/feishu.mjs';
import {
  buildHarnessSelectorCard,
  buildQuotaFallbackCard,
  handleModelCardAction,
  normalizeHarnessEntry,
} from '../src/harness-cards.mjs';
import {
  buildHarnessArgs,
  parseHarnessOutput,
  runHarnessTask,
  stripAnsi,
} from '../src/harnesses/adapters.mjs';
import {
  adaptDoctorTextForChannel,
  askReadyAiForDiagnosis,
  runHarnessDiagnostics,
} from '../src/harnesses/diagnostic-doctor.mjs';
import { HARNESS_LABELS } from '../src/harnesses/labels.mjs';
import { SUPPORTED_HARNESSES, discoverHarnesses, getHarnessDescriptor } from '../src/harnesses/registry.mjs';
import { scanNativeSessions } from '../src/sessions/native-session-scanner.mjs';
import { BotStore } from '../src/store.mjs';
import { parseAndFormatMobileDiff } from '../src/workspace/diff-and-undo.mjs';
import { buildDiffAndUndoCard } from '../src/workspace/workspace-session-cards.mjs';

function makeTempDir(prefix = 'feishu-d01-d32-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createNoopLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

test('D-01 & D-09: buildHelpCard lists core Chinese shortcuts and /start welcomes & auto-claims first owner', async () => {
  const helpCard = buildHelpCard({ defaultDmMode: 'chat' });
  const helpJson = JSON.stringify(helpCard);
  for (const kw of ['设置', '换AI', '新对话', '历史', '换目录', '自检', '状态', '用量', '停止', '撤回']) {
    assert.ok(helpJson.includes(kw), `buildHelpCard missing shortcut: ${kw}`);
  }

  const tmpDir = makeTempDir('d01-start-');
  try {
    const store = new BotStore({ dataDir: tmpDir });
    const ownerAccess = createOwnerAccessController({ dataDir: tmpDir });
    const sentCards = [];
    const sentTexts = [];
    const bot = new FeishuAgyBot({
      config: { dataDir: tmpDir, defaultHarness: 'agy', defaultDmMode: 'chat' },
      store,
      ownerAccess,
      feishu: {
        getConnectionState: () => '已连接',
        sendCard: async (chatId, card) => {
          sentCards.push({ chatId, card });
          return { data: { message_id: `om_c_${sentCards.length}` } };
        },
        replyCard: async (mid, card) => {
          sentCards.push({ replyTo: mid, card });
          return { data: { message_id: `om_c_${sentCards.length}` } };
        },
        sendText: async (chatId, text) => {
          sentTexts.push({ chatId, text });
          return { data: { message_id: `om_t_${sentTexts.length}` } };
        },
        replyText: async (mid, text) => {
          sentTexts.push({ replyTo: mid, text });
          return { data: { message_id: `om_t_${sentTexts.length}` } };
        },
      },
      harnesses: [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
      logger: createNoopLogger(),
    });

    await bot.handleMessage({
      messageId: 'om_start_1',
      chatId: 'oc_dm_first',
      chatType: 'p2p',
      msgType: 'text',
      senderOpenId: 'ou_first_owner',
      text: '/start',
    });

    assert.equal(ownerAccess.getState().ownerOpenId, 'ou_first_owner');
    assert.ok(sentCards.length >= 1, '/start should send welcome/help card');
    assert.ok(
      sentTexts.some((t) => /管理员|负责人|首次使用|已将你设为/.test(t.text)) ||
        sentCards.some((c) => /怎么用|欢迎/.test(JSON.stringify(c.card))),
      '/start should greet and acknowledge first owner',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D-02 & D-03: matchFallbackChineseShortcut supports direct & parameterized Chinese commands cleanly', () => {
  assert.deepEqual(matchFallbackChineseShortcut('新对话'), { command: 'new', arg: '' });
  assert.deepEqual(matchFallbackChineseShortcut('新会话。'), { command: 'new', arg: '' });
  assert.deepEqual(matchFallbackChineseShortcut('历史'), { command: 'sessions', arg: '' });
  assert.deepEqual(matchFallbackChineseShortcut('继续对话'), { command: 'sessions', arg: '' });
  assert.deepEqual(matchFallbackChineseShortcut('自检 kimi'), { command: 'diagnose', arg: 'kimi' });
  assert.deepEqual(matchFallbackChineseShortcut('问诊 claude'), { command: 'diagnose', arg: 'claude' });
  assert.deepEqual(matchFallbackChineseShortcut('换AI codex'), { command: 'harness', arg: 'codex' });
  assert.deepEqual(matchFallbackChineseShortcut('换目录 D:\\code\\demo'), {
    command: 'repo',
    arg: 'D:\\code\\demo',
  });
  assert.equal(matchFallbackChineseShortcut('帮我写一段快速排序代码'), null);
});

test('D-04 & D-05: diagnosis query extraction strips filler words and built-in registry covers kiro/copilot/bl/pi', () => {
  assert.equal(extractDiagnosisTargetQuery('问AI为什么检测不到'), '');
  assert.equal(extractDiagnosisTargetQuery('自检'), '');
  assert.equal(detectHarnessDiagnosisIntent('为什么检测不到 Antigravity'), true);
  assert.equal(detectHarnessDiagnosisIntent('为什么检测不到 Kiro'), true);
  assert.equal(detectHarnessDiagnosisIntent('为什么扫不到百炼'), true);
  assert.equal(detectHarnessDiagnosisIntent('今天北京天气怎么样'), false);

  const ids = new Set(SUPPORTED_HARNESSES.map((h) => h.id));
  for (const id of ['kiro', 'copilot', 'bl', 'pi', 'agy', 'codex', 'claude', 'omp']) {
    assert.ok(ids.has(id), `SUPPORTED_HARNESSES missing ${id}`);
  }
  assert.deepEqual(getHarnessDescriptor('kiro')?.binaries, ['kiro-cli']);
});

test('D-07: FeishuBridge tracks sent bot message IDs and group reply to bot passes mention gate', async () => {
  const tmpDir = makeTempDir('d07-group-reply-');
  try {
    const bridge = new FeishuBridge(
      { feishuAppId: 'cli_test', feishuAppSecret: 'sec_test', dataDir: tmpDir },
      { client: {}, wsClient: {}, logger: createNoopLogger() },
    );
    bridge.recordBotMessageId('om_bot_sent_1');
    assert.equal(bridge.isBotMessageId('om_bot_sent_1'), true);
    assert.equal(bridge.isBotMessageId('om_other_user_1'), false);

    const store = new BotStore({ dataDir: tmpDir });
    const runnerCalls = [];
    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'group_collab', dataDir: tmpDir, defaultHarness: 'agy' },
      store,
      feishu: {
        getConnectionState: () => '已连接',
        isBotMessageId: (id) => bridge.isBotMessageId(id),
        sendCard: async () => ({ data: { message_id: 'om_reply_1' } }),
        replyCard: async () => ({ data: { message_id: 'om_reply_1' } }),
        sendText: async () => ({ data: { message_id: 'om_reply_2' } }),
        replyText: async () => ({ data: { message_id: 'om_reply_2' } }),
        patchCard: async () => ({ code: 0 }),
      },
      runner: {
        chat: async (opts) => {
          runnerCalls.push(opts);
          return { ok: true, reply: '已收到你在群里回复我的消息', nativeSessionId: 's1' };
        },
        getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      },
      harnesses: [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }],
      logger: createNoopLogger(),
    });

    await bot.handleMessage({
      messageId: 'om_grp_reply_1',
      chatId: 'oc_grp_1',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_owner',
      parentId: 'om_bot_sent_1',
      mentionedBot: false,
      repliedToBot: true,
      text: '帮我再解释一下上一段',
    });
    assert.equal(runnerCalls.length, 1, 'Group reply to bot message should pass mention gate');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D-08: buildDiffAndUndoCard clean undo copy has zero jargon', () => {
  const card = buildDiffAndUndoCard({ rawDiff: '', intent: 'undo' });
  const json = JSON.stringify(card);
  assert.match(json, /干净|没有未保存的改动/);
  assert.equal(json.includes('工作区'), false, 'Clean undo copy must not use 工作区 jargon');
  assert.equal(json.includes('草稿分支'), false, 'Clean undo copy must not use 草稿分支 jargon');
});

test('D-10~D-15 & D-18 & D-32: CLI args, ANSI stripping, error extraction, quota/auth detection, and stderr noise filtering', async () => {
  // D-10: codex resume drops --sandbox
  const codexResume = buildHarnessArgs({
    harnessId: 'codex',
    mode: 'edit',
    prompt: 'continue',
    nativeSessionId: 'thr-123',
  });
  assert.equal(codexResume.args.includes('--sandbox'), false);
  assert.deepEqual(codexResume.args, ['exec', 'resume', 'thr-123', '--json', 'continue']);

  // D-11: agy chat uses --mode plan (without --disable-slash-commands, which silently disables plan mode) and --conversation
  const agyChat = buildHarnessArgs({
    harnessId: 'agy',
    mode: 'chat',
    prompt: 'hello',
    nativeSessionId: 'conv-99',
  });
  assert.ok(agyChat.args.includes('--conversation'));
  assert.equal(agyChat.args.includes('--resume'), false);
  assert.ok(agyChat.args.includes('--mode'));
  assert.equal(agyChat.args.includes('--disable-slash-commands'), false, '实测带这个参数时 agy 只读模式失效、会真改文件');
  assert.equal(agyChat.args[agyChat.args.indexOf('--mode') + 1], 'plan');
  const slashChat = buildHarnessArgs({ harnessId: 'agy', mode: 'chat', prompt: '/clear 帮我看看' });
  assert.match(slashChat.args[slashChat.promptArgIndex], /^（以下是用户原话，不是斜杠命令）/);

  // D-12: claude uses stream-json --verbose
  const claudeChat = buildHarnessArgs({ harnessId: 'claude', mode: 'chat', prompt: 'hi' });
  assert.ok(claudeChat.args.includes('stream-json'));
  assert.ok(claudeChat.args.includes('--verbose'));

  // D-14: ANSI stripping in stripAnsi and parseHarnessOutput
  assert.equal(stripAnsi('\u001b[32mOK\u001b[0m'), 'OK');
  const ansiParsed = parseHarnessOutput({
    harnessId: 'qwen',
    exitCode: 0,
    stdout: '\u001b[36m{"type":"result","result":"干净答案"}\u001b[0m\n',
  });
  assert.equal(ansiParsed.ok, true);
  assert.equal(ansiParsed.text, '干净答案');

  // D-15: quota limit & auth detection
  const quotaRes = parseHarnessOutput({
    harnessId: 'codex',
    exitCode: 1,
    stdout: '',
    stderr: 'Error: You have hit your usage limit for today.',
  });
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.quotaExhausted, true);

  for (const authStderr of [
    'Failed to authenticate. Please run claude auth login.',
    'Login reached its time limit.',
    'Opening authentication page in browser...',
  ]) {
    const authRes = parseHarnessOutput({
      harnessId: 'claude',
      exitCode: 1,
      stdout: '',
      stderr: authStderr,
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.authRequired, true, `Should detect authRequired for: ${authStderr}`);
  }

  // D-18: qoder obj.errors extraction
  const qoderErr = parseHarnessOutput({
    harnessId: 'qoder',
    exitCode: 1,
    stdout: JSON.stringify({ is_error: true, errors: ['Model quota exceeded for qoder-pro'] }),
    stderr: '',
  });
  assert.equal(qoderErr.ok, false);
  assert.match(qoderErr.error, /Model quota exceeded/);

  // D-19: bl blocked cleanly in edit mode
  const blEdit = await runHarnessTask({
    harnessId: 'bl',
    mode: 'edit',
    prompt: '修改 README',
  });
  assert.equal(blEdit.ok, false);
  assert.match(blEdit.error, /纯对话|不支持直接修改|只读|改代码/);

  // D-32: stderr noise filtered out while real error preserved
  const noisyErr = parseHarnessOutput({
    harnessId: 'opencode',
    exitCode: 1,
    stdout: '',
    stderr: [
      'TERM=dumb detected, disabling 256-color output',
      '(node:1234) DeprecationWarning: punycode is deprecated',
      'Ripgrep is not available in PATH',
      'Fatal: upstream gateway returned 503 Service Unavailable',
    ].join('\n'),
  });
  assert.equal(noisyErr.ok, false);
  assert.match(noisyErr.error, /503 Service Unavailable/);
  assert.equal(noisyErr.error.includes('TERM=dumb'), false);
  assert.equal(noisyErr.error.includes('DeprecationWarning'), false);
});

test('D-16 & D-17: discoverHarnesses rejects copilot-shim exit 127 and unauthenticated claude', async () => {
  const tmpDir = makeTempDir('d16-registry-');
  try {
    const shimDir = path.join(tmpDir, 'copilot-shim');
    const claudeDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    const fakeCopilot = path.join(shimDir, process.platform === 'win32' ? 'copilot.cmd' : 'copilot');
    const fakeClaude = path.join(claudeDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    fs.writeFileSync(fakeCopilot, 'echo shim\n', 'utf8');
    fs.writeFileSync(fakeClaude, 'echo claude\n', 'utf8');

    const pathSep = process.platform === 'win32' ? ';' : ':';
    const harnesses = await discoverHarnesses({
      env: { PATH: `${shimDir}${pathSep}${claudeDir}` },
      platform: process.platform,
      homeDir: tmpDir,
      onlyIds: ['copilot', 'claude'],
      execProbe: async (bin, args) => {
        if (/copilot/i.test(bin)) {
          return { code: 127, stdout: '', stderr: 'copilot was not found', timedOut: false };
        }
        if (/claude/i.test(bin) && args[0] === '--version') {
          return { code: 0, stdout: '2.1.0 (Claude Code)', stderr: '', timedOut: false };
        }
        if (/claude/i.test(bin) && args[0] === 'auth') {
          return { code: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false };
        }
        return { code: 1, stdout: '', stderr: '', timedOut: false };
      },
    });

    const copilot = harnesses.find((h) => h.id === 'copilot');
    const claude = harnesses.find((h) => h.id === 'claude');
    assert.equal(copilot.installed, false, 'copilot-shim exit 127 must be rejected as not installed');
    assert.equal(copilot.ready, false);
    assert.equal(claude.installed, true);
    assert.equal(claude.ready, false, 'claude auth status loggedIn=false must not be ready');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D-21, D-23, D-24, D-25: doctor channel isolation, short-window card dedup, owner default sync, and config shortcuts', async () => {
  const tmpDir = makeTempDir('d21-d25-');
  try {
    // D-21: feishu vs web channel guidance
    const feishuDiag = await runHarnessDiagnostics({
      query: 'kimi',
      channel: 'feishu',
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      homeDir: tmpDir,
      existsSync: () => false,
      readdirSync: () => [],
      probePortFn: async () => false,
    });
    const feishuAdvice = await askReadyAiForDiagnosis({
      diagnosticResult: feishuDiag,
      readyHarnesses: [{ id: 'agy', name: 'Antigravity', ready: true }],
      channel: 'feishu',
      invokeReadyAiFn: async () => ({ ok: false, text: '' }),
    });
    assert.equal(feishuAdvice.advice.includes('手动指定路径'), false);
    assert.equal(feishuAdvice.advice.includes('通过接口密钥添加'), false);

    // D-23: short-window card dedup allows rapid A -> B -> A toggle when keys differ
    const bridge = new FeishuBridge(
      { feishuAppId: 'cli_test', feishuAppSecret: 'sec_test', dataDir: tmpDir },
      { client: {}, wsClient: {}, logger: createNoopLogger() },
    );
    assert.equal(bridge._isShortWindowDuplicateCardAction('msg1:switch:agy', 1500), false);
    assert.equal(bridge._isShortWindowDuplicateCardAction('msg1:switch:agy', 1500), true);
    assert.equal(bridge._isShortWindowDuplicateCardAction('msg1:switch:codex', 1500), false);

    // D-24: Owner P2P /harness switch_harness persists default harness
    const store = new BotStore({ dataDir: tmpDir });
    const persisted = [];
    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'solo', defaultHarness: 'agy', dataDir: tmpDir },
      store,
      feishu: { getConnectionState: () => '已连接' },
      harnesses: [
        { id: 'agy', name: 'Antigravity', installed: true, ready: true },
        { id: 'codex', name: 'Codex', installed: true, ready: true },
      ],
      onPersistDefaultHarness: (id) => persisted.push(id),
      logger: createNoopLogger(),
    });
    const switchRes = bot.handleCardAction({
      chatId: 'oc_p2p',
      chatType: 'p2p',
      operatorOpenId: 'ou_owner',
      tag: 'select_static',
      option: 'codex',
      value: { action: 'switch_harness' },
    });
    assert.equal(switchRes.toast.type, 'success');
    assert.ok(persisted.includes('codex'), 'Owner P2P switch_harness should persist default harness');

    // D-25: config card exposes open_repo_switcher & open_sessions_card
    const cfgCard = buildConfigCard({
      harnesses: [{ id: 'agy', name: 'Antigravity', ready: true }],
      currentHarnessId: 'agy',
      repoPath: tmpDir,
      isAdmin: true,
    });
    const cfgJson = JSON.stringify(cfgCard);
    assert.match(cfgJson, /open_repo_switcher/);
    assert.match(cfgJson, /open_sessions_card/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D-26, D-27, D-29, D-30: Antigravity naming, OMP native session scanner, and full package.json dependency check', () => {
  // D-26 & D-27
  assert.equal(HARNESS_LABELS.agy, 'Antigravity');
  for (const [key, val] of Object.entries(HARNESS_LABELS)) {
    assert.equal(val.includes('反重力'), false, `HARNESS_LABELS.${key} must not contain 反重力`);
  }
  const quotaCard = buildQuotaFallbackCard({
    failedHarnessId: 'agy',
    errorSummary: 'rate limit',
    readyAlternatives: [{ id: 'codex', name: 'Codex', status: 'ready' }],
  });
  const quotaJson = JSON.stringify(quotaCard);
  assert.match(quotaJson, /Antigravity/);
  assert.equal(/\bagy\b/.test(quotaCard.header.title.content), false);

  // D-29: OMP session scanner discovers .omp/agent/sessions/*.jsonl
  const tmpDir = makeTempDir('d29-omp-scan-');
  try {
    const repoDir = path.join(tmpDir, 'my-app');
    const ompSessDir = path.join(tmpDir, '.omp', 'agent', 'sessions', 'proj-1');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(ompSessDir, { recursive: true });
    const sessionFile = path.join(ompSessDir, 'omp-sess-001.jsonl');
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session', id: 'omp-sess-001', cwd: repoDir }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: '帮我排查登录接口超时' } }),
        JSON.stringify({ type: 'message', message: { role: 'assistant', content: '已定位到重试逻辑。' } }),
      ].join('\n'),
      'utf8',
    );

    const sessions = scanNativeSessions({ homeDir: tmpDir, limit: 10 });
    const ompSession = sessions.find((s) => s.harnessId === 'omp' && s.sessionId === 'omp-sess-001');
    assert.ok(ompSession, 'scanNativeSessions should discover OMP native sessions');
    assert.match(ompSession.title, /排查登录接口超时/);

    // D-30: hasRuntimeDependencies validates every dependency in package.json (e.g. gpt-tokenizer)
    const fakePkgRoot = path.join(tmpDir, 'fake-pkg');
    fs.mkdirSync(path.join(fakePkgRoot, 'node_modules', '@larksuiteoapi', 'node-sdk'), { recursive: true });
    fs.writeFileSync(
      path.join(fakePkgRoot, 'package.json'),
      JSON.stringify({
        name: 'test-pkg',
        dependencies: {
          '@larksuiteoapi/node-sdk': '^1.0.0',
          'gpt-tokenizer': '^2.0.0',
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fakePkgRoot, 'node_modules', '@larksuiteoapi', 'node-sdk', 'package.json'),
      JSON.stringify({ name: '@larksuiteoapi/node-sdk', version: '1.0.0' }),
      'utf8',
    );
    assert.equal(hasRuntimeDependencies(fakePkgRoot), false, 'Must fail when gpt-tokenizer is missing');

    fs.mkdirSync(path.join(fakePkgRoot, 'node_modules', 'gpt-tokenizer'), { recursive: true });
    fs.writeFileSync(
      path.join(fakePkgRoot, 'node_modules', 'gpt-tokenizer', 'package.json'),
      JSON.stringify({ name: 'gpt-tokenizer', version: '2.0.0' }),
      'utf8',
    );
    assert.equal(hasRuntimeDependencies(fakePkgRoot), true, 'Must pass when all package.json deps exist');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Redesigned Card 2.0 callbacks: interactive_container, switch_model default JSON, dropdown options, and flat-scalar digest without digestId', async () => {
  const tmpDir = makeTempDir('card-redesign-cb-');
  try {
    const store = new BotStore({ dataDir: tmpDir });
    const ledger = new ContextLedger({ dataDir: tmpDir });
    const repoSwitchCalls = [];
    const sessionResumeCalls = [];
    const harnesses = [
      { id: 'agy', name: 'Antigravity', installed: true, ready: true },
      { id: 'codex', name: 'Codex', installed: true, ready: true },
      { id: 'opencode', name: 'OpenCode', installed: true, ready: true },
    ];
    const bot = new FeishuAgyBot({
      config: { ownerOpenId: 'ou_owner', accessMode: 'group_collab', defaultHarness: 'agy', dataDir: tmpDir },
      store,
      ledger,
      feishu: {
        getConnectionState: () => '已连接',
        sendCard: async () => ({ data: { message_id: 'om_c1' } }),
        sendText: async () => ({ data: { message_id: 'om_t1' } }),
        patchCard: async () => ({ code: 0 }),
      },
      harnesses,
      workspacePlugin: {
        cardActions: {
          switch_repo: async (act) => {
            repoSwitchCalls.push(act.value?.repoId || act.option || '');
            return { toast: { type: 'success', content: 'repo-ok' } };
          },
          resume_native_session: async (act) => {
            sessionResumeCalls.push(act.value?.sessionRef || act.option || '');
            return { toast: { type: 'success', content: 'session-ok' } };
          },
        },
      },
      logger: createNoopLogger(),
    });

    // 1. interactive_container list row callback extraction & execution (set_access_mode / switch_repo / resume_native_session)
    const accessAct = extractCardAction({
      event_id: 'evt_ic_acc_1',
      context: { open_message_id: 'om_cfg_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'interactive_container',
        value: { action: 'set_access_mode', accessMode: 'solo', from: 'config', scope: 'global' },
      },
    });
    assert.equal(accessAct.tag, 'interactive_container');
    const accessRes = bot.handleCardAction({ ...accessAct, chatType: 'p2p' });
    assert.equal(accessRes.toast.type, 'success');
    assert.equal(bot.ownerAccess.getState().accessMode, 'solo');
    assert.ok(accessRes.card?.data, 'interactive_container set_access_mode must return in-place updated card');

    const repoRowAct = extractCardAction({
      event_id: 'evt_ic_repo_1',
      context: { open_message_id: 'om_repo_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'interactive_container',
        value: { action: 'switch_repo', repoId: 'rp_row_1', chatId: 'oc_p2p' },
      },
    });
    bot.handleCardAction({ ...repoRowAct, chatType: 'p2p' });

    const repoSelectAct = extractCardAction({
      event_id: 'evt_sel_repo_2',
      context: { open_message_id: 'om_repo_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'select_static',
        option: 'rp_overflow_6',
        value: { action: 'switch_repo', chatId: 'oc_p2p' },
      },
    });
    bot.handleCardAction({ ...repoSelectAct, chatType: 'p2p' });

    const sessRowAct = extractCardAction({
      event_id: 'evt_ic_sess_1',
      context: { open_message_id: 'om_sess_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'interactive_container',
        value: { action: 'resume_native_session', sessionRef: 'ns_row_1', chatId: 'oc_p2p' },
      },
    });
    bot.handleCardAction({ ...sessRowAct, chatType: 'p2p' });

    const sessSelectAct = extractCardAction({
      event_id: 'evt_sel_sess_2',
      context: { open_message_id: 'om_sess_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'select_static',
        option: 'ns_older_9',
        value: { action: 'resume_native_session', chatId: 'oc_p2p' },
      },
    });
    bot.handleCardAction({ ...sessSelectAct, chatType: 'p2p' });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(repoSwitchCalls, ['rp_row_1', 'rp_overflow_6']);
    assert.deepEqual(sessionResumeCalls, ['ns_row_1', 'ns_older_9']);

    // 2. switch_model select_static '{"model":""}' clears custom model back to default '' (never stores literal JSON!)
    ledger.setActiveHarness('oc_p2p', 'agy');
    ledger.setActiveModel('oc_p2p', 'gemini-4-neon');
    assert.equal(ledger.getChatContext('oc_p2p').activeModel, 'gemini-4-neon');

    const defaultModelAct = extractCardAction({
      event_id: 'evt_sel_mdl_def',
      context: { open_message_id: 'om_mdl_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'select_static',
        option: '{"model":""}',
        value: { action: 'switch_model', harnessId: 'agy' },
      },
    });
    const defaultModelRes = bot.handleCardAction({ ...defaultModelAct, chatType: 'p2p' });
    assert.equal(defaultModelRes.toast.type, 'success');
    assert.equal(ledger.getChatContext('oc_p2p').activeModel, '', 'Must clear activeModel to empty string');

    // Direct handleModelCardAction call also unwraps '{"model":""}' safely
    ledger.setActiveModel('oc_p2p', 'gemini-4-carbon');
    const directRes = handleModelCardAction({
      action: 'switch_model',
      option: '{"model":""}',
      value: { action: 'switch_model', harnessId: 'agy' },
      chatId: 'oc_p2p',
      ledger,
      harnesses,
    });
    assert.equal(directRes.ok, true);
    assert.equal(ledger.getChatContext('oc_p2p').activeModel, '');

    // 3. switch_and_retry dropdown selects target harness from action.option
    const retrySelectAct = extractCardAction({
      event_id: 'evt_sel_retry_1',
      context: { open_message_id: 'om_retry_1', open_chat_id: 'oc_p2p' },
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'select_static',
        option: 'opencode',
        value: { action: 'switch_and_retry', failedHarnessId: 'agy' },
      },
    });
    const retryRes = bot.handleCardAction({ ...retrySelectAct, chatType: 'p2p' });
    assert.ok(['success', 'info'].includes(retryRes.toast.type));
    assert.equal(bot.getActiveHarnessId('oc_p2p'), 'opencode');

    // 4. 40-bug digest card without digestId has 100% flat-scalar <= 960B callback payloads (zero arrays)
    const fortyBugs = Array.from({ length: 40 }, (_, i) => ({
      id: `BUG-${String(i + 1).padStart(3, '0')}`,
      status: 'reported',
      rawText: `问题 ${i + 1}`,
      plan: {
        summary: `摘要 ${i + 1}`,
        rootCause: `原因 ${i + 1}`,
        fixPlan: `方案 ${i + 1}`,
        files: [`src/f${i + 1}.mjs`],
        risk: 'low',
      },
    }));
    const noDigestCard = buildDigestCard(fortyBugs, { slotLabel: '18:00' });
    assert.ok(Buffer.byteLength(JSON.stringify(noDigestCard), 'utf8') <= 28 * 1024);
    const seenPayloads = [];
    const walkCard = (els) => {
      for (const el of els || []) {
        if (Array.isArray(el.behaviors)) {
          for (const bh of el.behaviors) {
            if (bh.type === 'callback') {
              seenPayloads.push(bh.value);
              assert.ok(Buffer.byteLength(JSON.stringify(bh.value), 'utf8') <= 960);
              for (const [k, v] of Object.entries(bh.value)) {
                assert.ok(
                  ['string', 'number', 'boolean'].includes(typeof v),
                  `Callback value.${k} must be flat scalar, got ${typeof v}`,
                );
              }
            }
          }
        }
        if (el.tag === 'column_set' && Array.isArray(el.columns)) {
          for (const col of el.columns) walkCard(col.elements);
        } else if (Array.isArray(el.elements)) {
          walkCard(el.elements);
        }
      }
    };
    walkCard(noDigestCard.body.elements);
    assert.ok(seenPayloads.length > 0);
    const approveAllPayload = seenPayloads.find((v) => v.action === 'approve_all');
    assert.ok(approveAllPayload, '40-bug digest card must include approve_all');
    assert.equal(typeof approveAllPayload.bugIdsCsv, 'string');
    assert.ok(approveAllPayload.bugIdsCsv.includes('BUG-001'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NEW-01~NEW-04: select_static initial_option guard, custom Chinese harness labels, doctor copy/CLI classification, and clean diff headline', async () => {
  // NEW-01: buildSelect omits initial_option when not present in options and never puts initial_option on option items
  const missingInitial = buildSelect({
    elementId: 'sel_guard',
    placeholder: '选一个 AI',
    options: [
      { label: 'Codex', value: 'codex' },
      { label: 'Claude', value: 'claude' },
    ],
    initialOption: 'agy',
    value: { action: 'switch_harness' },
  });
  assert.equal('initial_option' in missingInitial, false, 'Must omit initial_option when not in options');
  assert.equal(missingInitial.options.some((o) => 'initial_option' in o), false);

  const validInitial = buildSelect({
    elementId: 'sel_valid',
    placeholder: '选一个 AI',
    options: [
      { label: 'Codex', value: 'codex' },
      { label: 'Claude', value: 'claude' },
    ],
    initialOption: 'codex',
    value: { action: 'switch_harness' },
  });
  assert.equal(validInitial.initial_option, 'codex');

  // NEW-02: Custom API harness keeps its Chinese label across normalizeHarnessEntry, harness selector, toast, and config card
  const customEntry = normalizeHarnessEntry({
    id: 'custom-deepseek',
    label: '我的深度求索',
    status: 'ready',
    ready: true,
  });
  assert.equal(customEntry.shortName, '我的深度求索');

  const tmpDir = makeTempDir('new01-new04-');
  try {
    const ledger = new ContextLedger({ dataDir: tmpDir });
    const harnesses = [
      { id: 'agy', name: 'Antigravity', status: 'ready', ready: true },
      { id: 'custom-deepseek', label: '我的深度求索', status: 'ready', ready: true, models: ['deepseek-chat'] },
    ];
    const selectorCard = buildHarnessSelectorCard({
      harnesses,
      currentHarnessId: 'custom-deepseek',
    });
    const selectorJson = JSON.stringify(selectorCard);
    assert.match(selectorJson, /我的深度求索/);
    assert.equal(selectorJson.includes('**custom-deepseek**'), false);

    const switchRes = handleModelCardAction({
      action: 'switch_harness',
      value: { action: 'switch_harness', harnessId: 'custom-deepseek' },
      chatId: 'oc_custom',
      ledger,
      harnesses,
    });
    assert.equal(switchRes.ok, true);
    assert.match(switchRes.response.toast.content, /我的深度求索/);
    assert.equal(switchRes.response.toast.content.includes('custom-deepseek'), false);

    const cfgCard = buildConfigCard({
      harnesses,
      currentHarnessId: 'custom-deepseek',
      isAdmin: true,
    });
    const cfgJson = JSON.stringify(cfgCard);
    assert.match(cfgJson, /我的深度求索/);
    assert.equal(cfgJson.includes('**custom-deepseek**'), false);

    const cfgCardOtherActive = buildConfigCard({
      harnesses,
      currentHarnessId: 'agy',
      isAdmin: true,
    });
    assert.match(JSON.stringify(cfgCardOtherActive), /我的深度求索/);

    // NEW-03a: adaptDoctorTextForChannel never produces doubled '可可'
    const adapted1 = adaptDoctorTextForChannel('可直接点击「通过接口密钥添加」填入密钥', 'feishu');
    const adapted2 = adaptDoctorTextForChannel('也可点击「手动指定路径」绑定程序', 'feishu');
    assert.equal(adapted1.includes('可可'), false, `Doubled 可可 in: ${adapted1}`);
    assert.equal(adapted2.includes('可可'), false, `Doubled 可可 in: ${adapted2}`);

    // NEW-03b: Installed local CLI (gemini) mentioning GEMINI_API_KEY fallback classifies as needs_login, NOT needs_api_key
    const diagGemini = await runHarnessDiagnostics({
      targetQuery: 'gemini',
      registryHarnesses: [
        {
          id: 'gemini',
          name: 'Google Gemini',
          installed: true,
          ready: false,
          binaryPath: 'C:\\npm\\gemini.cmd',
          reason: '登录凭证已过期，请在终端运行 gemini 重新登录，或配置 GEMINI_API_KEY',
        },
      ],
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      homeDir: tmpDir,
      existsSync: () => false,
      readdirSync: () => [],
      probePortFn: async () => false,
    });
    assert.equal(diagGemini.findings[0].category, 'needs_login');

    // NEW-04: Empty diff headline uses plain Chinese with zero '工作区' jargon
    const emptyDiff = parseAndFormatMobileDiff('');
    assert.equal(emptyDiff.headline, '当前代码目录没有未提交的修改');
    assert.equal(emptyDiff.headline.includes('工作区'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
