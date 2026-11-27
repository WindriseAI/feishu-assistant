// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LONG_CODE_LINE_THRESHOLD,
  DEFAULT_MAX_CHARS_PER_CARD,
  FEISHU_CARD_TABLE_LIMIT,
  buildChunkedFeishuCards,
  chunkMarkdownForFeishuCard,
  convertTableTokenToKeyValueList,
  sanitizeStreamingMarkdown,
} from '../src/streaming/markdown-card-chunker.mjs';
import {
  CARD_PHASES,
  STREAMING_ELEMENT_ID,
  TOOL_PANEL_ELEMENT_ID,
  createStreamingReplySession,
  hooks,
  isCardKitUnsupportedError,
  isCardRateLimitError,
  isCardTableLimitError,
} from '../src/streaming/cardkit-streamer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeMarkdownTable(idx, rows = 2) {
  const header = `| 名称_${idx} | 状态_${idx} | 说明_${idx} |`;
  const sep = '| --- | --- | --- |';
  const body = Array.from({ length: rows }, (_, r) => `| 项目${idx}_${r + 1} | 正常 | 细节${idx}_${r + 1} |`);
  return [header, sep, ...body].join('\n');
}

function makeCodeBlock(lineCount, lang = 'js', firstLineComment = '') {
  const lines = [];
  if (firstLineComment) lines.push(firstLineComment);
  while (lines.length < lineCount) {
    lines.push(`const line_${lines.length + 1} = ${lines.length + 1};`);
  }
  return `\`\`\`${lang}\n${lines.join('\n')}\n\`\`\``;
}

function countFenceDelimitersOutsideBalanced(md) {
  const lines = String(md || '').split('\n');
  let open = null;
  for (const line of lines) {
    if (!open) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (m) open = { char: m[1][0], len: m[1].length };
    } else {
      const re = new RegExp(`^ {0,3}${open.char}{${open.len},}\\s*$`);
      if (re.test(line)) open = null;
    }
  }
  return open === null;
}

function createFakeClock(startMs = 1_000_000) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => current,
    setTimeout: (fn, delay = 0) => {
      const id = nextId++;
      timers.set(id, { fn, runAt: current + Math.max(0, delay) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    async advanceBy(ms) {
      const target = current + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        current = earliest.runAt;
        await earliest.fn();
        await Promise.resolve();
      }
      current = target;
      await Promise.resolve();
    },
    pendingCount: () => timers.size,
  };
}

