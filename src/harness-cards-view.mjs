import {
  TONE,
  buildButtonGrid,
  buildButtonRow,
  buildCallbackButton,
  buildCallout,
  buildCardV2,
  buildCollapsiblePanel,
  buildFactPanel,
  buildNoteElement,
  buildSection,
  buildSelect,
  buildText,
  cjkSpace,
} from './cards.mjs';
import { getHarnessMeta } from './harnesses/catalog.mjs';
import { HARNESS_LABELS, getHarnessLabel } from './harnesses/labels.mjs';
import {
  EFFORT_LEVELS,
  canonicalizeHarnessId,
  formatSelectionSummary,
  getHarnessModelCatalog,
  normalizeEffort,
  resolveModelExecutionSpec,
} from './harnesses/model-catalog.mjs';
import { redactSensitive } from './logger.mjs';

const CARD_SAFE_MAX_BYTES = 28 * 1024;
const MAX_ACTION_VALUE_BYTES = 960;

const OVERSEAS_REGIONS = new Set(['overseas', 'global', 'international', 'foreign', 'us', 'eu']);

function truncate(text, maxLen = 400) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxLen) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

function normalizeId(raw) {
  return canonicalizeHarnessId(raw);
}

function resolveRegion(entry, meta) {
  const raw = String(entry?.region || entry?.category || entry?.group || '')
    .trim()
    .toLowerCase();
  if (raw) {
    return OVERSEAS_REGIONS.has(raw) ? 'overseas' : 'domestic';
  }
  return meta.region === 'overseas' ? 'overseas' : 'domestic';
}

function resolveStatus(entry) {
  const rawStatus = String(entry?.status || '')
    .trim()
    .toLowerCase();
  if (rawStatus === 'ready' || rawStatus === 'available' || rawStatus === 'ok') {
    return 'ready';
  }
  if (rawStatus === 'quota_exhausted' || rawStatus === 'rate_limited') {
    return 'quota_exhausted';
  }
  if (
    rawStatus === 'not_logged_in' ||
    rawStatus === 'unauthenticated' ||
    rawStatus === 'needs_login' ||
    rawStatus === 'needs_auth'
  ) {
    return 'not_logged_in';
  }
  if (rawStatus === 'not_installed' || rawStatus === 'missing' || rawStatus === 'unavailable') {
    return 'not_installed';
  }

  if (entry?.ready === true) return 'ready';
  if (entry?.installed === false) return 'not_installed';
  if (entry?.loggedIn === true || entry?.authenticated === true) return 'ready';
  if (entry?.installed === true && (entry?.ready === false || entry?.loggedIn === false || entry?.authenticated === false)) {
    return 'not_logged_in';
  }
  return 'not_installed';
}

export function normalizeHarnessEntry(rawEntry) {
  if (typeof rawEntry === 'string') {
    const meta = getHarnessMeta(rawEntry);
    return {
      id: meta.id,
      name: meta.name,
      shortName: meta.shortName,
      region: meta.region,
      status: 'ready',
      model: '',
      availableModels: [],
      loginHint: meta.loginHint,
      note: '',
    };
  }

  const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
  const id = normalizeId(entry.id || entry.harnessId || '');
  const meta = getHarnessMeta(id);
  const name = String(entry.name || entry.displayName || entry.label || meta.name).trim();
  // 已知 id 一律用词典名；自定义 API / 未知 id 优先保留用户起的中文 label/displayName/name，不退化成裸 id。
  const customDisplay = String(entry.shortName || entry.label || entry.displayName || entry.name || '').trim();
  const shortName = HARNESS_LABELS[id] || customDisplay || meta.shortName;
  const status = resolveStatus(entry);
  const loginHint = String(
    entry.loginHint ||
      entry.authHint ||
      entry.loginCommand ||
      (status === 'not_logged_in' && entry.reason ? entry.reason : '') ||
      meta.loginHint,
  ).trim();
  const rawModels = entry.availableModels ?? entry.models;
  const availableModels = Array.isArray(rawModels)
    ? rawModels.map((m) => String(m || '').trim()).filter(Boolean)
    : Array.isArray(entry.arkCodingPlan?.models)
      ? entry.arkCodingPlan.models.map((m) => String(m || '').trim()).filter(Boolean)
      : [];

  return {
    id: id || meta.id,
    name: truncate(name, 40),
    shortName: truncate(shortName, 24),
    region: resolveRegion(entry, meta),
    status,
    model: truncate(String(entry.model || entry.defaultModel || '').trim(), 48),
    availableModels,
    loginHint: truncate(loginHint, 100),
    note: truncate(String(entry.note || entry.description || '').trim(), 80),
  };
}

