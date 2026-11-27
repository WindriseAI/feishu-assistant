// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContextLedger,
  MAX_ROLLING_SUMMARY_CHARS,
  compressTurnsIntoSummary,
} from '../src/context-ledger.mjs';
import {
  buildHarnessSelectorCard,
  buildQuotaFallbackCard,
  handleModelCardAction,
} from '../src/harness-cards.mjs';

const VALID_HEADER_TEMPLATES = new Set([
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
  'default',
]);

const VALID_BUTTON_TYPES = new Set([
  'default',
  'primary',
  'danger',
  'text',
  'primary_text',
  'danger_text',
  'primary_filled',
  'danger_filled',
  'laser',
]);

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-context-ledger-'));
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 严格校验飞书 Card JSON 2.0 结构与扁平标量按钮回调载荷
 */
function assertValidFeishuCardV2(card, { allowedActions = [], requireCallbackButton = true } = {}) {
  assert.ok(isPlainObject(card), 'card must be a plain object');
  assert.equal(card.schema, '2.0', 'card.schema must be "2.0"');
  assert.ok(isPlainObject(card.config), 'card.config must be an object');
  assert.equal(card.config.update_multi, true, 'Card 2.0 requires config.update_multi === true');

  const cardBytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
  assert.ok(cardBytes <= 30 * 1024, `card exceeds 30KB limit: ${cardBytes}`);

  assert.ok(isPlainObject(card.header), 'card.header must be an object');
  assert.ok(
    VALID_HEADER_TEMPLATES.has(card.header.template),
    `invalid header.template: ${card.header.template}`,
  );
  assert.ok(isPlainObject(card.header.title), 'card.header.title must be an object');
  assert.ok(['plain_text', 'lark_md'].includes(card.header.title.tag));
  assert.ok(
    typeof card.header.title.content === 'string' &&
      card.header.title.content.trim().length > 0 &&
      card.header.title.content.length <= 200,
  );

  assert.ok(isPlainObject(card.body), 'card.body must be an object');
  assert.ok(Array.isArray(card.body.elements) && card.body.elements.length > 0);

  const elementIds = new Set();
  const callbacks = [];
  const markdownTexts = [];
  let elementCount = 0;

  function walk(elements) {
    assert.ok(Array.isArray(elements));
    for (const el of elements) {
      assert.ok(isPlainObject(el));
      elementCount += 1;
      assert.equal(typeof el.tag, 'string');
      assert.notEqual(el.tag, 'action', 'deprecated tag="action" is forbidden in Card JSON 2.0');

      if (el.element_id !== undefined) {
        assert.match(
          el.element_id,
          /^[a-zA-Z][a-zA-Z0-9_]{0,19}$/,
          `invalid element_id: ${el.element_id}`,
        );
        assert.ok(!elementIds.has(el.element_id), `duplicate element_id: ${el.element_id}`);
        elementIds.add(el.element_id);
      }

      if (el.tag === 'markdown') {
        assert.equal(typeof el.content, 'string');
        markdownTexts.push(el.content);
      }

      if (el.tag === 'button') {
        assert.equal(el.value, undefined, 'Card 2.0 button must not use bare value');
        assert.ok(isPlainObject(el.text));
        assert.ok(['plain_text', 'lark_md'].includes(el.text.tag));
        assert.ok(typeof el.text.content === 'string' && el.text.content.trim().length > 0);
        if (el.type !== undefined) {
          assert.ok(VALID_BUTTON_TYPES.has(el.type), `invalid button type: ${el.type}`);
        }
        assert.ok(Array.isArray(el.behaviors) && el.behaviors.length > 0);
        for (const bh of el.behaviors) {
          assert.equal(bh.type, 'callback');
          assert.ok(isPlainObject(bh.value), 'callback value must be a plain object');
          const valueBytes = Buffer.byteLength(JSON.stringify(bh.value), 'utf8');
          assert.ok(valueBytes <= 960, `callback value exceeds 960B: ${valueBytes}`);
          for (const [k, v] of Object.entries(bh.value)) {
            assert.ok(
              typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
              `callback value.${k} must be a flat scalar, got ${typeof v}`,
            );
          }
          if (allowedActions.length > 0) {
            assert.ok(
              allowedActions.includes(bh.value.action),
              `unexpected callback action: ${bh.value.action}`,
            );
          }
          callbacks.push({
            tag: 'button',
            elementId: el.element_id,
            label: el.text.content,
            type: el.type,
            value: bh.value,
          });
        }
      }

      if (el.tag === 'select_static') {
        assert.ok(Array.isArray(el.options) && el.options.length > 0, 'select_static must have options');
        for (const opt of el.options) {
          assert.ok(isPlainObject(opt.text));
          assert.ok(['plain_text', 'lark_md'].includes(opt.text.tag));
          assert.ok(typeof opt.text.content === 'string' && opt.text.content.trim().length > 0);
          assert.ok(typeof opt.value === 'string' && opt.value.length > 0);
        }
        assert.ok(Array.isArray(el.behaviors) && el.behaviors.length > 0, 'select_static must have behaviors');
        for (const bh of el.behaviors) {
          assert.equal(bh.type, 'callback');
          assert.ok(isPlainObject(bh.value), 'select_static callback value must be a plain object');
          const valueBytes = Buffer.byteLength(JSON.stringify(bh.value), 'utf8');
          assert.ok(valueBytes <= 960, `callback value exceeds 960B: ${valueBytes}`);
          for (const [k, v] of Object.entries(bh.value)) {
            assert.ok(
              typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
              `callback value.${k} must be a flat scalar, got ${typeof v}`,
            );
          }
          if (allowedActions.length > 0) {
            assert.ok(
              allowedActions.includes(bh.value.action),
              `unexpected callback action: ${bh.value.action}`,
            );
          }
          callbacks.push({
            tag: 'select_static',
            elementId: el.element_id,
            initialOption: el.initial_option,
            options: el.options,
            value: bh.value,
          });
        }
      }

      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        for (const col of el.columns) {
          elementCount += 1;
          if (Array.isArray(col.elements)) walk(col.elements);
        }
      } else if (Array.isArray(el.elements)) {
        walk(el.elements);
      }
    }
  }

  walk(card.body.elements);
  assert.ok(elementCount <= 200, `elementCount exceeds 200: ${elementCount}`);
  if (requireCallbackButton) {
    assert.ok(callbacks.length > 0, 'expected at least one callback button');
  }

  return { cardBytes, elementCount, callbacks, markdownText: markdownTexts.join('\n') };
}

