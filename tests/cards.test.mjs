import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBugDecisionCard,
  buildBugListCard,
  buildCancelledCard,
  buildChatReplyCard,
  buildDigestCard,
  buildFixResultCard,
  buildHelpCard,
  buildStatusCard,
  buildWorkingProgressCard,
  formatDisplayRepoPath,
  resolveAiName,
} from '../src/cards.mjs';
import { FORBIDDEN_DASH_RE, findJargon } from '../src/harnesses/labels.mjs';
import {
  validateCardCallbackResponse,
  validateSummaryCardPayload,
} from './contract-schema.test.mjs';

const DIGEST_ACTIONS = ['approve_bug', 'reject_bug', 'reopen_bug', 'approve_all'];

function collectCallbacks(card) {
  const out = [];
  const walk = (elements) => {
    for (const el of elements || []) {
      if (el.tag === 'button') {
        out.push({ tag: 'button', label: el.text.content, type: el.type, value: el.behaviors[0].value });
      } else if (el.tag === 'select_static' && Array.isArray(el.behaviors) && el.behaviors[0]) {
        out.push({ tag: 'select_static', label: el.placeholder?.content || '', options: el.options, value: el.behaviors[0].value });
      } else if (el.tag === 'interactive_container' && Array.isArray(el.behaviors) && el.behaviors[0]) {
        out.push({ tag: 'interactive_container', backgroundStyle: el.background_style || '', value: el.behaviors[0].value });
      }
      if (el.tag === 'column_set') el.columns.forEach((col) => walk(col.elements));
      else if (Array.isArray(el.elements)) walk(el.elements);
    }
  };
  walk(card.body.elements);
  return out;
}

function visibleText(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => visibleText(n, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'behaviors' || k === 'element_id' || k === 'token') continue;
      if (k === 'content' && typeof v === 'string') out.push(v);
      else visibleText(v, out);
    }
  }
  return out.join('\n');
}

function assertCleanCopy(card, name) {
  // 代码块与行内代码里是真实路径、分支名等数据，不算文案。
  const text = visibleText(card)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '');
  assert.deepEqual(findJargon(text), [], `${name} 不应出现工程黑话`);
  assert.equal(FORBIDDEN_DASH_RE.test(JSON.stringify(card)), false, `${name} 不应出现长短破折号`);
}

function makeBug(id, status, extra = {}) {
  return {
    id,
    status,
    rawText: `${id} 原始描述`,
    plan: {
      summary: `${id} 摘要`,
      rootCause: `${id} 原因`,
      fixPlan: `${id} 方案`,
      files: ['src/a.js'],
      risk: 'low',
    },
    ...extra,
  };
}

test('buildDigestCard renders Card JSON 2.0 with valid callback behaviors and passes contract validator', () => {
  const bugs = [
    {
      id: 'BUG-001',
      status: 'reported',
      rawText: '登录按钮点击无反应',
      repoPath: 'D:\\repo\\web',
      reportCount: 2,
      plan: {
        summary: '登录表单提交事件未绑定',
        rootCause: 'src/login.js 中 onClick 拼写错误',
        fixPlan: '修正事件绑定名并补充回归测试',
        files: ['src/login.js'],
        risk: 'low',
      },
    },
    {
      id: 'BUG-002',
      status: 'approved',
      rawText: '导出超时',
      repoPath: 'D:\\repo\\web',
      plan: {
        summary: '大列表导出未分批查询',
        rootCause: '一次性拉取全部数据导致超时',
        fixPlan: '改为分页流式查询',
        files: ['src/export.js'],
        risk: 'medium',
      },
    },
  ];

  const card = buildDigestCard(bugs, { slotLabel: '18:00', digestId: 'dg_test_001' });
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.header.template, 'orange');
  assert.equal(card.header.title.content, '1 个修改方案等你确认');
  assertCleanCopy(card, '汇总卡');

  const validation = validateSummaryCardPayload(card, { allowedActions: DIGEST_ACTIONS });
  assert.equal(validation.ok, true, validation.errors.join('; '));
  // 只有 1 条待批：只给单条按钮，不出现「全部批准」
  assert.equal(validation.stats.callbackButtonCount, 2);
  assert.deepEqual(
    validation.stats.callbackActions.map((a) => `${a.action}:${a.bugId}`),
    ['approve_bug:BUG-001', 'reject_bug:BUG-001'],
  );

  // Verify flat scalar callback payload when digestId is supplied
  const firstBtnVal = collectCallbacks(card).find((c) => c.value.action === 'approve_bug').value;
  assert.deepEqual(firstBtnVal, { action: 'approve_bug', bugId: 'BUG-001', digestId: 'dg_test_001' });

  // Verify callback response wrapper passes Card 2.0 callback validator
  const respCheck = validateCardCallbackResponse({
    toast: { type: 'success', content: '已同意修改 BUG-001' },
    card: { type: 'raw', data: card },
  });
  assert.equal(respCheck.ok, true, respCheck.errors.join('; '));
});

