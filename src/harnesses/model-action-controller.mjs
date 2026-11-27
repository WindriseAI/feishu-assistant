import { cjkSpace } from '../cards.mjs';
import {
  buildHarnessSelectorCard,
  describeSelection,
  getDiscoveredModelsForHarness,
  normalizeHarnessEntry,
} from '../harness-cards-view.mjs';
import { redactSensitive } from '../logger.mjs';
import { canonicalizeHarnessId, isValidEffortInput } from './model-catalog.mjs';

function unwrapModelOption(raw) {
  if (raw === undefined || raw === null) return '';
  const str = String(raw).trim();
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'model' in parsed) {
        return String(parsed.model ?? '').trim();
      }
    } catch {
      // fall through
    }
  }
  return str;
}

/**
 * 统一处理飞书模型控制台卡片回调（switch_harness / switch_model / switch_effort），
 * 归属 DP7 控制器层，单向依赖 DP6 纯视图（harness-cards-view.mjs）与 DP3 模型目录。
 */
export function handleModelCardAction({
  action = '',
  value = {},
  option = '',
  chatId = '',
  ledger = null,
  harnesses = [],
  activeRepoPath = '',
  onSwitchHarness = null,
} = {}) {
  const payload = value && typeof value === 'object' ? { ...value } : {};
  const resolvedAction = String(action || payload.action || '').trim().toLowerCase();
  if (resolvedAction === 'switch_harness' && !payload.harnessId && option) {
    payload.harnessId = String(option).trim();
  } else if (resolvedAction === 'switch_model' && payload.model === undefined && option !== undefined && option !== '') {
    payload.model = unwrapModelOption(option);
  } else if (resolvedAction === 'switch_model' && typeof payload.model === 'string') {
    payload.model = unwrapModelOption(payload.model);
  } else if (resolvedAction === 'switch_effort' && !payload.effort && option) {
    payload.effort = String(option).trim();
  }

  if (!['switch_harness', 'switch_model', 'switch_effort'].includes(resolvedAction)) {
    return { handled: false };
  }

  if (!ledger) {
    return {
      handled: true,
      ok: false,
      action: resolvedAction,
      response: {
        toast: { type: 'error', content: '聊天记录还没准备好，稍后再点一次' },
      },
    };
  }

  const targetChatId = String(chatId || payload.chatId || 'default').trim() || 'default';
  const normalizedHarnesses = (Array.isArray(harnesses) ? harnesses : []).map((h) =>
    normalizeHarnessEntry(h),
  );

  const rebuildCardResponse = (toastType, toastContent, selection) => {
    const stats = ledger.getChatStats(targetChatId);
    const updatedCard = buildHarnessSelectorCard({
      harnesses,
      currentHarnessId: selection.harnessId,
      currentModel: selection.activeModel,
      currentEffort: selection.activeEffort,
      chatStats: {
        ...stats,
        activeRepoPath: activeRepoPath || stats.activeRepoPath,
      },
    });
    return {
      handled: true,
      ok: true,
      action: resolvedAction,
      selection,
      stats,
      response: {
        toast: { type: toastType, content: toastContent },
        card: { type: 'raw', data: updatedCard },
      },
    };
  };

  if (resolvedAction === 'switch_harness') {
    const targetHarnessId = canonicalizeHarnessId(payload.harnessId || '');
    if (!targetHarnessId) {
      return {
        handled: true,
        ok: false,
        action: resolvedAction,
        response: {
          toast: { type: 'warning', content: '没有选中要换的 AI' },
        },
      };
    }

    const found = normalizedHarnesses.find((h) => h.id === targetHarnessId);
    if (found && found.status !== 'ready') {
      return {
        handled: true,
        ok: false,
        action: resolvedAction,
        response: {
          toast: {
            type: 'warning',
            content: cjkSpace(`${found.shortName}还没登录：`) + found.loginHint,
          },
        },
      };
    }

    const discoveredModels = getDiscoveredModelsForHarness(normalizedHarnesses, targetHarnessId);
    ledger.setActiveHarness(targetChatId, targetHarnessId, { discoveredModels });
    if (typeof onSwitchHarness === 'function') {
      onSwitchHarness(targetHarnessId, targetChatId);
    }

    const selection = ledger.getEffectiveSelection(targetChatId, { discoveredModels });
    const stats = ledger.getChatStats(targetChatId);
    return rebuildCardResponse(
      'success',
      stats.totalRounds > 0
        ? cjkSpace(`已换成${describeSelection(selection, discoveredModels, normalizedHarnesses)}，前面 ${stats.totalRounds} 轮聊天接着用`)
        : cjkSpace(`已换成${describeSelection(selection, discoveredModels, normalizedHarnesses)}`),
      selection,
    );
  }

  if (resolvedAction === 'switch_model') {
    const ctx = ledger.getChatContext(targetChatId);
    const requestedHarness = canonicalizeHarnessId(payload.harnessId || ctx.activeHarnessId || 'agy');
    if (requestedHarness && requestedHarness !== canonicalizeHarnessId(ctx.activeHarnessId)) {
      const found = normalizedHarnesses.find((h) => h.id === requestedHarness);
      if (found && found.status !== 'ready') {
        return {
          handled: true,
          ok: false,
          action: resolvedAction,
          response: {
            toast: {
              type: 'warning',
              content: cjkSpace(`${found.shortName}还没登录，暂时换不了它的模型`),
            },
          },
        };
      }
      ledger.setActiveHarness(targetChatId, requestedHarness, {
        discoveredModels: getDiscoveredModelsForHarness(normalizedHarnesses, requestedHarness),
      });
      if (typeof onSwitchHarness === 'function') {
        onSwitchHarness(requestedHarness, targetChatId);
      }
    }

    const activeHarnessId = canonicalizeHarnessId(ledger.getChatContext(targetChatId).activeHarnessId || 'agy');
    const discoveredModels = getDiscoveredModelsForHarness(normalizedHarnesses, activeHarnessId);
    try {
      ledger.setActiveModel(targetChatId, String(payload.model ?? ''), {
        harnessId: activeHarnessId,
        discoveredModels,
      });
    } catch (err) {
      return {
        handled: true,
        ok: false,
        action: resolvedAction,
        response: {
          toast: { type: 'warning', content: redactSensitive(err?.message || '模型名称无效') },
        },
      };
    }

    const selection = ledger.getEffectiveSelection(targetChatId, { discoveredModels });
    const degradeNote = selection.effortDegraded
      ? `（这个模型最高支持${selection.effortLabel}）`
      : '';
    return rebuildCardResponse(
      'success',
      cjkSpace(`已换成${describeSelection(selection, discoveredModels, normalizedHarnesses)}`) + degradeNote,
      selection,
    );
  }

  // resolvedAction === 'switch_effort'
  const rawEffort = String(payload.effort ?? '').trim();
  if (!isValidEffortInput(rawEffort)) {
    return {
      handled: true,
      ok: false,
      action: resolvedAction,
      response: {
        toast: { type: 'warning', content: `不支持的思考档位：${rawEffort}` },
      },
    };
  }

  ledger.setActiveEffort(targetChatId, rawEffort);
  const activeHarnessId = canonicalizeHarnessId(ledger.getChatContext(targetChatId).activeHarnessId || 'agy');
  const discoveredModels = getDiscoveredModelsForHarness(normalizedHarnesses, activeHarnessId);
  const selection = ledger.getEffectiveSelection(targetChatId, { discoveredModels });

  let toastText = cjkSpace(`已换成${describeSelection(selection, discoveredModels, normalizedHarnesses)}`);
  if (selection.effortDegraded) {
    toastText = cjkSpace(`已换成${describeSelection(selection, discoveredModels, normalizedHarnesses)}`) + `（这个模型最高支持${selection.effortLabel}，已自动温和降级）`;
  } else if (!selection.supportsEffort) {
    toastText = `已记下${selection.effortLabel}，换到 Antigravity、Codex 或 Claude 时生效`;
  }

  return rebuildCardResponse('success', toastText, selection);
}