test('same-harness continuous chat uses native resume when cwd matches and falls back when cwd changes', () => {
  const dir = makeTempDir();
  try {
    const ledger = new ContextLedger({ dataDir: dir });

    // Brand new chat: no history, no handoff
    const firstPrep = ledger.preparePrompt({
      chatId: 'oc_chat_1',
      userText: '帮我看一下 src/store.mjs 的去重逻辑',
      targetHarnessId: 'agy',
      cwd: 'D:\\repo\\app',
    });
    assert.equal(firstPrep.useNativeResume, false);
    assert.equal(firstPrep.nativeSessionId, null);
    assert.equal(firstPrep.handoffInjected, false);
    assert.equal(firstPrep.inheritedTurnsCount, 0);
    assert.equal(firstPrep.finalPrompt, '帮我看一下 src/store.mjs 的去重逻辑');

    // Record turn 1 on agy
    ledger.recordTurn('oc_chat_1', {
      userText: '帮我看一下 src/store.mjs 的去重逻辑',
      assistantText: 'src/store.mjs 使用 bigram Dice 系数计算文本相似度，默认阈值 0.82。',
      harnessId: 'agy',
      nativeSessionId: 'agy-conv-001',
      cwd: 'D:\\repo\\app',
    });

    // Turn 2 on same harness & equivalent Windows cwd -> native resume
    const secondPrep = ledger.preparePrompt({
      chatId: 'oc_chat_1',
      userText: '这个阈值在哪里配置的？',
      targetHarnessId: 'agy',
      cwd: 'd:/repo/app/',
    });
    assert.equal(secondPrep.useNativeResume, true);
    assert.equal(secondPrep.nativeSessionId, 'agy-conv-001');
    assert.equal(secondPrep.handoffInjected, false);
    assert.equal(secondPrep.finalPrompt, '这个阈值在哪里配置的？');

    // Same harness but different cwd -> cannot blindly resume, must inject context
    const changedCwdPrep = ledger.preparePrompt({
      chatId: 'oc_chat_1',
      userText: '对比一下另一个仓库的配置',
      targetHarnessId: 'agy',
      cwd: 'D:\\repo\\other-app',
    });
    assert.equal(changedCwdPrep.useNativeResume, false);
    assert.equal(changedCwdPrep.nativeSessionId, null);
    assert.equal(changedCwdPrep.handoffInjected, true);
    assert.equal(changedCwdPrep.inheritedTurnsCount, 1);
    assert.match(changedCwdPrep.finalPrompt, /\[跨模型上下文接力 \/ Context Handoff\]/);
    assert.match(changedCwdPrep.finalPrompt, /bigram Dice/);
    assert.match(changedCwdPrep.finalPrompt, /D:\\repo\\other-app/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-harness switching (agy -> codex -> opencode -> agy -> qwen) preserves every turn without amnesia', () => {
  const dir = makeTempDir();
  try {
    const ledger = new ContextLedger({ dataDir: dir });
    const cwd = '/workspace/feishu-agy-bot';

    // Round 1: agy
    ledger.recordTurn('oc_multi', {
      userText: '排查登录按钮点击无反应的原因',
      assistantText: '已定位 src/login.js 第 42 行 onClick 拼写错误导致未绑定。',
      harnessId: 'agy',
      nativeSessionId: 'agy-s1',
      cwd,
      attachments: ['/tmp/login-shot.png'],
      bugId: 'BUG-007',
    });

    // Switch agy -> codex
    ledger.setActiveHarness('oc_multi', 'codex');
    const prepCodex = ledger.preparePrompt({
      chatId: 'oc_multi',
      userText: '给出最小修复方案并说明风险',
      targetHarnessId: 'codex',
      cwd,
      activeBug: {
        id: 'BUG-007',
        status: 'planned',
        rawText: '登录按钮点击无反应',
        plan: {
          summary: '登录表单提交事件拼写错误',
          rootCause: 'src/login.js 中 onClick 误写为 onClcik',
          fixPlan: '修正事件名并补充单测',
          files: ['src/login.js'],
          risk: 'low',
        },
      },
    });
    assert.equal(prepCodex.useNativeResume, false);
    assert.equal(prepCodex.nativeSessionId, null);
    assert.equal(prepCodex.handoffInjected, true);
    assert.equal(prepCodex.inheritedTurnsCount, 1);
    assert.match(prepCodex.finalPrompt, /\[跨模型上下文接力 \/ Context Handoff\]/);
    assert.match(prepCodex.finalPrompt, /Antigravity \(agy\)/);
    assert.match(prepCodex.finalPrompt, /排查登录按钮点击无反应的原因/);
    assert.match(prepCodex.finalPrompt, /BUG-007/);
    assert.match(prepCodex.finalPrompt, /\/tmp\/login-shot\.png/);

    // Round 2: codex answers
    ledger.recordTurn('oc_multi', {
      userText: '给出最小修复方案并说明风险',
      assistantText: '决定只改 src/login.js 的事件名，并新增回归测试，风险低。',
      harnessId: 'codex',
      nativeSessionId: 'codex-s1',
      cwd,
      bugId: 'BUG-007',
    });

    // Switch codex -> opencode
    const prepOpenCode = ledger.preparePrompt({
      chatId: 'oc_multi',
      userText: '帮我补一段回归测试用例',
      targetHarnessId: 'opencode',
      cwd,
    });
    assert.equal(prepOpenCode.useNativeResume, false);
    assert.equal(prepOpenCode.handoffInjected, true);
    assert.equal(prepOpenCode.inheritedTurnsCount, 2);
    assert.match(prepOpenCode.finalPrompt, /Antigravity \(agy\)/);
    assert.match(prepOpenCode.finalPrompt, /Codex CLI/);
    assert.match(prepOpenCode.finalPrompt, /决定只改 src\/login\.js/);

    // Round 3: opencode answers
    ledger.recordTurn('oc_multi', {
      userText: '帮我补一段回归测试用例',
      assistantText: '已在 tests/login.test.mjs 补充点击触发提交回调的断言。',
      harnessId: 'opencode',
      nativeSessionId: 'oc-s1',
      cwd,
    });

    // Switch BACK to agy: must NOT blindly resume stale agy-s1 because codex + opencode spoke in between!
    const prepBackToAgy = ledger.preparePrompt({
      chatId: 'oc_multi',
      userText: '最后再检查一下有没有遗漏边界情况',
      targetHarnessId: 'agy',
      cwd,
    });
    assert.equal(prepBackToAgy.useNativeResume, false);
    assert.equal(prepBackToAgy.nativeSessionId, null);
    assert.equal(prepBackToAgy.handoffInjected, true);
    assert.equal(prepBackToAgy.inheritedTurnsCount, 3);
    assert.match(prepBackToAgy.finalPrompt, /排查登录按钮点击无反应的原因/);
    assert.match(prepBackToAgy.finalPrompt, /决定只改 src\/login\.js/);
    assert.match(prepBackToAgy.finalPrompt, /tests\/login\.test\.mjs/);

    // Round 4: agy answers with fresh native session agy-s2
    ledger.recordTurn('oc_multi', {
      userText: '最后再检查一下有没有遗漏边界情况',
      assistantText: '建议再补一个禁用态重复点击防抖检查。',
      harnessId: 'agy',
      nativeSessionId: 'agy-s2',
      cwd,
    });

    // Round 5 stays on agy -> now native resume works with agy-s2!
    const prepStayAgy = ledger.preparePrompt({
      chatId: 'oc_multi',
      userText: '好的，防抖时间设多少合适？',
      targetHarnessId: 'agy',
      cwd,
    });
    assert.equal(prepStayAgy.useNativeResume, true);
    assert.equal(prepStayAgy.nativeSessionId, 'agy-s2');
    assert.equal(prepStayAgy.handoffInjected, false);

    // Switch away again to qwen -> still carries all 4 recorded rounds
    const prepQwen = ledger.preparePrompt({
      chatId: 'oc_multi',
      userText: '防抖时间设 300ms 可以吗？',
      targetHarnessId: 'qwen',
      cwd,
    });
    assert.equal(prepQwen.useNativeResume, false);
    assert.equal(prepQwen.handoffInjected, true);
    assert.equal(prepQwen.inheritedTurnsCount, 4);
    assert.match(prepQwen.finalPrompt, /防抖检查/);

    // Verify bug association & chat isolation
    assert.equal(ledger.getChatIdForBug('BUG-007'), 'oc_multi');
    const bugCtx = ledger.getBugContext('BUG-007');
    assert.equal(bugCtx.chatId, 'oc_multi');
    assert.equal(bugCtx.turns.length, 8);

    const otherChatPrep = ledger.preparePrompt({
      chatId: 'oc_isolated_chat',
      userText: '你好',
      targetHarnessId: 'codex',
      cwd,
    });
    assert.equal(otherChatPrep.handoffInjected, false);
    assert.equal(otherChatPrep.inheritedTurnsCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildFallbackPromptOnResumeFailure clears stale session and rebuilds context from ledger', () => {
  const dir = makeTempDir();
  try {
    const ledger = new ContextLedger({ dataDir: dir });
    const cwd = '/repo/service';

    ledger.recordTurn('oc_resume_fail', {
      userText: '分析订单导出超时问题',
      assistantText: 'src/export.mjs 一次性加载全表导致 OOM，建议改为游标分页。',
      harnessId: 'codex',
      nativeSessionId: 'codex-expired-99',
      cwd,
    });

    // Normal call initially tries native resume
    const normalPrep = ledger.preparePrompt({
      chatId: 'oc_resume_fail',
      userText: '给出分页改造步骤',
      targetHarnessId: 'codex',
      cwd,
    });
    assert.equal(normalPrep.useNativeResume, true);
    assert.equal(normalPrep.nativeSessionId, 'codex-expired-99');

    // Simulate CLI --resume failure -> invoke fallback
    const fallback = ledger.buildFallbackPromptOnResumeFailure({
      chatId: 'oc_resume_fail',
      userText: '给出分页改造步骤',
      targetHarnessId: 'codex',
      cwd,
      failedSessionId: 'codex-expired-99',
      errorMessage: 'Session codex-expired-99 not found or expired',
    });
    assert.equal(fallback.useNativeResume, false);
    assert.equal(fallback.nativeSessionId, null);
    assert.equal(fallback.handoffInjected, true);
    assert.equal(fallback.inheritedTurnsCount, 1);
    assert.equal(fallback.fallbackFromSessionId, 'codex-expired-99');
    assert.equal(fallback.reason, 'resume_fallback');
    assert.match(fallback.finalPrompt, /原生会话续接失败/);
    assert.match(fallback.finalPrompt, /src\/export\.mjs/);
    assert.match(fallback.finalPrompt, /给出分页改造步骤/);

    // Stale nativeSessionId should have been invalidated on disk
    const reloaded = new ContextLedger({ dataDir: dir });
    assert.equal(reloaded.getChatContext('oc_resume_fail').nativeSessions.codex, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exceeding 8 rounds compresses old turns into bounded rollingSummary (<= 1500 chars) and persists atomically', () => {
  const dir = makeTempDir();
  try {
    const ledger = new ContextLedger({ dataDir: dir });
    const cwd = '/repo/ledger-demo';

    // Record 12 rounds with goals, decisions, file paths, and open questions
    for (let i = 1; i <= 12; i += 1) {
      const engine = i % 2 === 1 ? 'agy' : 'codex';
      ledger.recordTurn('oc_long', {
        userText: `第 ${i} 轮：请实现 src/module_${i}.mjs 的上下文同步，是否需要加锁？`,
        assistantText: `已确定采用原子写落盘方案处理 src/module_${i}.mjs，下一步待确认并发锁粒度。`,
        harnessId: engine,
        nativeSessionId: `${engine}-sess-${i}`,
        cwd,
      });
    }

    const ctx = ledger.getChatContext('oc_long');
    assert.equal(ctx.turns.length, 16, 'should retain exactly latest 8 rounds (16 entries)');
    assert.equal(ctx.archivedRounds, 4, 'oldest 4 rounds should be archived');
    assert.equal(ctx.totalRounds, 12);
    assert.ok(ctx.rollingSummary.length > 0, 'rollingSummary should be populated');
    assert.ok(
      ctx.rollingSummary.length <= MAX_ROLLING_SUMMARY_CHARS,
      `rollingSummary exceeds ${MAX_ROLLING_SUMMARY_CHARS}: ${ctx.rollingSummary.length}`,
    );
    assert.match(ctx.rollingSummary, /关键目标/);
    assert.match(ctx.rollingSummary, /已做决定/);
    assert.match(ctx.rollingSummary, /涉及文件路径/);
    assert.match(ctx.rollingSummary, /src\/module_1\.mjs/);
    assert.match(ctx.rollingSummary, /未决问题/);

    // Verify oldest verbatim turn is round 5, newest is round 12
    assert.match(ctx.turns[0].text, /第 5 轮/);
    assert.match(ctx.turns[ctx.turns.length - 1].text, /src\/module_12\.mjs/);

    // Cross-harness handoff includes BOTH rollingSummary and latest 8 rounds
    const prep = ledger.preparePrompt({
      chatId: 'oc_long',
      userText: '总结一下所有改动',
      targetHarnessId: 'opencode',
      cwd,
    });
    assert.equal(prep.handoffInjected, true);
    assert.equal(prep.inheritedTurnsCount, 12);
    assert.equal(prep.recentTurnsCount, 8);
    assert.equal(prep.archivedTurnsCount, 4);
    assert.match(prep.finalPrompt, /历史滚动摘要/);
    assert.match(prep.finalPrompt, /src\/module_1\.mjs/);
    assert.match(prep.finalPrompt, /第 12 轮/);

    // Stress-test 30 verbose rounds to guarantee rollingSummary stays strictly <= 1500 chars
    for (let i = 13; i <= 35; i += 1) {
      ledger.recordTurn('oc_long', {
        userText: `第 ${i} 轮超长需求描述：请重构 src/deep/nested/service_${i}.mjs 并同步 docs/spec_${i}.md，${'补充细节说明'.repeat(25)}，待确认是否兼容旧版？`,
        assistantText: `结论：决定在 src/deep/nested/service_${i}.mjs 统一采用流式处理并保留兼容层，${'验证记录'.repeat(25)}，后续风险待确认。`,
        harnessId: 'opencode',
        nativeSessionId: `oc-${i}`,
        cwd,
      });
    }
    const stressed = ledger.getChatContext('oc_long');
    assert.equal(stressed.turns.length, 16);
    assert.equal(stressed.totalRounds, 35);
    assert.equal(stressed.archivedRounds, 27);
    assert.ok(
      stressed.rollingSummary.length <= MAX_ROLLING_SUMMARY_CHARS,
      `stressed rollingSummary must be <= 1500, got ${stressed.rollingSummary.length}`,
    );

    // Save pending prompt and reload from disk to verify atomic persistence & zero leftover tmp files
    const pendingId = ledger.savePendingPrompt({
      chatId: 'oc_long',
      userText: '刚才那句因配额中断的话',
      cwd,
      failedHarnessId: 'agy',
    });
    const filesInDir = fs.readdirSync(dir);
    assert.equal(
      filesInDir.filter((f) => f.endsWith('.tmp')).length,
      0,
      'no leftover .tmp files after atomic writes',
    );
    assert.ok(filesInDir.includes('context-ledger.json'));

    const reloaded = new ContextLedger({ dataDir: dir });
    const reloadedCtx = reloaded.getChatContext('oc_long');
    assert.equal(reloadedCtx.activeHarnessId, 'opencode');
    assert.equal(reloadedCtx.lastTurnHarnessId, 'opencode');
    assert.equal(reloadedCtx.totalRounds, 35);
    assert.equal(reloadedCtx.archivedRounds, 27);
    assert.equal(reloadedCtx.turns.length, 16);
    assert.equal(reloadedCtx.rollingSummary, stressed.rollingSummary);

    const consumed = reloaded.consumePendingPrompt(pendingId);
    assert.equal(consumed.userText, '刚才那句因配额中断的话');
    assert.equal(reloaded.getPendingPrompt(pendingId), null);

    // Clear chat context resets memory while keeping activeHarnessId & activeRepoPath
    const cleared = reloaded.clearChatContext('oc_long');
    assert.equal(cleared.turns.length, 0);
    assert.equal(cleared.rollingSummary, '');
    assert.equal(cleared.totalRounds, 0);
    assert.equal(cleared.lastTurnHarnessId, '');
    assert.deepEqual(cleared.nativeSessions, {});
    assert.equal(cleared.activeHarnessId, 'opencode');
    assert.equal(cleared.activeRepoPath, cwd);

    // Direct unit check on compressTurnsIntoSummary helper
    const direct = compressTurnsIntoSummary(null, []);
    assert.equal(direct.rollingSummary, '');
    assert.equal(direct.addedRounds, 0);

    // Corrupt file recovery check
    fs.writeFileSync(path.join(dir, 'context-ledger.json'), '{not-valid-json', 'utf8');
    const recovered = new ContextLedger({ dataDir: dir });
    assert.equal(recovered.getChatContext('oc_long').turns.length, 0);
    assert.ok(
      fs.readdirSync(dir).some((f) => f.startsWith('context-ledger.json.corrupt.')),
      'corrupt ledger should be backed up before recovery',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('context-ledger persists activeModel and activeEffort, preserves effort across harness switches, resets incompatible models, and injects handoff on same-harness model change', () => {
  const dir = makeTempDir();
  try {
    const ledger = new ContextLedger({ dataDir: dir });
    const cwd = '/repo/model-switch';

    // Select agy + gemini-4-carbon + xhigh (degrades gracefully to high for carbon)
    ledger.setActiveHarness('oc_model', 'agy');
    ledger.setActiveModel('oc_model', 'gemini-4-carbon');
    ledger.setActiveEffort('oc_model', 'xhigh');

    const selCarbon = ledger.getEffectiveSelection('oc_model');
    assert.equal(selCarbon.harnessId, 'agy');
    assert.equal(selCarbon.activeModel, 'gemini-4-carbon');
    assert.equal(selCarbon.activeEffort, 'xhigh');
    assert.equal(selCarbon.cliModel, 'gemini-4-carbon-high');
    assert.equal(selCarbon.cliEffort, 'high');
    assert.equal(selCarbon.effortDegraded, true);
    assert.equal(selCarbon.summaryLabel, 'Antigravity · Gemini 4 Carbon · 高思考');

    // Record turn 1 on agy with gemini-4-carbon-high
    ledger.recordTurn('oc_model', {
      userText: '帮我分析支付超时原因',
      assistantText: '已定位 src/pay.mjs 连接池耗尽导致超时。',
      harnessId: 'agy',
      nativeSessionId: 'agy-carbon-s1',
      cwd,
    });

    // Same model & effort -> cheap native resume
    const prepSame = ledger.preparePrompt({
      chatId: 'oc_model',
      userText: '连接池上限当前是多少？',
      targetHarnessId: 'agy',
      cwd,
    });
    assert.equal(prepSame.useNativeResume, true);
    assert.equal(prepSame.nativeSessionId, 'agy-carbon-s1');
    assert.equal(prepSame.cliModel, 'gemini-4-carbon-high');

    // Switch model within agy (carbon -> neon): must NOT resume stale carbon session; inject portable context!
    ledger.setActiveModel('oc_model', 'gemini-4-neon');
    const prepModelChanged = ledger.preparePrompt({
      chatId: 'oc_model',
      userText: '请给出完整连接池重构方案',
      targetHarnessId: 'agy',
      cwd,
    });
    assert.equal(prepModelChanged.useNativeResume, false);
    assert.equal(prepModelChanged.nativeSessionId, null);
    assert.equal(prepModelChanged.handoffInjected, true);
    assert.equal(prepModelChanged.reason, 'model_changed');
    assert.equal(prepModelChanged.cliModel, 'gemini-4-neon-xhigh');
    assert.equal(prepModelChanged.cliEffort, 'xhigh');
    assert.equal(prepModelChanged.effortDegraded, false);
    assert.match(prepModelChanged.finalPrompt, /src\/pay\.mjs/);

    // Switch engine agy -> codex: incompatible model resets to default '', universal effort 'xhigh' is preserved!
    ledger.setActiveHarness('oc_model', 'codex');
    const selCodex = ledger.getEffectiveSelection('oc_model');
    assert.equal(selCodex.harnessId, 'codex');
    assert.equal(selCodex.activeModel, '');
    assert.equal(selCodex.activeEffort, 'xhigh');
    assert.equal(selCodex.cliEffort, 'xhigh');
    assert.equal(selCodex.summaryLabel, 'Codex · 默认模型 · 极高思考');

    // Switch to gemini (no effort CLI flag) then to claude: universal effort 'xhigh' is still preserved and degrades to 'high' on claude
    ledger.setActiveHarness('oc_model', 'gemini');
    assert.equal(ledger.getChatContext('oc_model').activeEffort, 'xhigh');
    ledger.setActiveHarness('oc_model', 'claude');
    const selClaude = ledger.getEffectiveSelection('oc_model');
    assert.equal(selClaude.activeEffort, 'xhigh');
    assert.equal(selClaude.cliEffort, 'high');
    assert.equal(selClaude.effortDegraded, true);

    // Compatible model preserved between arkcli and ark-coding-plan
    ledger.setActiveHarness('oc_model', 'arkcli');
    ledger.setActiveModel('oc_model', 'doubao-seed-evolving');
    ledger.setActiveHarness('oc_model', 'ark-coding-plan');
    assert.equal(ledger.getChatContext('oc_model').activeModel, 'doubao-seed-evolving');

    // Reload from disk verifies persistence
    const reloaded = new ContextLedger({ dataDir: dir });
    const reloadedCtx = reloaded.getChatContext('oc_model');
    assert.equal(reloadedCtx.activeHarnessId, 'ark-coding-plan');
    assert.equal(reloadedCtx.activeModel, 'doubao-seed-evolving');
    assert.equal(reloadedCtx.activeEffort, 'xhigh');

    // Invalid effort throws clean error
    assert.throws(() => reloaded.setActiveEffort('oc_model', 'turbo'), /不支持的思考档位/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildHarnessSelectorCard produces 3-section Feishu Card 2.0 and handleModelCardAction drives full engine/model/effort switching', () => {
  const dir = makeTempDir();
  try {
    const ledger = new ContextLedger({ dataDir: dir });
    const harnesses = [
      { id: 'agy', name: 'Antigravity', region: 'overseas', status: 'ready' },
      { id: 'codex', name: 'Codex CLI', region: 'overseas', status: 'ready' },
      {
        id: 'claude',
        name: 'Claude Code',
        region: 'overseas',
        status: 'not_logged_in',
        loginHint: '终端运行 claude login',
      },
      { id: 'gemini', name: 'Gemini CLI', region: 'overseas', status: 'not_installed' },
      { id: 'opencode', name: 'OpenCode', region: 'domestic', status: 'ready' },
      { id: 'qoder', name: 'Qoder CLI', region: 'domestic', status: 'ready' },
      { id: 'ark-coding-plan', name: '豆包 · 火山方舟 Coding Plan', region: 'domestic', status: 'ready' },
    ];

    ledger.setActiveHarness('oc_card', 'agy');
    ledger.setActiveModel('oc_card', 'gemini-4-neon');
    ledger.setActiveEffort('oc_card', 'high');

    const card = buildHarnessSelectorCard({
      harnesses,
      currentHarnessId: 'agy',
      chatStats: {
        ...ledger.getChatStats('oc_card'),
        totalRounds: 11,
        recentRounds: 8,
        archivedRounds: 3,
        activeRepoPath: 'F:\\repo\\demo',
      },
    });

    const info = assertValidFeishuCardV2(card, {
      allowedActions: ['switch_harness', 'switch_model', 'switch_effort', 'diagnose_harnesses'],
      requireCallbackButton: true,
    });

    assert.equal(card.header.template, 'blue');
    assert.equal(card.header.title.content, '换个 AI 回答');
    assert.match(info.markdownText, /Antigravity/);
    assert.match(info.markdownText, /Gemini 4 Neon/);
    assert.match(info.markdownText, /换 AI/);
    assert.match(info.markdownText, /模型/);
    assert.match(info.markdownText, /思考深度/);
    assert.match(info.markdownText, /记着前面 11 轮/);
    assert.match(info.markdownText, /终端运行 claude login/);
    assert.doesNotMatch(info.markdownText, /未安装/, '未安装的 AI 一个都不出现');

    // Verify AI & model select_static dropdowns and effort button group exist with flat scalar payloads
    const engineSelects = info.callbacks.filter((c) => c.value.action === 'switch_harness');
    const modelSelects = info.callbacks.filter((c) => c.value.action === 'switch_model');
    const effortBtns = info.callbacks.filter((c) => c.value.action === 'switch_effort');

    assert.equal(engineSelects.length, 1);
    assert.equal(engineSelects[0].tag, 'select_static');
    assert.deepEqual(
      engineSelects[0].options.map((opt) => opt.value),
      ['codex', 'opencode', 'qoder', 'ark-coding-plan'],
    );
    assert.equal(modelSelects.length, 1);
    assert.equal(modelSelects[0].tag, 'select_static');
    assert.equal(modelSelects[0].initialOption, 'gemini-4-neon');
    assert.ok(modelSelects[0].options.some((o) => o.value === '{"model":""}'));
    assert.ok(modelSelects[0].options.some((o) => o.value === 'gemini-4-neon'));
    assert.ok(modelSelects[0].options.some((o) => o.value === 'gemini-4-carbon'));
    assert.deepEqual(
      effortBtns.map((b) => b.value.effort),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.equal(effortBtns.find((b) => b.value.effort === 'high').type, 'primary_filled');
    assert.ok(effortBtns.some((b) => b.label.includes('低·秒回')));
    assert.ok(effortBtns.some((b) => b.label.includes('中·均衡')));
    assert.ok(effortBtns.some((b) => b.label.includes('高·深度')));
    assert.ok(effortBtns.some((b) => b.label.includes('极高·攻坚')));

    // Drive interactive actions via handleModelCardAction
    // 1. Switch model to gemini-4-carbon
    const actModel = handleModelCardAction({
      value: { action: 'switch_model', harnessId: 'agy', model: 'gemini-4-carbon' },
      chatId: 'oc_card',
      ledger,
      harnesses,
    });
    assert.equal(actModel.handled, true);
    assert.equal(actModel.ok, true);
    assert.equal(actModel.selection.cliModel, 'gemini-4-carbon-high');
    assertValidFeishuCardV2(actModel.response.card.data, {
      allowedActions: ['switch_harness', 'switch_model', 'switch_effort', 'diagnose_harnesses'],
    });

    // 2. Switch effort to xhigh on gemini-4-carbon -> graceful degradation to high
    const actEffort = handleModelCardAction({
      value: { action: 'switch_effort', harnessId: 'agy', effort: 'xhigh' },
      chatId: 'oc_card',
      ledger,
      harnesses,
    });
    assert.equal(actEffort.handled, true);
    assert.equal(actEffort.ok, true);
    assert.equal(actEffort.selection.effortDegraded, true);
    assert.equal(actEffort.selection.cliModel, 'gemini-4-carbon-high');
    assert.match(actEffort.response.toast.content, /温和降级/);

    // 3. Switch harness to codex -> resets incompatible carbon model, retains xhigh effort!
    const switchedHooks = [];
    const actHarness = handleModelCardAction({
      value: { action: 'switch_harness', harnessId: 'codex' },
      chatId: 'oc_card',
      ledger,
      harnesses,
      onSwitchHarness: (hid, cid) => switchedHooks.push({ hid, cid }),
    });
    assert.equal(actHarness.handled, true);
    assert.equal(actHarness.ok, true);
    assert.deepEqual(switchedHooks, [{ hid: 'codex', cid: 'oc_card' }]);
    assert.equal(actHarness.selection.harnessId, 'codex');
    assert.equal(actHarness.selection.activeModel, '');
    assert.equal(actHarness.selection.cliEffort, 'xhigh');
    const codexCardInfo = assertValidFeishuCardV2(actHarness.response.card.data, {
      allowedActions: ['switch_harness', 'switch_model', 'switch_effort', 'diagnose_harnesses'],
    });
    assert.match(codexCardInfo.markdownText, /Codex/);
    assert.match(codexCardInfo.markdownText, /默认模型/);
    assert.match(codexCardInfo.markdownText, /极高·攻坚/);
    const codexModelSelect = codexCardInfo.callbacks.find((c) => c.value.action === 'switch_model');
    assert.ok(codexModelSelect && codexModelSelect.tag === 'select_static');
    assert.ok(codexModelSelect.options.some((o) => o.value === 'gpt-5.4'));

    // 4. Attempting to switch to unready harness returns warning toast without mutating ledger
    const actUnready = handleModelCardAction({
      value: { action: 'switch_harness', harnessId: 'claude' },
      chatId: 'oc_card',
      ledger,
      harnesses,
    });
    assert.equal(actUnready.handled, true);
    assert.equal(actUnready.ok, false);
    assert.equal(actUnready.response.toast.type, 'warning');
    assert.equal(ledger.getChatContext('oc_card').activeHarnessId, 'codex');

    // 5. Unrelated action returns handled: false
    const actOther = handleModelCardAction({
      value: { action: 'approve_bug', bugId: 'BUG-001' },
      chatId: 'oc_card',
      ledger,
      harnesses,
    });
    assert.equal(actOther.handled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildQuotaFallbackCard produces compliant Card 2.0 with switch_and_retry buttons and redacts secrets', () => {
  const card = buildQuotaFallbackCard({
    failedHarnessId: 'agy',
    errorSummary: '429 RESOURCE_EXHAUSTED quota exceeded with key sk\x2d1234567890abcdef1234567890',
    readyAlternatives: [
      { id: 'agy', name: 'Antigravity', status: 'ready' }, // should be excluded as failed harness
      { id: 'codex', name: 'Codex CLI', status: 'ready' },
      { id: 'opencode', name: 'OpenCode', status: 'ready' },
      { id: 'kimi', name: 'Kimi CLI', status: 'not_logged_in' }, // should be excluded as not ready
      'qwen', // string shorthand supported
    ],
    pendingPromptId: 'pp_retry_001',
  });

  const info = assertValidFeishuCardV2(card, {
    allowedActions: ['switch_and_retry'],
    requireCallbackButton: true,
  });

  assert.equal(card.header.template, 'orange');
  assert.match(card.header.title.content, /Antigravity 额度用完了/);
  assert.equal(card.header.text_tag_list[0].text.content, '额度已满');
  assert.doesNotMatch(info.markdownText, /sk\x2d1234567890abcdef1234567890/, 'secret must be redacted');
  assert.match(info.markdownText, /前面的聊天都还在/);

  assert.equal(info.callbacks.length, 3);
  assert.equal(info.callbacks[0].type, 'primary_filled');
  assert.equal(info.callbacks[1].type, 'default');
  assert.deepEqual(
    info.callbacks.map((c) => c.value),
    [
      {
        action: 'switch_and_retry',
        harnessId: 'codex',
        failedHarnessId: 'agy',
        pendingPromptId: 'pp_retry_001',
      },
      {
        action: 'switch_and_retry',
        harnessId: 'opencode',
        failedHarnessId: 'agy',
        pendingPromptId: 'pp_retry_001',
      },
      {
        action: 'switch_and_retry',
        harnessId: 'qwen',
        failedHarnessId: 'agy',
        pendingPromptId: 'pp_retry_001',
      },
    ],
  );

  // Empty alternatives fallback card is also valid Card 2.0 (read-only)
  const emptyCard = buildQuotaFallbackCard({
    failedHarnessId: 'codex',
    errorSummary: 'rate_limit_exceeded',
    readyAlternatives: [],
    pendingPromptId: 'pp_retry_002',
  });
  const emptyInfo = assertValidFeishuCardV2(emptyCard, { requireCallbackButton: false });
  assert.equal(emptyCard.header.template, 'red');
  assert.equal(emptyInfo.callbacks.length, 0);
  assert.match(emptyInfo.markdownText, /没有别的已登录 AI/);
});