test('buildDigestCard demotes approve_all to a bottom outline button and keeps an undo after 先不改', () => {
  const card = buildDigestCard(
    [makeBug('BUG-011', 'reported'), makeBug('BUG-012', 'planned'), makeBug('BUG-013', 'rejected')],
    { digestId: 'dg_mix', activeHarnessId: 'ark-coding-plan' },
  );
  const validation = validateSummaryCardPayload(card, { allowedActions: DIGEST_ACTIONS });
  assert.equal(validation.ok, true, validation.errors.join('; '));
  assert.equal(card.header.title.content, '2 个修改方案等你确认');
  assert.match(visibleText(card), /豆包编程版会在一份独立副本里改好/);
  assertCleanCopy(card, '汇总卡');

  const callbacks = collectCallbacks(card);
  const reopen = callbacks.find((c) => c.value.action === 'reopen_bug');
  assert.ok(reopen, '已搁置的问题要保留「撤回」按钮');
  assert.equal(reopen.value.bugId, 'BUG-013');
  assert.equal(reopen.label, '撤回');
  assert.equal(reopen.type, 'default');

  const last = callbacks[callbacks.length - 1];
  assert.equal(last.value.action, 'approve_all', '「全部批准」必须在最底部');
  assert.equal(last.type, 'default', '「全部批准」降为次级描边按钮');
  assert.match(last.label, /全部批准（2 条）/);
  assert.equal(
    callbacks.filter((c) => c.type === 'primary_filled').every((c) => c.value.action === 'approve_bug'),
    true,
  );

  // 单条「先不改」之后，同一张卡重新渲染时只剩撤回，不再有批准按钮
  const afterReject = buildDigestCard([makeBug('BUG-013', 'rejected')], { digestId: 'dg_one' });
  const actions = collectCallbacks(afterReject).map((c) => c.value.action);
  assert.deepEqual(actions, ['reopen_bug']);
  assert.equal(afterReject.header.template, 'green');
});

test('buildDigestCard stays under 28KB with worst-case volume', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    ...makeBug(`BUG-${100 + i}`, 'reported'),
    plan: {
      summary: '超长摘要'.repeat(80),
      rootCause: '原因'.repeat(200),
      fixPlan: '方案'.repeat(200),
      files: Array.from({ length: 30 }, (_, j) => `src/very/long/path/file_${j}.mjs`),
      risk: 'medium',
    },
  }));
  const card = buildDigestCard(many, { digestId: 'dg_big' });
  assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') <= 28 * 1024);
  assert.equal(validateSummaryCardPayload(card, { allowedActions: DIGEST_ACTIONS }).ok, true);
  assert.match(visibleText(card), /还有 \d+ 条没放下/);
});