function sanitizeFlatScalarValue(rawValue) {
  const flat = {};
  for (const [key, val] of Object.entries(rawValue || {})) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      flat[key] = typeof val === 'string' ? val.trim() : val;
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(flat), 'utf8');
  if (bytes > MAX_ACTION_VALUE_BYTES) {
    throw new Error(`飞书卡片按钮回调载荷超过 ${MAX_ACTION_VALUE_BYTES} 字节上限（当前 ${bytes} 字节）`);
  }
  return flat;
}

function createElementIdGenerator() {
  const used = new Set();
  let seq = 0;
  return function nextId(prefix = 'btn') {
    const cleanPrefix = String(prefix || 'btn')
      .replace(/[^a-zA-Z0-9_]/g, '_')
      .replace(/^[^a-zA-Z]+/, 'b')
      .slice(0, 12);
    let candidate = '';
    do {
      seq += 1;
      candidate = `${cleanPrefix}_${seq}`.slice(0, 20);
    } while (used.has(candidate));
    used.add(candidate);
    return candidate;
  };
}

export function getDiscoveredModelsForHarness(normalizedList, harnessId) {
  const match = normalizedList.find((item) => item.id === harnessId);
  if (match?.availableModels?.length > 0) return match.availableModels;
  return null;
}

/** 卡片最底部的排查入口：找不到自己装的 AI 时，一按就进排查，也告诉他可以直接发消息问。 */
export const DIAGNOSE_BUTTON_LABEL = '没看到你装的 AI？点此排查';
export const DIAGNOSE_HINT = '也可以直接发消息问，比如：为什么检测不到 Cursor';

function buildDiagnoseElements() {
  return [
    buildButtonRow([
      buildCallbackButton({
        elementId: 'ai_diagnose',
        label: DIAGNOSE_BUTTON_LABEL,
        type: 'text',
        value: sanitizeFlatScalarValue({ action: 'diagnose_harnesses' }),
      }),
    ]),
    buildNoteElement(DIAGNOSE_HINT),
  ];
}

function describeMemory(totalRounds) {
  return totalRounds > 0 ? `记着前面 ${totalRounds} 轮，换哪个都能接着聊` : '换好后直接发消息就能聊';
}

function describeUnavailable(notLoggedIn, quotaExhausted) {
  const total = notLoggedIn.length + quotaExhausted.length;
  if (total === 0) return null;
  const title =
    quotaExhausted.length === 0
      ? `还有 ${total} 个 AI 登录账号后可用`
      : notLoggedIn.length === 0
        ? `${total} 个 AI 今天额度用完了`
        : `还有 ${total} 个 AI 暂时用不了`;
  const lines = [
    ...notLoggedIn.map((h) => `**${h.shortName}**　<font color='grey'>${h.loginHint}</font>`),
    ...quotaExhausted.map((h) => `**${h.shortName}**　<font color='grey'>今天的额度用完了，恢复后会自动回到上面</font>`),
  ];
  return { title, content: lines.join('\n') };
}

/** 模型下拉的选项值：普通模型直接用 id；「跟随默认」的 id 是空串，用一小段 JSON 回传，后端会原样解开。 */
function modelOptionValue(optId) {
  return optId ? optId : JSON.stringify({ model: '' });
}

/**
 * 飞书 Card JSON 2.0：切换回答用的 AI（纯视图，归属 DP6）。
 */