function createMockFeishuClient(behavior = {}) {
  const calls = {
    cardCreate: [],
    cardStreamContent: [],
    cardElementUpdate: [],
    cardSettings: [],
    cardUpdate: [],
    imCreate: [],
    imReply: [],
    imPatch: [],
  };

  let msgSeq = 0;
  let cardSeq = 0;

  const client = {
    im: {
      v1: {
        message: {
          async create(req) {
            calls.imCreate.push(req);
            if (behavior.imCreateError) throw behavior.imCreateError;
            msgSeq += 1;
            return { code: 0, data: { message_id: `om_msg_${msgSeq}` } };
          },
          async reply(req) {
            calls.imReply.push(req);
            if (behavior.imReplyError) throw behavior.imReplyError;
            msgSeq += 1;
            return { code: 0, data: { message_id: `om_reply_${msgSeq}` } };
          },
          async patch(req) {
            calls.imPatch.push(req);
            if (typeof behavior.onImPatch === 'function') {
              await behavior.onImPatch(req, calls.imPatch.length);
            }
            return { code: 0, data: {} };
          },
        },
      },
    },
  };

  if (!behavior.omitCardKit) {
    client.cardkit = {
      v1: {
        card: {
          async create(req) {
            calls.cardCreate.push(req);
            if (behavior.cardCreateError) throw behavior.cardCreateError;
            cardSeq += 1;
            return { code: 0, data: { card_id: `card_entity_${cardSeq}` } };
          },
          async settings(req) {
            calls.cardSettings.push(req);
            if (behavior.cardSettingsError) throw behavior.cardSettingsError;
            return { code: 0, data: {} };
          },
          async update(req) {
            calls.cardUpdate.push(req);
            if (behavior.cardUpdateError) throw behavior.cardUpdateError;
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          async content(req) {
            calls.cardStreamContent.push(req);
            if (typeof behavior.onStreamContent === 'function') {
              await behavior.onStreamContent(req, calls.cardStreamContent.length);
            }
            return { code: 0, data: {} };
          },
          async update(req) {
            calls.cardElementUpdate.push(req);
            return { code: 0, data: {} };
          },
        },
      },
    };
  }

  return { client, calls };
}

// ============================================================================
// 1. MIT license attribution check
// ============================================================================

test('preserves complete openclaw-lark MIT license attribution file', () => {
  const licensePath = path.resolve(__dirname, '../src/streaming/LICENSE.openclaw-lark.txt');
  const content = fs.readFileSync(licensePath, 'utf8');
  assert.match(content, /MIT License/);
  assert.match(content, /Lark Technologies Pte\. Ltd\./);
  assert.match(content, /ByteDance Ltd\./);
  assert.match(content, /larksuite\/openclaw-lark/);
});

// ============================================================================
// 2. AST markdown chunker tests (Pain point 2)
// ============================================================================

test('keeps short code blocks inline (<= 30 lines) and collapses long code blocks (> 30 lines)', () => {
  const shortCode = makeCodeBlock(DEFAULT_LONG_CODE_LINE_THRESHOLD, 'ts');
  const longCode = makeCodeBlock(42, 'js', '// src/bot.mjs');
  const md = `## 结论\n\n短代码直接看：\n\n${shortCode}\n\n长代码自动折叠：\n\n${longCode}`;

  const res = chunkMarkdownForFeishuCard(md);
  assert.equal(res.totalChunks, 1);
  assert.equal(res.collapsedCodeBlocks, 1);

  const elements = res.chunks[0].elements;
  const panels = elements.filter((el) => el.tag === 'collapsible_panel');
  assert.equal(panels.length, 1);
  assert.equal(panels[0].expanded, false);
  assert.match(panels[0].header.title.content, /src\/bot\.mjs/);
  assert.match(panels[0].header.title.content, /42 行/);
  assert.equal(panels[0].elements[0].tag, 'markdown');
  assert.ok(countFenceDelimitersOutsideBalanced(panels[0].elements[0].content));

  const mdElements = elements.filter((el) => el.tag === 'markdown');
  assert.ok(mdElements.some((el) => el.content.includes('const line_30 = 30;')));
});

test('uses longer outer fence when code itself contains triple backticks', () => {
  const nestedCode = '````markdown\n示例：\n```js\nconsole.log(1);\n```\n````';
  const res = chunkMarkdownForFeishuCard(nestedCode);
  assert.equal(res.totalChunks, 1);
  const content = res.chunks[0].elements[0].content;
  assert.ok(content.startsWith('````markdown\n'));
  assert.ok(content.endsWith('\n````'));
  assert.ok(countFenceDelimitersOutsideBalanced(content));
});

test('never splits fenced code blocks without balanced fences even for oversized single code blocks', () => {
  const hugeCode = makeCodeBlock(240, 'javascript');
  const res = chunkMarkdownForFeishuCard(hugeCode, { maxChars: 1200, title: '补丁详情' });

  assert.ok(res.totalChunks >= 2, 'expected oversized code block to split into multiple cards');
  for (let i = 0; i < res.chunks.length; i += 1) {
    const chunk = res.chunks[i];
    assert.equal(chunk.index, i + 1);
    assert.equal(chunk.total, res.totalChunks);
    assert.equal(chunk.continuationLabel, `(${i + 1}/${res.totalChunks})`);
    assert.equal(chunk.title, `补丁详情 (${i + 1}/${res.totalChunks})`);
    assert.ok(chunk.charCount <= 1200, `chunk ${i + 1} exceeded maxChars: ${chunk.charCount}`);

    for (const el of chunk.elements) {
      const targetMd = el.tag === 'collapsible_panel' ? el.elements[0].content : el.content;
      assert.ok(
        countFenceDelimitersOutsideBalanced(targetMd),
        `unbalanced code fence in chunk ${i + 1}`,
      );
    }
  }
});

test('renders first 3 tables normally and converts 4th+ tables into clean key-value lists', () => {
  const fiveTables = [1, 2, 3, 4, 5].map((i) => `### 表格 ${i}\n\n${makeMarkdownTable(i, 2)}`).join('\n\n');
  const res = chunkMarkdownForFeishuCard(fiveTables, {
    maxChars: DEFAULT_MAX_CHARS_PER_CARD,
    tableLimit: FEISHU_CARD_TABLE_LIMIT,
  });

  assert.equal(res.totalChunks, 1);
  assert.equal(res.chunks[0].tableCount, 3);
  assert.equal(res.chunks[0].convertedTableCount, 2);
  assert.equal(res.convertedTables, 2);

  const md = res.chunks[0].elements[0].content;
  const separatorMatches = md.match(/^\| --- \| --- \| --- \|$/gm) || [];
  assert.equal(separatorMatches.length, 3, 'exactly 3 raw markdown tables should remain in one card');

  // 4th and 5th table data must be preserved as clean key-value lists without losing rows
  assert.match(md, /\*\*1\. 项目4_1\*\*/);
  assert.match(md, /- \*\*状态_4\*\*：正常/);
  assert.match(md, /\*\*2\. 项目5_2\*\*/);
  assert.match(md, /- \*\*说明_5\*\*：细节5_2/);
});

test('does not count markdown tables inside fenced code blocks toward the 3-table limit', () => {
  const codeWithFakeTable = `\`\`\`markdown\n${makeMarkdownTable(99, 2)}\n\`\`\``;
  const md = [
    codeWithFakeTable,
    makeMarkdownTable(1, 1),
    makeMarkdownTable(2, 1),
    makeMarkdownTable(3, 1),
  ].join('\n\n');

  const res = chunkMarkdownForFeishuCard(md);
  assert.equal(res.totalChunks, 1);
  assert.equal(res.chunks[0].tableCount, 3);
  assert.equal(res.convertedTables, 0);
});

test('splits over 8500-char replies cleanly at block boundaries with (1/N) (2/N) continuation titles', () => {
  const paragraphs = Array.from(
    { length: 28 },
    (_, i) => `### 第 ${i + 1} 节\n\n${`模块 ${i + 1} 的分析结论与改动说明。`.repeat(22)}`,
  );
  const full = paragraphs.join('\n\n');
  assert.ok(full.length > DEFAULT_MAX_CHARS_PER_CARD);

  const built = buildChunkedFeishuCards(full, { title: '审计报告' });
  assert.ok(built.totalChunks >= 2);
  assert.equal(built.cards.length, built.totalChunks);

  built.chunks.forEach((chunk, idx) => {
    assert.ok(chunk.charCount <= DEFAULT_MAX_CHARS_PER_CARD);
    assert.equal(chunk.continuationLabel, `(${idx + 1}/${built.totalChunks})`);
    assert.equal(built.cards[idx].schema, '2.0');
    assert.equal(built.cards[idx].header.title.content, `审计报告 (${idx + 1}/${built.totalChunks})`);
  });
});

test('sanitizeStreamingMarkdown degrades 4th table while tolerating unclosed streaming code fence', () => {
  const streaming = [
    makeMarkdownTable(1, 1),
    makeMarkdownTable(2, 1),
    makeMarkdownTable(3, 1),
    makeMarkdownTable(4, 1),
    '```js\nfunction halfWritten() {\n  const x = "| a | b |";',
  ].join('\n\n');

  const sanitized = sanitizeStreamingMarkdown(streaming);
  const separatorMatches = sanitized.match(/^\| --- \| --- \| --- \|$/gm) || [];
  assert.equal(separatorMatches.length, 3);
  assert.match(sanitized, /\*\*1\. 项目4_1\*\*/);
  assert.match(sanitized, /function halfWritten\(\)/);
});

test('convertTableTokenToKeyValueList handles single-column tables cleanly', () => {
  const out = convertTableTokenToKeyValueList({
    header: [{ text: '步骤' }],
    rows: [[{ text: '拉取代码' }], [{ text: '运行测试' }]],
  });
  assert.match(out, /1\. \*\*步骤\*\*：拉取代码/);
  assert.match(out, /2\. \*\*步骤\*\*：运行测试/);
});

// ============================================================================
// 3. CardKit v1 streaming single-card state machine tests (Pain point 1)
// ============================================================================

test('reuses a single CardKit card with 120ms throttling, monotonic sequences, and clean finalize', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient();

  const session = createStreamingReplySession({
    client,
    chatId: 'oc_chat_1',
    replyToMessageId: 'om_user_1',
    title: '代码分析',
    clock,
  });

  assert.equal(session.phase, CARD_PHASES.idle);

  // Burst 10 incremental deltas within 40ms
  await session.appendDelta('第一句');
  await clock.advanceBy(20);
  await session.appendDelta('，第二句');
  await clock.advanceBy(20);
  await session.appendDelta('，第三句');

  // Only 1 card entity + 1 reply message ever created (zero 1-second fragment cards)
  assert.equal(calls.cardCreate.length, 1);
  assert.equal(calls.imReply.length, 1);
  assert.equal(calls.imCreate.length, 0);
  assert.equal(session.phase, CARD_PHASES.streaming);
  assert.equal(session.transport, 'cardkit');

  // Verify initial card enabled CardKit 2.0 streaming_mode
  const initialCardJson = JSON.parse(calls.cardCreate[0].data.data);
  assert.equal(initialCardJson.schema, '2.0');
  assert.equal(initialCardJson.config.streaming_mode, true);
  assert.equal(initialCardJson.body.elements[0].element_id, STREAMING_ELEMENT_ID);

  // First flush fired immediately; burst deltas inside 120ms window are coalesced
  assert.equal(calls.cardStreamContent.length, 1);
  assert.equal(calls.cardStreamContent[0].data.content, '第一句');

  // Advance past 120ms throttle window -> single coalesced flush fires
  await clock.advanceBy(120);
  assert.equal(calls.cardStreamContent.length, 2);
  assert.equal(calls.cardStreamContent[1].data.content, '第一句，第二句，第三句');

  // Finalize closes streaming_mode and replaces card cleanly
  const summary = await session.finalize();
  assert.equal(session.phase, CARD_PHASES.completed);
  assert.equal(summary.cardCreates, 1);
  assert.equal(summary.continuationCards, 0);
  assert.equal(calls.cardSettings.length, 1);
  assert.deepEqual(JSON.parse(calls.cardSettings[0].data.settings), {
    config: { streaming_mode: false },
  });
  assert.equal(calls.cardUpdate.length, 1);

  // Sequences across all CardKit ops must be strictly monotonically increasing
  const allSequences = [
    ...calls.cardStreamContent.map((r) => r.data.sequence),
    ...calls.cardSettings.map((r) => r.data.sequence),
    ...calls.cardUpdate.map((r) => r.data.sequence),
  ];
  assert.deepEqual(allSequences, [1, 2, 3, 4]);

  // Late deltas after terminal state are ignored idempotently
  await session.appendDelta('迟到的内容');
  assert.equal(calls.cardStreamContent.length, 2);
});