test('buildFixResultCard and buildBugDecisionCard produce valid Card JSON 2.0', () => {
  const okCard = buildFixResultCard({
    id: 'BUG-001',
    status: 'fixed',
    rawText: '测试',
    plan: { summary: '修复空指针' },
    fixResult: {
      branch: 'fix/bug-001-20261125-180000',
      worktreePath: 'data/worktrees/fix-bug-001',
      changedFiles: ['M src/a.js'],
      diffStat: ' src/a.js | 4 ++--',
      responseSummary: '已修复并通过检查',
    },
  });
  assert.equal(okCard.schema, '2.0');
  assert.equal(okCard.header.template, 'green');
  assert.equal(okCard.header.title.content, '改好了，等你验收');
  assert.equal(okCard.header.subtitle.content, 'BUG-001');
  assert.match(visibleText(okCard), /fix\/bug-001-20261125-180000/);
  assert.doesNotMatch(okCard.body.elements[0].content, /data\/worktrees/, '副本位置收进折叠栏');
  const panel = okCard.body.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(panel, '改动统计与副本位置应收进折叠栏');
  assert.equal(panel.expanded, false);
  assert.match(panel.elements[0].content, /src\/a\.js \| 4/);
  assertCleanCopy(okCard, '修改结果卡');
  assert.equal(validateSummaryCardPayload(okCard, { allowReadOnlyCard: true }).ok, true);

  const failCard = buildFixResultCard({
    id: 'BUG-002',
    status: 'failed',
    rawText: '测试失败',
    fixResult: { error: '目标目录不是 Git 仓库' },
  });
  assert.equal(failCard.header.template, 'red');
  assert.match(visibleText(failCard), /目标目录不是 Git 仓库/);
  assert.equal(validateSummaryCardPayload(failCard, { allowReadOnlyCard: true }).ok, true);

  const decisionCard = buildBugDecisionCard(
    { id: 'BUG-003', status: 'rejected', rawText: '暂不修改测试' },
    '已标记为暂不修改',
  );
  assert.equal(decisionCard.schema, '2.0');
  assert.equal(decisionCard.header.title.content, '已搁置');
  assert.equal(decisionCard.header.subtitle.content, 'BUG-003');
  assert.deepEqual(
    collectCallbacks(decisionCard).map((c) => `${c.value.action}:${c.value.bugId}`),
    ['reopen_bug:BUG-003'],
  );
  assert.equal(
    validateSummaryCardPayload(decisionCard, { allowReadOnlyCard: true, allowedActions: DIGEST_ACTIONS }).ok,
    true,
  );
});