export function buildHarnessSelectorCard({
  harnesses = [],
  currentHarnessId = '',
  currentModel = undefined,
  currentEffort = undefined,
  chatStats = {},
  modelOptions = null,
} = {}) {
  const normalizedList = (Array.isArray(harnesses) ? harnesses : []).map((entry) => normalizeHarnessEntry(entry));
  const readyItems = normalizedList.filter((h) => h.status === 'ready');
  const notLoggedIn = normalizedList.filter((h) => h.status === 'not_logged_in');
  const quotaExhausted = normalizedList.filter((h) => h.status === 'quota_exhausted');

  const currentId =
    normalizeId(currentHarnessId || chatStats?.activeHarnessId || readyItems[0]?.id || 'agy') || 'agy';
  const currentEntry = normalizedList.find((h) => h.id === currentId) || getHarnessMeta(currentId);
  const currentName = currentEntry.shortName || getHarnessLabel(currentId);

  const rawModel =
    currentModel !== undefined ? String(currentModel || '').trim() : String(chatStats?.activeModel ?? '').trim();
  const rawEffort =
    currentEffort !== undefined ? normalizeEffort(currentEffort) : normalizeEffort(chatStats?.activeEffort ?? '');

  const discoveredModels = getDiscoveredModelsForHarness(normalizedList, currentId);
  const executionSpec = resolveModelExecutionSpec(currentId, {
    model: rawModel,
    effort: rawEffort,
    discoveredModels,
  });
  const currentCombo = formatSelectionSummary({
    harnessId: currentId,
    harnessName: currentName,
    model: rawModel,
    effort: rawEffort,
    discoveredModels,
  });

  const totalRounds = Math.max(
    0,
    Number(chatStats?.totalRounds ?? chatStats?.turnsCount ?? chatStats?.roundCount ?? 0) || 0,
  );

  const catalog = getHarnessModelCatalog(currentId, { discoveredModels });
  const selectableModels = Array.isArray(modelOptions) && modelOptions.length > 0 ? modelOptions : catalog.models;
  // 一个能用的 AI 都没有时，模型和档位按了也没用，干脆不画。
  const hasReady = readyItems.length > 0;
  const showModels = hasReady && catalog.supportsModel !== false && selectableModels.length > 1;
  const showEffort = hasReady && Boolean(executionSpec.supportsEffort);
  const selectedFamilyLower = String(executionSpec.familyId || '').toLowerCase();
  const activeEffortId = executionSpec.effectiveEffort || rawEffort;
  const supportedEffortIds =
    Array.isArray(catalog.effortLevels) && catalog.effortLevels.length > 0
      ? catalog.effortLevels
      : EFFORT_LEVELS.map((lvl) => lvl.id);
  const effortChoices = EFFORT_LEVELS.filter((lvl) => supportedEffortIds.includes(lvl.id));
  const unavailable = describeUnavailable(notLoggedIn, quotaExhausted);
  const otherReady = readyItems.filter((h) => h.id !== currentId);

  const nextElementId = createElementIdGenerator();
  const elements = [];

  if (hasReady) {
    elements.push(
      buildFactPanel([
        ['回答的 AI', `**${currentName}**`],
        ['模型', executionSpec.modelLabel || '默认模型'],
        [
          '思考深度',
          executionSpec.supportsEffort
            ? EFFORT_LEVELS.find((lvl) => lvl.id === activeEffortId)?.label || '跟随默认'
            : '',
        ],
        ['记忆', describeMemory(totalRounds)],
      ]),
    );
    if (executionSpec.effortDegraded && rawEffort) {
      elements.push(
        buildCallout(
          cjkSpace(`${executionSpec.modelLabel}最高支持${executionSpec.effortLabel}，已自动按${executionSpec.effortLabel}回答。`),
          { tone: 'orange' },
        ),
      );
    }

    if (otherReady.length > 0) {
      elements.push(
        buildSection(
          '换 AI',
          [
            buildSelect({
              elementId: nextElementId('sel_ai'),
              placeholder: `换成别的 AI（${otherReady.length} 个可选）`,
              options: otherReady.map((h) => ({ label: h.shortName, value: h.id })),
              value: sanitizeFlatScalarValue({ action: 'switch_harness' }),
            }),
          ],
          { spacing: '6px' },
        ),
      );
    }

    if (showModels) {
      const modelSelectOptions = selectableModels.map((opt) => {
        const optId = String(opt.id || '').trim();
        return { label: opt.label || optId || '跟随默认', value: modelOptionValue(optId) };
      });
      const selectedOpt = selectableModels.find((opt) => String(opt.id || '').trim().toLowerCase() === selectedFamilyLower);
      elements.push(
        buildSection(
          '模型',
          [
            buildSelect({
              elementId: nextElementId('sel_model'),
              placeholder: cjkSpace(`选${currentName}用的模型`),
              options: modelSelectOptions,
              initialOption: selectedOpt ? modelOptionValue(String(selectedOpt.id || '').trim()) : '',
              value: sanitizeFlatScalarValue({ action: 'switch_model', harnessId: currentId }),
            }),
          ],
          { spacing: '6px' },
        ),
      );
    }

    if (showEffort && effortChoices.length > 0) {
      const effortButtons = effortChoices.map((lvl) => {
        const isSelected = activeEffortId === lvl.id;
        return buildCallbackButton({
          elementId: nextElementId(`eff_${lvl.id}`),
          label: isSelected ? `✓ ${lvl.label}` : lvl.label,
          type: isSelected ? 'primary_filled' : 'default',
          value: sanitizeFlatScalarValue({ action: 'switch_effort', harnessId: currentId, effort: lvl.id }),
        });
      });
      elements.push(
        buildSection('思考深度', buildButtonGrid(effortButtons, { columns: effortButtons.length === 3 ? 3 : 2 })),
      );
    }
  } else {
    elements.push(
      buildText('电脑上还没有登录好的 AI。先在电脑上打开并登录任意一个，再发「换AI」刷新：'),
      buildFactPanel(
        [
          ['国内直连', '通义千问、Kimi、豆包编程版'],
          ['海外', 'Antigravity、Codex、Claude'],
        ],
        { labelWidth: '64px' },
      ),
    );
  }

  if (unavailable) {
    elements.push(
      buildCollapsiblePanel({
        elementId: 'ai_unready_panel',
        title: unavailable.title,
        elements: [{ tag: 'markdown', content: unavailable.content }],
      }),
    );
  }

  elements.push(...buildDiagnoseElements());

  const card = buildCardV2({
    template: hasReady ? TONE.control : TONE.attention,
    title: hasReady ? '换个 AI 回答' : '电脑上还没有能直接用的 AI',
    subtitle: hasReady ? '换完立刻生效，前面的聊天不会丢' : '登录任意一个 AI 后就能开始',
    summary: cjkSpace(`正在用${currentCombo}`),
    tags: hasReady ? [{ text: `${readyItems.length} 个可用`, color: 'blue' }] : [{ text: '需要登录', color: 'orange' }],
    elements,
  });

  if (Buffer.byteLength(JSON.stringify(card), 'utf8') > CARD_SAFE_MAX_BYTES && unavailable) {
    // 极端情况下只收短「暂时用不了」那一栏，能直接用的 AI 一个不少。
    const panel = card.body.elements.find((el) => el.element_id === 'ai_unready_panel');
    if (panel) {
      panel.elements = [
        {
          tag: 'markdown',
          content: truncate(unavailable.content, 1200),
        },
      ];
    }
  }
  return card;
}