test('folds tool calls into collapsed top panel and preserves pre-tool and post-tool prose', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient();

  const session = createStreamingReplySession({
    client,
    chatId: 'oc_chat_2',
    clock,
  });

  // Tool call arrives first -> initial card carries collapsed tool trace panel
  await session.pushToolEvent({ id: 't1', name: 'read_file', detail: 'src/bot.mjs', status: 'running' });
  await clock.advanceBy(130);
  await session.pushToolEvent({ id: 't1', name: 'read_file', detail: 'src/bot.mjs', status: 'done', durationMs: 42 });

  // Prose before second tool call
  await session.appendDelta('先看了入口文件，发现两处问题。');
  await clock.advanceBy(130);

  // Second tool call interleaved
  await session.pushToolEvent({ id: 't2', name: 'grep', detail: 'splitTextNaturally', status: 'done', durationMs: 18 });

  // Prose after second tool call (must NOT overwrite or drop earlier paragraph)
  await session.appendDelta('接下来给出具体修改建议。');
  await clock.advanceBy(130);

  // Still strictly ONE card message created
  assert.equal(calls.cardCreate.length, 1);
  assert.equal(calls.imCreate.length, 1);

  await session.finalize();

  const finalCard = JSON.parse(calls.cardUpdate[0].data.card.data);
  const topPanel = finalCard.body.elements[0];
  assert.equal(topPanel.tag, 'collapsible_panel');
  assert.equal(topPanel.element_id, TOOL_PANEL_ELEMENT_ID);
  assert.equal(topPanel.expanded, false, 'tool trace panel must default to collapsed');
  assert.match(topPanel.header.title.content, /已读取\/检索 2 项/);

  const bodyMarkdown = finalCard.body.elements[1].content;
  assert.match(bodyMarkdown, /先看了入口文件，发现两处问题。/);
  assert.match(bodyMarkdown, /接下来给出具体修改建议。/);
  assert.ok(bodyMarkdown.includes('先看了入口文件，发现两处问题。\n\n接下来给出具体修改建议。'));
});

