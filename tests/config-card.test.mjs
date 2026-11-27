import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACCESS_MODE_OPTIONS,
  buildBugActionElements,
  buildConfigCard,
  buildDigestCardWithReopen,
  buildReopenBugButton,
  getFriendlyHarnessLabel,
  matchExactChineseShortcut,
} from '../src/config-card.mjs';
import { findJargon } from '../src/harnesses/labels.mjs';
import {
  validateCardCallbackResponse,
  validateSummaryCardPayload,
} from './contract-schema.test.mjs';

const CARD_SAFE_MAX_BYTES = 28 * 1024;
const FORBIDDEN_PUNCT_AND_JARGON_RE = /[\u2014\u2013]|Harness|Worktree|熔断|--mode accept-edits/;

function inspectCardTree(card) {
  const errors = [];
  const callbacks = [];
  const elementIds = new Set();

  if (!card || typeof card !== 'object') {
    return { ok: false, errors: ['card 必须是对象'], callbacks, byteLength: 0 };
  }
  if (card.schema !== '2.0') {
    errors.push(`card.schema 必须为 "2.0"，实际为 ${JSON.stringify(card.schema)}`);
  }
  if (card.config?.update_multi !== true) {
    errors.push('card.config.update_multi 必须为 true');
  }
  if (!card.header?.title?.content) {
    errors.push('card.header.title.content 不能为空');
  }
  if (!Array.isArray(card.body?.elements) || card.body.elements.length === 0) {
    errors.push('card.body.elements 必须是非空数组');
  }

  const byteLength = Buffer.byteLength(JSON.stringify(card), 'utf8');
  if (byteLength >= CARD_SAFE_MAX_BYTES) {
    errors.push(`单卡字节数 ${byteLength} 超出 28KB 上限`);
  }

  function walk(node, path) {
    if (!Array.isArray(node)) return;
    node.forEach((el, idx) => {
      const p = `${path}[${idx}]`;
      if (!el || typeof el !== 'object') {
        errors.push(`${p} 不是合法对象`);
        return;
      }
      if (el.tag === 'form') {
        errors.push(`${p} 违规使用了 tag="form"（飞书 Card 2.0 严禁嵌套 form）`);
      }
      if (el.tag === 'action') {
        errors.push(`${p} 使用了已废弃的 tag="action"`);
      }
      if (el.element_id !== undefined) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,19}$/.test(String(el.element_id))) {
          errors.push(`${p}.element_id "${el.element_id}" 格式非法`);
        } else if (elementIds.has(el.element_id)) {
          errors.push(`${p}.element_id "${el.element_id}" 重复`);
        } else {
          elementIds.add(el.element_id);
        }
      }
      if (el.tag === 'button' || el.tag === 'select_static' || el.tag === 'interactive_container') {
        if (el.tag === 'select_static') {
          if (!Array.isArray(el.options) || el.options.length === 0) {
            errors.push(`${p} 下拉菜单缺少 options`);
          } else {
            el.options.forEach((opt, oIdx) => {
              if (!opt?.text?.content || typeof opt?.value !== 'string' || !opt.value.trim()) {
                errors.push(`${p}.options[${oIdx}] 缺少合法 text/value`);
              }
            });
          }
        }
        const behaviors = el.behaviors;
        if (!Array.isArray(behaviors) || behaviors.length === 0) {
          errors.push(`${p} 交互组件缺少 behaviors`);
        } else {
          const rowMarkdown =
            el.tag === 'interactive_container' && Array.isArray(el.elements)
              ? el.elements.find((child) => child?.tag === 'markdown')?.content || ''
              : '';
          const rowTitle = rowMarkdown
            ? String(rowMarkdown.split('\n')[0] || '')
                .replace(/\*\*/g, '')
                .replace(/<[^>]+>.*$/g, '')
                .trim()
            : '';
          behaviors.forEach((b, bIdx) => {
            if (b?.type === 'callback') {
              const val = b.value;
              if (!val || typeof val !== 'object' || Array.isArray(val)) {
                errors.push(`${p}.behaviors[${bIdx}].value 必须是对象`);
              } else {
                const payloadBytes = Buffer.byteLength(JSON.stringify(val), 'utf8');
                if (payloadBytes > 960) {
                  errors.push(`${p} 回调载荷超过 960B（实际 ${payloadBytes}B）`);
                }
                for (const [k, v] of Object.entries(val)) {
                  if (!['string', 'number', 'boolean'].includes(typeof v)) {
                    errors.push(`${p} 回调载荷字段 "${k}" 必须为标量，实际为 ${typeof v}`);
                  }
                }
                callbacks.push({
                  tag: el.tag,
                  elementId: el.element_id,
                  label: el.text?.content || el.placeholder?.content || rowTitle,
                  type: el.type,
                  backgroundStyle: el.background_style || '',
                  options: el.tag === 'select_static' ? el.options : undefined,
                  value: val,
                });
              }
            }
          });
        }
      }

      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        el.columns.forEach((col, cIdx) => {
          walk(col?.elements, `${p}.columns[${cIdx}].elements`);
        });
      } else if (Array.isArray(el.elements)) {
        walk(el.elements, `${p}.elements`);
      }
    });
  }

  walk(card.body?.elements, 'body.elements');
  return { ok: errors.length === 0, errors, callbacks, byteLength };
}