/** 提示里用的组合名：内置 AI 走词典，自定义接入优先保留用户命名的中文名称。 */
export function describeSelection(selection, discoveredModels, normalizedHarnesses = []) {
  const targetId = normalizeId(selection.harnessId);
  const matched = (Array.isArray(normalizedHarnesses) ? normalizedHarnesses : []).find((h) => h.id === targetId);
  return formatSelectionSummary({
    harnessId: selection.harnessId,
    harnessName: matched?.shortName || getHarnessLabel(selection.harnessId),
    model: selection.activeModel,
    effort: selection.activeEffort,
    discoveredModels,
  });
}

/**
 * 飞书 Card JSON 2.0：某个 AI 额度用满时，一键换个 AI 把刚才的问题答完（纯视图，归属 DP6）。
 */
export function buildQuotaFallbackCard({
  failedHarnessId = '',
  errorSummary = '',
  readyAlternatives = [],
  pendingPromptId = '',
} = {}) {
  const failedId = normalizeId(failedHarnessId);
  const failedMeta = getHarnessMeta(failedId);
  const failedName = failedMeta.shortName;
  const cleanPromptId = String(pendingPromptId || '').trim().slice(0, 64);
  const safeErr = truncate(
    redactSensitive(String(errorSummary || '额度或调用频率到上限了，暂时无法继续回答')),
    360,
  );

  const seenIds = new Set();
  const alternatives = (Array.isArray(readyAlternatives) ? readyAlternatives : [])
    .map((entry) => normalizeHarnessEntry(entry))
    .filter((entry) => {
      if (!entry.id || entry.id === failedId || seenIds.has(entry.id)) return false;
      if (entry.status !== 'ready') return false;
      seenIds.add(entry.id);
      return true;
    });

  const retryValue = (harnessId) => {
    const value = {
      action: 'switch_and_retry',
      harnessId,
      failedHarnessId: failedMeta.id,
    };
    if (cleanPromptId) value.pendingPromptId = cleanPromptId;
    return sanitizeFlatScalarValue(value);
  };

  const nextElementId = createElementIdGenerator();
  const elements = [
    buildText(
      alternatives.length > 0
        ? '刚才那句话和前面的聊天都还在。挑一个 AI，它会带着前文把刚才的问题答完。'
        : '刚才那句话和前面的聊天都还在。电脑上暂时没有别的已登录 AI，可以等额度恢复后再发一次，或在电脑上登录通义千问、Kimi、Codex 中的任意一个，再发「换AI」换过去。',
    ),
  ];

  if (alternatives.length > 0) {
    // 候选不多时并排按钮，最多两行；更多的统一进下拉，几十个也完整列出。
    const inlineCount = alternatives.length <= 4 ? alternatives.length : 3;
    const inline = alternatives.slice(0, inlineCount);
    const rest = alternatives.slice(inlineCount);
    const buttons = inline.map((alt, idx) =>
      buildCallbackButton({
        elementId: nextElementId(`rt_${alt.id}`),
        label: cjkSpace(`换${alt.shortName}接着答`),
        type: idx === 0 ? 'primary_filled' : 'default',
        value: retryValue(alt.id),
      }),
    );
    const controls = [...buildButtonGrid(buttons)];
    if (rest.length > 0) {
      controls.push(
        buildSelect({
          elementId: nextElementId('rt_more'),
          placeholder: `或从另外 ${rest.length} 个 AI 里挑`,
          options: rest.map((alt) => ({ label: alt.shortName, value: alt.id })),
          value: sanitizeFlatScalarValue({
            action: 'switch_and_retry',
            failedHarnessId: failedMeta.id,
            ...(cleanPromptId ? { pendingPromptId: cleanPromptId } : {}),
          }),
        }),
      );
    }
    elements.push(buildSection('换个 AI 接着答', controls));
  }

  elements.push(
    buildCollapsiblePanel({
      elementId: 'quota_err_panel',
      title: '看看具体原因',
      elements: [buildNoteElement(safeErr)],
    }),
  );

  return buildCardV2({
    template: alternatives.length > 0 ? TONE.attention : TONE.danger,
    title: cjkSpace(`${failedName}额度用完了`),
    subtitle: alternatives.length > 0 ? `还有 ${alternatives.length} 个 AI 能接着答` : '暂时没有别的 AI 可换',
    tags: [{ text: '额度已满', color: alternatives.length > 0 ? 'orange' : 'red' }],
    elements,
  });
}
