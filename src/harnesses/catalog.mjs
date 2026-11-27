import { UNKNOWN_AI_LABEL, getHarnessLabel } from './labels.mjs';
import { canonicalizeHarnessId } from './model-catalog.mjs';

function catalogEntry(id, region, loginHint, fallbackName = '') {
  const label = getHarnessLabel(id, fallbackName);
  return Object.freeze({ id, name: label, shortName: label, region, loginHint });
}

/**
 * 本机 AI 目录真源（DP3）：显示名一律来自 labels.mjs，loginHint 只写一句「去哪儿做什么」。
 * region 字段仅为兼容旧调用保留，卡片已不再按国内外分组。
 */
export const HARNESS_CATALOG = Object.freeze({
  agy: catalogEntry('agy', 'overseas', '在电脑上打开 Antigravity，登录账号'),
  codex: catalogEntry('codex', 'overseas', '装好就能用，登录账号即可对话'),
  claude: catalogEntry('claude', 'overseas', '装好就能用，登录账号即可对话'),
  gemini: catalogEntry('gemini', 'overseas', '装好就能用，用 Google 账号登录即可对话'),
  copilot: catalogEntry('copilot', 'overseas', '装好就能用，登录 GitHub 账号即可对话', 'Copilot'),
  cursor: catalogEntry('cursor', 'overseas', '在电脑上打开 Cursor，登录账号', 'Cursor'),
  opencode: catalogEntry('opencode', 'domestic', '装好就能用，登录模型账号即可对话'),
  arkcli: catalogEntry('arkcli', 'domestic', '装好就能用，登录火山方舟账号即可对话'),
  'ark-coding-plan': catalogEntry('ark-coding-plan', 'domestic', '装好就能用，登录火山方舟账号并开通编程套餐'),
  qwen: catalogEntry('qwen', 'domestic', '装好就能用，用阿里云账号登录即可对话'),
  kimi: catalogEntry('kimi', 'domestic', '装好就能用，登录 Kimi 账号即可对话'),
  qoder: catalogEntry('qoder', 'domestic', '装好就能用，登录 Qoder 账号即可对话'),
  omp: catalogEntry('omp', 'domestic', '装好就能用，登录并选好模型即可对话'),
  custom: catalogEntry('custom', 'domestic', '在本地设置里选好自定义 AI 怎么启动'),
  deepseek: catalogEntry('deepseek', 'domestic', '装好就能用，登录 DeepSeek 账号即可对话', 'DeepSeek'),
  glm: catalogEntry('glm', 'domestic', '装好就能用，登录智谱 GLM 账号即可对话', '智谱 GLM'),
  minimax: catalogEntry('minimax', 'domestic', '装好就能用，登录 MiniMax 账号即可对话', 'MiniMax'),
  doubao: catalogEntry('doubao', 'domestic', '装好就能用，登录豆包账号即可对话', '豆包'),
  trae: catalogEntry('trae', 'domestic', '在电脑上打开 Trae，登录账号', 'Trae'),
  aider: catalogEntry('aider', 'domestic', '装好就能用，配好模型账号即可对话', 'Aider'),
  cline: catalogEntry('cline', 'domestic', '装好就能用，登录 Cline 账号即可对话', 'Cline'),
});

export function getHarnessMeta(harnessId) {
  const id = canonicalizeHarnessId(harnessId);
  const preset = HARNESS_CATALOG[id];
  if (preset) return { ...preset };
  const label = id ? getHarnessLabel(id) : UNKNOWN_AI_LABEL;
  return {
    id: id || 'unknown',
    name: label,
    shortName: label,
    region: 'domestic',
    loginHint: id ? `在电脑上完成 ${label} 的登录` : '在电脑上登录这个 AI',
  };
}

export const DEFAULT_HARNESS_PRIORITY = Object.freeze([
  'agy',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'ark-coding-plan',
  'arkcli',
  'qwen',
  'kimi',
  'qoder',
  'trae',
  'cursor-agent',
]);

function canonicalizeDefaultHarnessId(rawId) {
  const cleaned = String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return '';
  if (cleaned === 'doubao-ark') return 'ark-coding-plan';
  return canonicalizeHarnessId(cleaned) || cleaned;
}

export function pickDefaultHarnessId(harnesses = [], configuredDefault = '') {
  const list = Array.isArray(harnesses) ? harnesses : [];
  const canonicalRequested = canonicalizeDefaultHarnessId(configuredDefault);

  if (canonicalRequested) {
    const matched = list.find((h) => canonicalizeDefaultHarnessId(h?.id) === canonicalRequested);
    if (matched?.ready === true) {
      return matched.id;
    }
  }

  for (const preferredId of DEFAULT_HARNESS_PRIORITY) {
    const matched = list.find(
      (h) => h && h.ready === true && canonicalizeDefaultHarnessId(h.id) === preferredId,
    );
    if (matched?.id) {
      return matched.id;
    }
  }

  const firstReady = list.find((h) => h && h.ready === true);
  if (firstReady?.id) {
    return firstReady.id;
  }

  return canonicalRequested || 'agy';
}