test('buildHelpCard, buildStatusCard, and buildBugListCard pass Card JSON 2.0 validation', () => {
  const help = buildHelpCard({ defaultDmMode: 'bug', reportTimes: '10:00,18:00' });
  const helpText = visibleText(help);
  assert.equal(help.header.title.content, '飞书 AI 助手怎么用');
  assert.match(helpText, /设置/);
  assert.match(helpText, /换AI/);
  assert.match(helpText, /新对话/);
  assert.match(helpText, /状态/);
  assert.match(helpText, /\/bug/);
  assert.match(helpText, /\/bind/);
  assert.match(helpText, /工作日 10:00、18:00/);
  const helpPanel = help.body.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(helpPanel && helpPanel.expanded === false, '进阶口令默认收起');
  assert.doesNotMatch(help.body.elements[0].content, /\/bind/, '首屏只放常用口令');
  assertCleanCopy(help, '帮助卡');
  assert.equal(validateSummaryCardPayload(help, { allowReadOnlyCard: true }).ok, true);

  const status = buildStatusCard({
    connectionState: '已连接',
    activeHarness: 'Antigravity CLI (`agy`)',
    readyHarnesses: '`agy`、`qwen`',
    repoPath: 'D:\\repo',
    reportChatId: 'oc_bound_chat',
    activeTask: '空闲',
    queueLength: 0,
    nextReportTime: '2026-11-26 10:00',
    bitableEnabled: true,
    dailyUsage: { runs: 3, totalTokens: 1200 },
    maxDailyRuns: 50,
    counts: { planned: 2, fixed: 1 },
  });
  const statusText = visibleText(status);
  assert.equal(status.header.title.content, '助手状态');
  assert.match(statusText, /等你确认 2 条/);
  assert.match(statusText, /已改好 1 条/);
  assert.match(statusText, /同步已启用/);
  assert.match(statusText, /正在用[\s\S]*Antigravity/);
  assert.match(statusText, /Antigravity、通义千问/);
  assert.match(statusText, /今日对话[\s\S]*3 \/ 50 次/);
  assert.doesNotMatch(statusText, /oc_bound_chat|agy|Antigravity CLI|反重力/, '不暴露内部 id、CLI 后缀与旧译名');
  assert.match(statusText, /设置.*换AI.*帮助/, '状态卡底部引导中文口令');
  assertCleanCopy(status, '状态卡');
  assert.equal(validateSummaryCardPayload(status, { allowReadOnlyCard: true }).ok, true);

  // 0 Bug 且未启用多维表格：冗余统计行整段隐藏
  const quiet = buildStatusCard({
    connectionState: '已连接',
    activeTask: '空闲',
    queueLength: 0,
    nextReportTime: '未配置',
    counts: {},
    bitableEnabled: false,
  });
  const quietText = visibleText(quiet);
  assert.doesNotMatch(quietText, /代码问题|多维表格|手上的活|定时汇总/);
  assert.match(quietText, /未指定（纯聊天不需要）/);
  assert.match(quietText, /日常聊天 · 只读保护（不改原文件）/);

  const helpDefault = buildHelpCard({ reportTimes: '10:00,18:00' });
  assert.match(visibleText(helpDefault), /日常聊天/);
  assert.match(visibleText(helpDefault), /\/mode/);
  assert.equal(validateSummaryCardPayload(helpDefault, { allowReadOnlyCard: true }).ok, true);

  const chatCard = buildChatReplyCard('这是一段较长的 Antigravity 回复内容。');
  assert.equal(chatCard.schema, '2.0');
  assert.equal(chatCard.header.title.content, '回复');
  assert.equal(validateSummaryCardPayload(chatCard, { allowReadOnlyCard: true }).ok, true);

  const list = buildBugListCard([]);
  assert.match(visibleText(list), /还没有登记过代码问题/);
  assert.equal(validateSummaryCardPayload(list, { allowReadOnlyCard: true }).ok, true);
});

test('progress and cancelled cards use dictionary AI names and a calm stop button', () => {
  const progress = buildWorkingProgressCard({
    runId: 'run_1',
    chatId: 'oc_1',
    harnessLabel: 'Antigravity CLI',
    activeModel: 'gemini-4-neon',
    activeEffort: 'high',
  });
  assert.equal(progress.header.title.content, 'Antigravity 正在想…');
  const stop = collectCallbacks(progress)[0];
  assert.equal(stop.value.action, 'cancel_active_run');
  assert.equal(stop.label, '停止本次任务');
  assert.equal(buildCancelledCard().header.title.content, '已停止本次任务');
  assertCleanCopy(progress, '处理中卡');

  const cancelled = buildCancelledCard({ harnessLabel: 'OpenAI Codex CLI' });
  assert.match(cancelled.body.elements[0].content, /已让 Codex 停下/);

  assert.equal(resolveAiName('豆包 · 火山方舟 Coding Plan'), '豆包编程版');
  assert.equal(resolveAiName('Qwen Code (千问)'), '通义千问');
  assert.equal(resolveAiName('My Local Tool'), 'My Local Tool');
});