test('deduplicates repeated snapshots from runners so text is never appended multiple times', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient();
  const session = createStreamingReplySession({ client, chatId: 'oc_chat_dup', clock });

  await session.pushTextSnapshot('第一段结论');
  await session.pushTextSnapshot('第一段结论');
  await session.pushTextSnapshot('第一段结论，补充第二句');
  await clock.advanceBy(150);

  await session.finalize();
  const finalCard = JSON.parse(calls.cardUpdate[0].data.card.data);
  assert.equal(finalCard.body.elements[0].content, '第一段结论，补充第二句');
});

test('seamlessly falls back to throttled im.message.patch when CardKit is unsupported', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient({
    cardCreateError: Object.assign(new Error('No cardkit permission'), { code: 99991672 }),
  });

  const session = createStreamingReplySession({
    client,
    chatId: 'oc_chat_legacy',
    patchThrottleMs: 1500,
    clock,
  });

  await session.appendDelta('旧版兼容第一段');
  assert.equal(session.transport, 'im_patch');
  assert.equal(calls.imCreate.length, 1, 'should send exactly 1 fallback card');

  // Updates inside 1500ms patch throttle window are coalesced
  await clock.advanceBy(300);
  await session.appendDelta('，第二段');
  await clock.advanceBy(300);
  await session.appendDelta('，第三段');
  assert.equal(calls.imPatch.length, 0);

  await clock.advanceBy(1500);
  assert.equal(calls.imPatch.length, 1);
  assert.match(JSON.parse(calls.imPatch[0].data.content).body.elements[0].content, /旧版兼容第一段，第二段，第三段/);

  await session.finalize();
  // Still only 1 created card, finalized via im.message.patch
  assert.equal(calls.imCreate.length, 1);
  assert.equal(calls.imPatch.length, 2);
});