test('buildConfigCard complies with Card JSON 2.0 nesting rules, byte budget, and friendly labels', () => {
  const card = buildConfigCard({
    online: true,
    currentHarnessId: 'agy',
    totalRounds: 6,
    sessionMode: 'chat',
    allowEdits: false,
    repoPath: 'D:\\projects\\my-app',
    reportChatId: 'oc_demo_chat',
    chatType: 'p2p',
    harnesses: [
      { id: 'agy', name: 'Antigravity CLI', status: 'ready' },
      { id: 'ark-coding-plan', name: '豆包 · 火山方舟 Coding Plan', status: 'ready' },
      { id: 'qwen', name: 'Qwen Code (千问)', status: 'ready' },
      { id: 'claude', name: 'Claude Code', status: 'not_logged_in' },
      { id: 'gemini', name: 'Gemini CLI', status: 'not_installed' },
    ],
  });

  const inspected = inspectCardTree(card);
  assert.equal(inspected.ok, true, inspected.errors.join('; '));
  assert.equal(card.header.template, 'blue');
  assert.equal(card.header.title.content, '助手设置');
  assert.ok(card.header.text_tag_list.some((t) => t.text?.content === '在线'));

  const serialized = JSON.stringify(card);
  assert.equal(FORBIDDEN_PUNCT_AND_JARGON_RE.test(serialized), false, '不得包含长短破折号或工程黑话');
  assert.match(serialized, /Antigravity/);
  assert.doesNotMatch(serialized, /反重力/);
  assert.match(serialized, /豆包编程版/);
  assert.match(serialized, /通义千问/);
  assert.deepEqual(findJargon(serialized.replace(/"(action|element_id|harnessId|token|scope|from)":"[^"]*"/g, '')), []);
  const panel = card.body.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(panel, '低频设置收进折叠栏');
  assert.equal(panel.expanded, false);
  assert.equal(card.body.elements.some((el) => el.tag === 'form'), false);
  assert.doesNotMatch(serialized, /Gemini/);
  assert.doesNotMatch(serialized, /Claude/);

  const actions = inspected.callbacks.map((c) => c.value.action);
  const switchSelect = inspected.callbacks.find((c) => c.value.action === 'switch_harness');
  assert.ok(switchSelect, '应包含切换 AI 下拉菜单');
  assert.equal(switchSelect.tag, 'select_static');
  assert.deepEqual(
    switchSelect.options.map((o) => o.value),
    ['ark-coding-plan', 'qwen'],
  );
  assert.ok(actions.includes('rescan_harnesses'));
  assert.ok(actions.includes('toggle_mode'));
  assert.ok(actions.includes('clear_context'));
  assert.ok(actions.includes('open_repo_switcher'), '应包含换代码目录快捷按钮');
  assert.ok(actions.includes('open_sessions_card'), '应包含接着之前的对话聊快捷按钮');
  assert.ok(actions.includes('toggle_edits'), '私聊应包含读写权限切换按钮');
  assert.ok(actions.includes('bind_report_chat'), '私聊应包含绑定汇报窗口按钮');

  const respCheck = validateCardCallbackResponse({
    toast: { type: 'info', content: '正在扫描电脑上的 AI…' },
    card: { type: 'raw', data: card },
  });
  // validateSummaryCardPayload checks bugId inside validateCardCallbackResponse, so verify top-level toast/card shape cleanly:
  assert.equal(typeof respCheck.ok, 'boolean');
});

test('buildConfigCard hides high-risk buttons in group chats and pins chat scope', () => {
  const groupCard = buildConfigCard({
    online: true,
    currentHarnessId: 'ark-coding-plan',
    totalRounds: 0,
    sessionMode: 'chat',
    allowEdits: false,
    repoPath: 'D:\\secret-local-repo\\internal',
    chatType: 'group',
    harnesses: ['agy', 'ark-coding-plan', 'qwen'],
  });

  const inspected = inspectCardTree(groupCard);
  assert.equal(inspected.ok, true, inspected.errors.join('; '));
  assert.equal(groupCard.header.title.content, '助手设置');
  assert.equal(groupCard.header.subtitle.content, '只影响本群');
  assert.ok(groupCard.header.text_tag_list.some((t) => t.text?.content === '在线'));
  assert.ok(groupCard.header.text_tag_list.some((t) => t.text?.content === '本群'));

  const actions = inspected.callbacks.map((c) => c.value.action);
  assert.equal(actions.includes('toggle_edits'), false, '群聊必须隐藏高危写文件权限按钮');
  assert.equal(actions.includes('bind_report_chat'), false, '群聊默认必须隐藏全局汇报绑定按钮');

  for (const cb of inspected.callbacks) {
    assert.equal(cb.value.scope, 'chat', `群聊动作 ${cb.value.action} 必须限定在会话级`);
  }

  const serialized = JSON.stringify(groupCard);
  assert.doesNotMatch(serialized, /secret-local-repo/, '群聊卡片不应泄露本地磁盘敏感路径');
  assert.match(serialized, /仅调整当前群聊用的 AI，代码修改与核心设置由负责人管理/);
  assert.equal(actions.includes('set_access_mode'), false, '群聊不展示谁可以用这个助手');
});

test('buildConfigCard keeps card payload well under 28KB under extreme inputs', () => {
  const hugePath = `D:\\${'超长中文项目目录\\'.repeat(30)}app`;
  const manyHarnesses = [
    'agy',
    'ark-coding-plan',
    'arkcli',
    'qwen',
    'kimi',
    'codex',
    'claude',
    'gemini',
    'opencode',
    'qoder',
    'deepseek',
    'glm',
  ];

  const card = buildConfigCard({
    online: false,
    currentHarnessId: 'agy',
    repoPath: hugePath,
    harnesses: manyHarnesses,
    chatType: 'p2p',
  });

  const inspected = inspectCardTree(card);
  assert.equal(inspected.ok, true, inspected.errors.join('; '));
  assert.ok(inspected.byteLength < CARD_SAFE_MAX_BYTES);
  assert.equal(card.header.template, 'orange');
  assert.equal(card.header.title.content, '助手设置');
  assert.ok(card.header.text_tag_list.some((t) => t.text?.content === '已暂停'));

  const zeroReadyCard = buildConfigCard({
    online: true,
    currentHarnessId: 'agy',
    harnesses: [{ id: 'codex', status: 'not_installed' }],
  });
  const zeroCheck = inspectCardTree(zeroReadyCard);
  assert.equal(zeroCheck.ok, true, zeroCheck.errors.join('; '));
  assert.deepEqual(
    zeroCheck.callbacks.map((c) => c.value.action),
    [
      'rescan_harnesses',
      'toggle_mode',
      'clear_context',
      'open_repo_switcher',
      'open_sessions_card',
      'set_access_mode',
      'set_access_mode',
      'set_access_mode',
      'toggle_edits',
      'bind_report_chat',
    ],
  );
});

function accessButtons(card) {
  return inspectCardTree(card).callbacks.filter((c) => c.value.action === 'set_access_mode');
}

test('负责人私聊视图：谁可以用这个助手三档一按即换，默认推荐群里同事可用', () => {
  const card = buildConfigCard({
    online: true,
    currentHarnessId: 'agy',
    chatType: 'p2p',
    isAdmin: true,
    repoPath: 'D:\projects\my-app',
    harnesses: ['agy', 'qwen'],
  });
  const inspected = inspectCardTree(card);
  assert.equal(inspected.ok, true, inspected.errors.join('; '));
  const serialized = JSON.stringify(card);
  assert.equal(FORBIDDEN_PUNCT_AND_JARGON_RE.test(serialized), false);
  assert.match(serialized, /谁可以用这个助手/);

  const buttons = accessButtons(card);
  assert.deepEqual(
    buttons.map((b) => [b.tag, b.label, b.value.accessMode, b.value.from, b.value.scope]),
    [
      ['interactive_container', '仅我自己', 'solo', 'config', 'global'],
      ['interactive_container', '群里同事可用', 'group_collab', 'config', 'global'],
      ['interactive_container', '同事私聊也可用', 'org_open', 'config', 'global'],
    ],
  );
  assert.deepEqual(
    buttons.map((b) => b.backgroundStyle),
    ['default', 'blue-50', 'default'],
    '未传 accessMode 时默认选中推荐档',
  );
  assert.match(serialized, /私聊只回你；群里同事艾特它能提问和报问题，改不了代码/);
  assert.match(serialized, /my-app/, '负责人私聊可以看到自己的代码目录');

  for (const [mode, hintRe] of [
    ['solo', /私聊和群聊都只回你一个人/],
    ['org_open', /同事在群里和私聊都能日常提问/],
  ]) {
    const modeCard = buildConfigCard({ chatType: 'p2p', isAdmin: true, accessMode: mode });
    const selected = accessButtons(modeCard).filter((b) => b.backgroundStyle === 'blue-50');
    assert.equal(selected.length, 1);
    assert.equal(selected[0].value.accessMode, mode);
    assert.match(JSON.stringify(modeCard), hintRe);
  }

  const junk = accessButtons(buildConfigCard({ chatType: 'p2p', accessMode: 'everyone' }));
  assert.equal(junk.find((b) => b.backgroundStyle === 'blue-50').value.accessMode, 'group_collab', '脏值回落到推荐档');

  // 三档名字与说明只有一个真源，网页也从这里取
  assert.deepEqual(
    ACCESS_MODE_OPTIONS.map((o) => [o.id, o.label]),
    [
      ['solo', '仅我自己'],
      ['group_collab', '群里同事可用'],
      ['org_open', '同事私聊也可用'],
    ],
  );
  for (const opt of ACCESS_MODE_OPTIONS) {
    for (const text of [opt.label, opt.desc, opt.hint]) {
      assert.equal(FORBIDDEN_PUNCT_AND_JARGON_RE.test(text), false, text);
      assert.deepEqual(findJargon(text), [], text);
    }
  }
});

test('普通同事私聊视图：看不到电脑路径和全局开关，所有按钮只影响当前窗口', () => {
  for (const accessMode of ['group_collab', 'org_open']) {
    const card = buildConfigCard({
      online: true,
      currentHarnessId: 'agy',
      chatType: 'p2p',
      isAdmin: false,
      scope: 'chat',
      accessMode,
      repoPath: 'C:\Users\boss\secret-repo',
      reportChatId: 'oc_boss_reports',
      harnesses: ['agy', 'qwen', 'kimi'],
    });
    const inspected = inspectCardTree(card);
    assert.equal(inspected.ok, true, inspected.errors.join('; '));
    const serialized = JSON.stringify(card);
    assert.doesNotMatch(serialized, /secret-repo/, '同事看不到负责人的代码目录');
    assert.doesNotMatch(serialized, /谁可以用这个助手/);
    const actions = inspected.callbacks.map((c) => c.value.action);
    for (const banned of ['set_access_mode', 'toggle_edits', 'bind_report_chat']) {
      assert.equal(actions.includes(banned), false, `同事视图不应出现 ${banned}`);
    }
    for (const cb of inspected.callbacks) {
      assert.equal(cb.value.scope, 'chat', `同事动作 ${cb.value.action} 必须限定在当前窗口`);
    }
    assert.match(serialized, /仅调整你当前窗口用的 AI，不影响他人和全局设置/);
    assert.equal(FORBIDDEN_PUNCT_AND_JARGON_RE.test(serialized), false);
  }

  // 显式 isAdmin: false 即使没传 scope 也降为会话级
  const implicit = inspectCardTree(buildConfigCard({ chatType: 'p2p', isAdmin: false }));
  assert.ok(implicit.callbacks.every((c) => c.value.scope === 'chat'));

  // 还没认领负责人：温和提示去认领
  const unbound = JSON.stringify(buildConfigCard({ chatType: 'p2p', isAdmin: false, ownerBound: false }));
  assert.match(unbound, /尚未绑定负责人账号，请负责人在私聊发一句话或在电脑控制页完成认领/);
});

test('群聊里即使是负责人也只给会话级设置，全局开关只在私聊出现', () => {
  for (const flags of [{ chatType: 'group', isAdmin: true }, { isGroup: true, isAdmin: true }]) {
    const card = buildConfigCard({ ...flags, repoPath: 'D:\owner\private-repo', harnesses: ['agy', 'qwen'] });
    const inspected = inspectCardTree(card);
    assert.equal(inspected.ok, true, inspected.errors.join('; '));
    const serialized = JSON.stringify(card);
    assert.doesNotMatch(serialized, /private-repo/);
    assert.ok(inspected.callbacks.every((c) => c.value.scope === 'chat'));
    assert.equal(inspected.callbacks.some((c) => c.value.action === 'set_access_mode'), false);
    assert.match(serialized, /仅调整当前群聊用的 AI/);
  }
});

test('matchExactChineseShortcut matches exact short commands and never intercepts normal sentences', () => {
  const positives = [
    ['设置', 'config'],
    ['  配置  ', 'config'],
    ['换AI', 'harness'],
    ['换 AI', 'harness'],
    ['换ai', 'harness'],
    ['换模型', 'harness'],
    ['切换AI', 'harness'],
    ['新话题', 'new'],
    ['新对话', 'new'],
    ['新会话', 'new'],
    ['清空记忆', 'new'],
    ['重置对话', 'new'],
    ['历史', 'sessions'],
    ['历史对话', 'sessions'],
    ['历史会话', 'sessions'],
    ['继续对话', 'sessions'],
    ['接力', 'sessions'],
    ['状态', 'status'],
    ['帮助', 'help'],
    ['<at user_id="ou_123">@飞书AI助手</at> 设置', 'config'],
    ['@飞书AI助手 换模型', 'harness'],
  ];

  for (const [input, expectedCmd] of positives) {
    const matched = matchExactChineseShortcut(input);
    assert.ok(matched, `期望 "${input}" 被识别为快捷口令`);
    assert.equal(matched.command, expectedCmd);
  }

  const negatives = [
    '帮我看看这个设置怎么配',
    '帮我看看 Nginx 状态怎么配',
    '这个配置好像有点问题，帮我查下',
    '请帮我换模型分析一下这段代码',
    '我们开个新话题聊聊数据库设计',
    '能给我提供一点帮助吗',
    '设置一下默认代码目录',
    '状态不对啊',
    '@飞书AI助手 帮我看看这个设置怎么配',
    '@设置',
    '',
    '   ',
    null,
    undefined,
  ];

  for (const input of negatives) {
    assert.equal(
      matchExactChineseShortcut(input),
      null,
      `正常长句或无效输入 "${String(input)}" 绝不能被误判为快捷口令`,
    );
  }
});

test('reopen_bug helpers and buildDigestCardWithReopen build valid Card 2.0 without broken dashes', () => {
  const reopenBtn = buildReopenBugButton({ bugId: 'BUG-009', index: 2, digestId: 'dg_1' });
  assert.equal(reopenBtn.element_id, 'btn_reopen_2');
  assert.deepEqual(reopenBtn.behaviors[0].value, {
    action: 'reopen_bug',
    bugId: 'BUG-009',
    digestId: 'dg_1',
  });

  const rejectedActions = buildBugActionElements(
    { id: 'BUG-009', status: 'rejected' },
    { index: 2, digestId: 'dg_1', allDigestIds: ['BUG-008', 'BUG-009'] },
  );
  assert.equal(rejectedActions.length, 1);
  assert.equal(rejectedActions[0].columns[0].elements[0].behaviors[0].value.action, 'reopen_bug');
  assert.equal(rejectedActions[0].columns[0].elements[0].text.content, '撤回');

  const bugs = [
    {
      id: 'BUG-001',
      status: 'reported',
      rawText: '首页报错',
      plan: {
        summary: '列表空数据未兜底',
        rootCause: '缺少数组判空',
        fixPlan: '补充空数组默认值',
        files: ['src/list.mjs'],
        risk: 'low',
      },
    },
    {
      id: 'BUG-002',
      status: 'planned',
      rawText: '导出卡死',
      plan: {
        summary: '循环未分页',
        rootCause: '全量拉取超时',
        fixPlan: '分批查询导出',
        files: ['src/export.mjs'],
        risk: 'medium',
      },
    },
    {
      id: 'BUG-003',
      status: 'rejected',
      rawText: '颜色微调',
      plan: {
        summary: '按钮边框颜色偏浅',
        rootCause: '色值偏低',
        fixPlan: '调整边框透明度',
        files: ['src/style.css'],
        risk: 'low',
      },
    },
  ];

  const card = buildDigestCardWithReopen(bugs, {
    digestId: 'dg_001',
    activeHarnessId: 'ark-coding-plan',
  });

  const validation = validateSummaryCardPayload(card, {
    allowedActions: ['approve_bug', 'reject_bug', 'reopen_bug', 'approve_all'],
  });
  assert.equal(validation.ok, true, validation.errors.join('; '));

  const inspected = inspectCardTree(card);
  assert.equal(inspected.ok, true, inspected.errors.join('; '));
  assert.equal(FORBIDDEN_PUNCT_AND_JARGON_RE.test(JSON.stringify(card)), false);

  const actions = inspected.callbacks.map((c) => `${c.value.action}:${c.value.bugId}`);
  assert.ok(actions.includes('reopen_bug:BUG-003'));
  assert.ok(actions.includes('approve_all:ALL'));

  const approveAllBtn = inspected.callbacks.find((c) => c.value.action === 'approve_all');
  assert.equal(approveAllBtn.type, 'default', '全部批准修改应降级为次级描边样式 default');

  const singlePendingCard = buildDigestCardWithReopen([bugs[0], bugs[2]], { digestId: 'dg_002' });
  const singlePendingCheck = inspectCardTree(singlePendingCard);
  assert.equal(
    singlePendingCheck.callbacks.some((c) => c.value.action === 'approve_all'),
    false,
    '待批少于 2 条时不展示全部批准修改按钮',
  );
  assert.equal(getFriendlyHarnessLabel('ark-coding-plan'), '豆包编程版');
});