test('group card path masking (P1-8) and accurate rate-limit status copy (P1-10)', () => {
  const winHome = 'C:\\Users\\BossRealName';
  const winRepo = 'C:\\Users\\BossRealName\\work\\secret-repo';
  assert.equal(formatDisplayRepoPath(winRepo, { isGroup: true, homeDir: winHome }), 'secret-repo');
  assert.equal(formatDisplayRepoPath(winRepo, { isGroup: false, homeDir: winHome }), '~\\work\\secret-repo');

  const posixHome = '/Users/bossrealname';
  const posixRepo = '/Users/bossrealname/code/app-core';
  assert.equal(formatDisplayRepoPath(posixRepo, { isGroup: true, homeDir: posixHome }), 'app-core');
  assert.equal(formatDisplayRepoPath(posixRepo, { isGroup: false, homeDir: posixHome }), '~/code/app-core');

  const groupStatus = buildStatusCard({
    connectionState: '已连接',
    repoPath: '/Users/bossrealname/code/app-core',
    isGroup: true,
    quotaPaused: true,
    quotaPauseReason: '上游返回 429 请求过于频繁',
  });
  const groupStatusText = visibleText(groupStatus);
  assert.doesNotMatch(groupStatusText, /bossrealname/);
  assert.doesNotMatch(groupStatusText, /今日次数已满/);
  assert.doesNotMatch(groupStatusText, /app-core/, '群里连代码文件夹名也不显示');
  assert.match(groupStatusText, /代码目录[\s\S]*已指定/);
  assert.match(groupStatusText, /429 请求过于频繁/);

  const dailyLimitStatus = buildStatusCard({
    connectionState: '已连接',
    quotaPaused: true,
    quotaPauseReason: '今日次数已达上限（5/5）',
  });
  assert.match(visibleText(dailyLimitStatus), /今日次数已满/);

  const groupDigest = buildDigestCard(
    [
      {
        id: 'BUG-901',
        status: 'reported',
        rawText: '登录异常',
        repoPath: 'C:\\Users\\BossRealName\\work\\secret-repo',
        plan: { summary: '空指针', rootCause: '未判空', fixPlan: '加判空', risk: 'low', files: ['src/internal/secret-handler.mjs'] },
      },
    ],
    { isGroup: true },
  );
  const digestText = visibleText(groupDigest);
  assert.doesNotMatch(digestText, /BossRealName/);
  // 需求变更：群里的审批卡不再出现代码目录、涉及文件这类内部信息（方案只私发负责人）。
  assert.doesNotMatch(digestText, /secret-repo/);
  assert.doesNotMatch(digestText, /secret-handler/);
  assert.doesNotMatch(digestText, /涉及文件/);
  // 复核回归：AI 写的「原因 / 怎么改」正文里的路径在群版里也遮掉
  const freeTextDigest = buildDigestCard(
    [{ id: 'BUG-902', status: 'reported', rawText: 'x', plan: { summary: 's', rootCause: '在 src/billing/secret-module.mjs 未判空', fixPlan: '改 util.js，2026/11/27 前上线' } }],
    { isGroup: true },
  );
  const freeText = JSON.stringify(freeTextDigest);
  assert.doesNotMatch(freeText, /secret-module|util\.js/);
  assert.match(freeText, /2026\/11\/27/);

  const groupFix = buildFixResultCard(
    {
      id: 'BUG-901',
      status: 'fixed',
      rawText: '登录异常',
      plan: { summary: '空指针' },
      fixResult: {
        branch: 'fix/bug-901',
        worktreePath: 'C:\\Users\\BossRealName\\work\\secret-repo\\data\\worktrees\\fix-bug-901',
        changedFiles: ['M src/a.mjs'],
      },
    },
    { isGroup: true },
  );
  const fixText = JSON.stringify(groupFix);
  assert.doesNotMatch(fixText, /BossRealName/);
  assert.doesNotMatch(fixText, /fix-bug-901|secret-repo|worktrees/, '群版连副本文件夹名也不显示');
});