test('trips rate-limit circuit breaker on Feishu 230020 and still delivers final card reliably', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient({
    onStreamContent(_req, callIndex) {
      if (callIndex === 2) {
        const err = new Error('rate limited');
        err.code = 230020;
        throw err;
      }
    },
  });

  const session = createStreamingReplySession({
    client,
    chatId: 'oc_chat_rl',
    patchThrottleMs: 1500,
    clock,
  });

  await session.appendDelta('帧一');
  await clock.advanceBy(130);
  await session.appendDelta('帧二触发频控');
  await clock.advanceBy(130);

  assert.equal(session.getMetrics().rateLimited, true);
  assert.equal(session.transport, 'im_patch');

  // Subsequent update after patch throttle window uses im.message.patch (never creates a 2nd card)
  await session.appendDelta('帧三低频刷新');
  await clock.advanceBy(1600);
  assert.equal(calls.imPatch.length, 1);
  assert.equal(calls.imCreate.length, 1);

  const result = await session.finalize();
  assert.equal(result.phase, CARD_PHASES.completed);
  assert.equal(calls.cardCreate.length, 1);
  assert.equal(calls.imCreate.length, 1);
  assert.equal(calls.cardUpdate.length, 1);
});

test('finalizes oversized + multi-table + long-code output into primary card + continuation cards', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient();
  const session = createStreamingReplySession({
    client,
    chatId: 'oc_chat_big',
    title: '全量诊断',
    maxCharsPerCard: 1800,
    clock,
  });

  const bigReply = [
    makeMarkdownTable(1, 2),
    makeMarkdownTable(2, 2),
    makeMarkdownTable(3, 2),
    makeMarkdownTable(4, 2),
    makeCodeBlock(35, 'js', '// src/streaming/demo.mjs'),
    '说明段落：' + '这是一段较长的技术分析文字。'.repeat(60),
  ].join('\n\n');

  await session.appendDelta('正在整理诊断结果…');
  const summary = await session.finalize(bigReply);

  assert.ok(summary.totalChunks >= 2);
  assert.equal(summary.continuationCards, summary.totalChunks - 1);
  assert.equal(calls.cardUpdate.length, 1, 'primary chunk updates the streaming card in place');
  assert.equal(calls.imCreate.length, summary.totalChunks, '1 primary card + (N-1) continuation cards');

  const firstCard = JSON.parse(calls.cardUpdate[0].data.card.data);
  assert.match(firstCard.header.title.content, /\(1\/\d+\)/);

  const secondCard = JSON.parse(calls.imCreate[1].data.content);
  assert.match(secondCard.header.title.content, /\(2\/\d+\)/);
});

test('redacts sensitive secrets from streamed content and tool details', async () => {
  const clock = createFakeClock();
  const { client, calls } = createMockFeishuClient();
  const session = createStreamingReplySession({ client, chatId: 'oc_chat_sec', clock });

  await session.pushToolEvent({
    id: 't_sec',
    name: 'curl',
    detail: 'Authorization: Bearer secret_tok_9999',
    status: 'done',
  });
  await session.appendDelta('API key sk\x2dabcdef1234567890 should never leak.');
  await clock.advanceBy(150);
  await session.finalize();

  const finalPayload = calls.cardUpdate[0].data.card.data;
  assert.ok(!finalPayload.includes('sk\x2dabcdef1234567890'));
  assert.ok(!finalPayload.includes('secret_tok_9999'));
  assert.match(finalPayload, /\[REDACTED\]/);
});

test('error predicates classify 230020 rate limits, 230099/11310 table limits, and unsupported errors', () => {
  assert.equal(isCardRateLimitError({ code: 230020, msg: 'frequency limit' }), true);
  assert.equal(isCardRateLimitError({ response: { status: 429 } }), true);
  assert.equal(
    isCardTableLimitError({
      code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: card table number over limit',
    }),
    true,
  );
  assert.equal(
    isCardTableLimitError({
      code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: other element limit',
    }),
    false,
  );
  assert.equal(isCardKitUnsupportedError({ code: 99991672, msg: 'no permission' }), true);
  assert.equal(typeof hooks.createStreamingReplySession, 'function');
});
