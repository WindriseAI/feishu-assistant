import { spawn } from 'node:child_process';
import { redactSensitive } from '../logger.mjs';
import { getHarnessLabel } from './labels.mjs';

export const DEFAULT_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

export const EFFORT_LEVELS = Object.freeze([
  Object.freeze({ id: 'low', label: '低·秒回', shortLabel: '低思考', cliValue: 'low', rank: 1 }),
  Object.freeze({ id: 'medium', label: '中·均衡', shortLabel: '中思考', cliValue: 'medium', rank: 2 }),
  Object.freeze({ id: 'high', label: '高·深度', shortLabel: '高思考', cliValue: 'high', rank: 3 }),
  Object.freeze({ id: 'xhigh', label: '极高·攻坚', shortLabel: '极高思考', cliValue: 'xhigh', rank: 4 }),
]);

const EFFORT_BY_ID = new Map(EFFORT_LEVELS.map((item) => [item.id, item]));
const EFFORT_ORDER = Object.freeze(['low', 'medium', 'high', 'xhigh']);

/**
 * Fallback model slugs matching verified local `agy models` output.
 */
export const AGY_FALLBACK_SLUGS = Object.freeze([
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-argon-low',
  'gemini-4-argon-medium',
  'gemini-4-argon-high',
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-high',
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'gpt-oss-120b-medium',
]);

const AGY_FAMILY_DISPLAY_NAMES = Object.freeze({
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6',
  'gpt-oss-120b': 'GPT-OSS 120B',
});

export const HARNESS_SHORT_NAMES = Object.freeze({
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
  pi: 'Pi',
  omp: 'OMP',
  hermes: 'Hermes',
  grok: 'Grok',
  'cursor-agent': 'Cursor',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  aider: 'Aider',
  goose: 'Goose',
  cline: 'Cline',
  roo: 'Roo Code',
  kilocode: 'Kilo Code',
  kilo: 'Kilo Code',
  openhands: 'OpenHands',
  auggie: 'Augment',
  droid: 'Factory Droid',
  amp: 'Amp',
  crush: 'Crush',
  cn: 'Continue',
  vibe: 'Mistral Vibe',
  kiro: 'Kiro',
  'kiro-cli': 'Kiro',
  junie: 'JetBrains Junie',
  jules: 'Google Jules',
  devin: 'Devin',
  rovodev: 'Rovo Dev',
  acli: 'Rovo Dev',
  autohand: 'Autohand',
  codebuff: 'Codebuff',
  letta: 'Letta',
  plandex: 'Plandex',
  openclaw: 'OpenClaw',
  opencode: 'OpenCode',
  qoder: 'Qoder',
  qodercli: 'Qoder',
  arkcli: '豆包 (火山方舟)',
  'ark-coding-plan': '豆包编程版',
  qwen: '通义千问',
  kimi: 'Kimi',
  codebuddy: '腾讯 CodeBuddy',
  cbc: '腾讯 CodeBuddy',
  workbuddy: '腾讯 WorkBuddy',
  iflow: '阿里心流',
  bl: '阿里云百炼',
  trae: 'Trae',
  'trae-agent': 'Trae',
  'trae-cli': 'Trae',
  zcode: '智谱 ZCode',
  glm: '智谱 GLM',
  mimo: '小米 MiMo',
  mimocode: '小米 MiMo',
  'minimax-code': 'MiniMax 编程版',
  mmx: 'MiniMax 编程版',
  mcode: 'MiniMax 编程版',
  deepseek: 'DeepSeek',
  'deepseek-cli': 'DeepSeek',
  codearts: '华为云码道',
  comate: '百度文心快码',
  comatecli: '百度文心快码',
  siliconflow: '硅基流动',
  dashscope: '通义百炼',
  moonshot: '月之暗面',
  minimax: 'MiniMax',
  hunyuan: '腾讯混元',
  stepfun: '阶跃星辰',
  openrouter: 'OpenRouter',
  ollama: 'Ollama 本地模型',
  lmstudio: 'LM Studio 本地模型',
  custom: '自定义 AI',
});

const NO_EFFORT_CAPS = Object.freeze({
  supportsModel: true,
  supportsEffort: false,
  effortLevels: Object.freeze([]),
  supportsModelChangeOnResume: false,
});

const THREE_EFFORT_CAPS = Object.freeze({
  supportsModel: true,
  supportsEffort: true,
  effortLevels: Object.freeze(['low', 'medium', 'high']),
  supportsModelChangeOnResume: false,
});

const FOUR_EFFORT_CAPS = Object.freeze({
  supportsModel: true,
  supportsEffort: true,
  effortLevels: Object.freeze(['low', 'medium', 'high', 'xhigh']),
  supportsModelChangeOnResume: false,
});

export const HARNESS_MODEL_CAPABILITIES = Object.freeze({
  agy: FOUR_EFFORT_CAPS,
  codex: FOUR_EFFORT_CAPS,
  claude: THREE_EFFORT_CAPS,
  gemini: NO_EFFORT_CAPS,
  pi: NO_EFFORT_CAPS,
  omp: THREE_EFFORT_CAPS,
  hermes: NO_EFFORT_CAPS,
  grok: THREE_EFFORT_CAPS,
  'cursor-agent': NO_EFFORT_CAPS,
  copilot: NO_EFFORT_CAPS,
  aider: THREE_EFFORT_CAPS,
  goose: NO_EFFORT_CAPS,
  cline: FOUR_EFFORT_CAPS,
  roo: FOUR_EFFORT_CAPS,
  kilocode: NO_EFFORT_CAPS,
  openhands: NO_EFFORT_CAPS,
  auggie: THREE_EFFORT_CAPS,
  droid: THREE_EFFORT_CAPS,
  amp: NO_EFFORT_CAPS,
  crush: THREE_EFFORT_CAPS,
  cn: NO_EFFORT_CAPS,
  vibe: NO_EFFORT_CAPS,
  kiro: FOUR_EFFORT_CAPS,
  junie: NO_EFFORT_CAPS,
  jules: NO_EFFORT_CAPS,
  devin: NO_EFFORT_CAPS,
  rovodev: NO_EFFORT_CAPS,
  autohand: NO_EFFORT_CAPS,
  codebuff: NO_EFFORT_CAPS,
  letta: NO_EFFORT_CAPS,
  plandex: NO_EFFORT_CAPS,
  openclaw: NO_EFFORT_CAPS,
  opencode: NO_EFFORT_CAPS,
  arkcli: NO_EFFORT_CAPS,
  'ark-coding-plan': NO_EFFORT_CAPS,
  qwen: NO_EFFORT_CAPS,
  kimi: NO_EFFORT_CAPS,
  qoder: NO_EFFORT_CAPS,
  codebuddy: NO_EFFORT_CAPS,
  workbuddy: NO_EFFORT_CAPS,
  iflow: NO_EFFORT_CAPS,
  bl: NO_EFFORT_CAPS,
  trae: NO_EFFORT_CAPS,
  zcode: NO_EFFORT_CAPS,
  glm: NO_EFFORT_CAPS,
  mimo: NO_EFFORT_CAPS,
  'minimax-code': NO_EFFORT_CAPS,
  deepseek: NO_EFFORT_CAPS,
  codearts: NO_EFFORT_CAPS,
  comate: NO_EFFORT_CAPS,
  siliconflow: NO_EFFORT_CAPS,
  dashscope: NO_EFFORT_CAPS,
  moonshot: NO_EFFORT_CAPS,
  minimax: NO_EFFORT_CAPS,
  hunyuan: NO_EFFORT_CAPS,
  stepfun: NO_EFFORT_CAPS,
  openrouter: NO_EFFORT_CAPS,
  ollama: NO_EFFORT_CAPS,
  lmstudio: NO_EFFORT_CAPS,
  custom: FOUR_EFFORT_CAPS,
});

const DEFAULT_MODEL_OPTION = Object.freeze({ id: '', label: '跟随默认', isDefaultOption: true });

export const BUILTIN_STATIC_MODELS = Object.freeze({
  codex: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'gpt-5.4', label: 'GPT-5.4' }),
    Object.freeze({ id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' }),
    Object.freeze({ id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
    Object.freeze({ id: 'o3', label: 'o3' }),
  ]),
  claude: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'sonnet', label: 'Sonnet' }),
    Object.freeze({ id: 'opus', label: 'Opus' }),
    Object.freeze({ id: 'haiku', label: 'Haiku' }),
  ]),
  gemini: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }),
    Object.freeze({ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }),
    Object.freeze({ id: 'gemini-3-pro-preview', label: 'Gemini 3 Pro' }),
  ]),
  pi: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'openai/gpt-5', label: 'GPT-5' }),
  ]),
  omp: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'sonnet', label: 'Claude Sonnet' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
  ]),
  hermes: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4' }),
    Object.freeze({ id: 'nousresearch/hermes-4', label: 'Hermes 4' }),
  ]),
  grok: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'grok-4', label: 'Grok 4' }),
    Object.freeze({ id: 'grok-code-fast-1', label: 'Grok Code Fast' }),
  ]),
  'cursor-agent': Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'auto', label: 'Auto' }),
    Object.freeze({ id: 'claude-4.5-sonnet', label: 'Claude 4.5 Sonnet' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
    Object.freeze({ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }),
  ]),
  copilot: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' }),
    Object.freeze({ id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5' }),
  ]),
  aider: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek/deepseek-chat', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'deepseek/deepseek-reasoner', label: 'DeepSeek R1' }),
    Object.freeze({ id: 'sonnet', label: 'Claude Sonnet' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
  ]),
  goose: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
  ]),
  cline: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4.5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'deepseek/deepseek-chat', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro' }),
  ]),
  roo: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4.5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'deepseek/deepseek-chat', label: 'DeepSeek V3' }),
  ]),
  kilocode: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4.5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'deepseek/deepseek-chat', label: 'DeepSeek V3' }),
  ]),
  openhands: Object.freeze([DEFAULT_MODEL_OPTION]),
  auggie: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'sonnet', label: 'Claude Sonnet' }),
    Object.freeze({ id: 'opus', label: 'Claude Opus' }),
  ]),
  droid: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'openai-latest-balanced', label: 'OpenAI Balanced' }),
  ]),
  amp: Object.freeze([DEFAULT_MODEL_OPTION]),
  crush: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'openai/gpt-5', label: 'GPT-5' }),
  ]),
  cn: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
  ]),
  vibe: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'devstral-medium-latest', label: 'Devstral Medium' }),
    Object.freeze({ id: 'codestral-latest', label: 'Codestral' }),
  ]),
  kiro: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5' }),
  ]),
  junie: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'sonnet', label: 'Claude Sonnet' }),
    Object.freeze({ id: 'gpt-5', label: 'GPT-5' }),
  ]),
  jules: Object.freeze([DEFAULT_MODEL_OPTION]),
  devin: Object.freeze([DEFAULT_MODEL_OPTION]),
  rovodev: Object.freeze([DEFAULT_MODEL_OPTION]),
  autohand: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }),
  ]),
  codebuff: Object.freeze([DEFAULT_MODEL_OPTION]),
  letta: Object.freeze([DEFAULT_MODEL_OPTION]),
  plandex: Object.freeze([DEFAULT_MODEL_OPTION]),
  openclaw: Object.freeze([DEFAULT_MODEL_OPTION]),
  opencode: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek/deepseek-reasoner', label: 'DeepSeek R1' }),
    Object.freeze({ id: 'deepseek/deepseek-chat', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'alibaba/qwen3-coder', label: 'Qwen3 Coder' }),
    Object.freeze({ id: 'volcengine/doubao-seed-evolving', label: '豆包 Seed Evolving' }),
  ]),
  arkcli: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'doubao-seed-evolving', label: '豆包 Seed Evolving' }),
    Object.freeze({ id: 'doubao-seed-2.1-pro', label: '豆包 Seed 2.1 Pro' }),
    Object.freeze({ id: 'ark-code-latest', label: 'Ark Code Latest' }),
  ]),
  'ark-coding-plan': Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'doubao-seed-evolving', label: '豆包 Seed Evolving' }),
    Object.freeze({ id: 'doubao-seed-2.1-pro', label: '豆包 Seed 2.1 Pro' }),
    Object.freeze({ id: 'ark-code-latest', label: 'Ark Code Latest' }),
  ]),
  qwen: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' }),
    Object.freeze({ id: 'qwen-max', label: 'Qwen Max' }),
  ]),
  kimi: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'kimi-k2', label: 'Kimi K2' }),
    Object.freeze({ id: 'kimi-k2-thinking', label: 'Kimi K2 Thinking' }),
  ]),
  qoder: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'qoder-auto', label: 'Qoder Auto' }),
    Object.freeze({ id: 'qoder-pro', label: 'Qoder Pro' }),
  ]),
  codebuddy: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek-v3', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'hunyuan-turbos-latest', label: '混元 TurboS' }),
  ]),
  workbuddy: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek-v3', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'hunyuan-turbos-latest', label: '混元 TurboS' }),
  ]),
  iflow: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' }),
    Object.freeze({ id: 'deepseek-v3', label: 'DeepSeek V3' }),
  ]),
  bl: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' }),
    Object.freeze({ id: 'qwen-max', label: 'Qwen Max' }),
    Object.freeze({ id: 'qwen-plus', label: 'Qwen Plus' }),
  ]),
  trae: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'doubao-seed-evolving', label: '豆包 Seed Evolving' }),
    Object.freeze({ id: 'deepseek-v3', label: 'DeepSeek V3' }),
  ]),
  zcode: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'glm-4.7', label: 'GLM-4.7' }),
    Object.freeze({ id: 'glm-4-plus', label: 'GLM-4 Plus' }),
  ]),
  glm: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'glm-4.7', label: 'GLM-4.7' }),
    Object.freeze({ id: 'glm-4-plus', label: 'GLM-4 Plus' }),
    Object.freeze({ id: 'glm-z1-air', label: 'GLM-Z1 Air' }),
  ]),
  mimo: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'xiaomi/mimo-v2.5-pro', label: 'MiMo V2.5 Pro' }),
  ]),
  'minimax-code': Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'MiniMax-M1', label: 'MiniMax M1' }),
  ]),
  deepseek: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek-chat', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'deepseek-reasoner', label: 'DeepSeek R1' }),
  ]),
  codearts: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek-v3', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'qwen3-coder', label: 'Qwen3 Coder' }),
  ]),
  comate: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'auto', label: 'Auto' }),
    Object.freeze({ id: 'ernie-4.5-turbo', label: '文心 4.5 Turbo' }),
  ]),
  siliconflow: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'deepseek-ai/DeepSeek-V3', label: 'DeepSeek V3' }),
    Object.freeze({ id: 'deepseek-ai/DeepSeek-R1', label: 'DeepSeek R1' }),
    Object.freeze({ id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', label: 'Qwen3 Coder 480B' }),
  ]),
  dashscope: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' }),
    Object.freeze({ id: 'qwen-max', label: 'Qwen Max' }),
    Object.freeze({ id: 'qwen-plus', label: 'Qwen Plus' }),
  ]),
  moonshot: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'kimi-k2-0711-preview', label: 'Kimi K2' }),
    Object.freeze({ id: 'moonshot-v1-128k', label: 'Moonshot V1 128K' }),
  ]),
  minimax: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'MiniMax-M1', label: 'MiniMax M1' }),
    Object.freeze({ id: 'MiniMax-Text-01', label: 'MiniMax Text 01' }),
  ]),
  hunyuan: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'hunyuan-turbos-latest', label: '混元 TurboS' }),
    Object.freeze({ id: 'hunyuan-t1-latest', label: '混元 T1' }),
  ]),
  stepfun: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'step-2-16k', label: 'Step 2 16K' }),
    Object.freeze({ id: 'step-r1-v-mini', label: 'Step R1 Mini' }),
  ]),
  openrouter: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'anthropic/claude-sonnet-4.5', label: 'Claude Sonnet 4.5' }),
    Object.freeze({ id: 'openai/gpt-5', label: 'GPT-5' }),
    Object.freeze({ id: 'deepseek/deepseek-r1', label: 'DeepSeek R1' }),
  ]),
  ollama: Object.freeze([
    DEFAULT_MODEL_OPTION,
    Object.freeze({ id: 'qwen2.5-coder:latest', label: 'qwen2.5-coder:latest' }),
    Object.freeze({ id: 'deepseek-r1:latest', label: 'deepseek-r1:latest' }),
  ]),
  lmstudio: Object.freeze([DEFAULT_MODEL_OPTION]),
  custom: Object.freeze([DEFAULT_MODEL_OPTION]),
});

const AGY_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{1,80}$/i;
const AGY_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;

let agyModelsCache = {
  fetchedAt: 0,
  source: 'fallback',
  rawSlugs: [],
  families: [],
};

const runtimeModelCatalog = new Map();

export function updateRuntimeModelCatalog(harnessId, models = [], { defaultModel = '', replaceStatic = false } = {}) {
  const id = canonicalizeHarnessId(harnessId);
  if (!id) return;
  const cleaned = [];
  const seen = new Set();
  const preferred = String(defaultModel || '').trim();
  if (preferred) {
    seen.add(preferred.toLowerCase());
    cleaned.push(preferred);
  }
  for (const raw of Array.isArray(models) ? models : []) {
    const token = typeof raw === 'string' ? raw.trim() : String(raw?.id || raw?.name || '').trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    cleaned.push(token);
  }
  runtimeModelCatalog.set(id, {
    models: cleaned,
    defaultModel: preferred || cleaned[0] || '',
    replaceStatic: Boolean(replaceStatic),
    updatedAt: Date.now(),
  });
}

export function getRuntimeModelEntry(harnessId) {
  const id = canonicalizeHarnessId(harnessId);
  return id ? runtimeModelCatalog.get(id) || null : null;
}

const HARNESS_ID_ALIASES = Object.freeze({
  'doubao-ark': 'ark-coding-plan',
  'deepseek-cli': 'deepseek',
  kilo: 'kilocode',
  'kiro-cli': 'kiro',
  acli: 'rovodev',
  qodercli: 'qoder',
  cbc: 'codebuddy',
  'trae-agent': 'trae',
  'trae-cli': 'trae',
  mimocode: 'mimo',
  mmx: 'minimax-code',
  mcode: 'minimax-code',
  comatecli: 'comate',
});

export function canonicalizeHarnessId(harnessId) {
  const cleaned = String(harnessId || '').trim().toLowerCase();
  if (!cleaned) return '';
  return HARNESS_ID_ALIASES[cleaned] || cleaned;
}

export function getHarnessShortName(harnessId) {
  const id = canonicalizeHarnessId(harnessId);
  if (!id) return '未知 AI';
  return HARNESS_SHORT_NAMES[id] || getHarnessLabel(id, id);
}

/**
 * Validate CLI argument token at system boundary against control characters or option injection.
 */
export function assertSafeCliToken(value, label = '参数') {
  const str = String(value ?? '').trim();
  if (!str) return '';
  if (/[\0\r\n]/.test(str)) {
    throw new Error(`安全拦截：${label}包含非法控制字符`);
  }
  if (str.startsWith('-')) {
    throw new Error(`安全拦截：${label}不能以 "-" 开头`);
  }
  if (!/^[A-Za-z0-9._:/@+-]+$/.test(str)) {
    throw new Error(`安全拦截：${label}包含不支持的特殊字符`);
  }
  return str;
}

export function normalizeEffort(effort) {
  const raw = String(effort ?? '').trim().toLowerCase();
  if (!raw || raw === 'default' || raw === 'auto' || raw === 'none') return '';
  if (raw === 'max' || raw === 'extra-high' || raw === 'extra_high' || raw === 'ultra') {
    return 'xhigh';
  }
  if (EFFORT_BY_ID.has(raw)) return raw;
  return '';
}

export function isValidEffortInput(effort) {
  const raw = String(effort ?? '').trim().toLowerCase();
  if (!raw || raw === 'default' || raw === 'auto' || raw === 'none') return true;
  return Boolean(normalizeEffort(raw));
}

export function getEffortMeta(effort) {
  const norm = normalizeEffort(effort);
  if (!norm) {
    return { id: '', label: '默认档位', shortLabel: '默认思考', cliValue: '', rank: 0 };
  }
  return EFFORT_BY_ID.get(norm) || { id: '', label: '默认档位', shortLabel: '默认思考', cliValue: '', rank: 0 };
}

export function getEffortLabel(effort) {
  return getEffortMeta(effort).label;
}

export function getEffortShortLabel(effort) {
  return getEffortMeta(effort).shortLabel;
}

export function formatAgyFamilyLabel(familyId) {
  const key = String(familyId || '').trim().toLowerCase();
  if (!key) return '默认模型';
  if (AGY_FAMILY_DISPLAY_NAMES[key]) return AGY_FAMILY_DISPLAY_NAMES[key];

  return key
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^(gpt|oss|glm|api|ai)$/i.test(part)) return part.toUpperCase();
      if (/^\d+(\.\d+)*[a-z]?$/i.test(part)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function formatGenericModelLabel(modelId) {
  const clean = String(modelId || '').trim();
  if (!clean) return '默认模型';
  const tail = clean.includes('/') ? clean.split('/').pop() : clean;
  if (AGY_FAMILY_DISPLAY_NAMES[clean.toLowerCase()]) return AGY_FAMILY_DISPLAY_NAMES[clean.toLowerCase()];
  if (clean.toLowerCase().includes('doubao-seed-evolving')) return '豆包 Seed Evolving';
  if (clean.toLowerCase().includes('doubao-seed-2.1-pro')) return '豆包 Seed 2.1 Pro';
  if (clean.toLowerCase().includes('ark-code-latest')) return 'Ark Code Latest';
  return tail || clean;
}

export function parseAgyModelsOutput(stdout) {
  const raw = String(stdout || '');
  const rawSlugs = [];
  const seen = new Set();

  for (const line of raw.split(/\r?\n/)) {
    const cleanedLine = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!cleanedLine) continue;
    const stripped = cleanedLine.replace(/^[*•●✓✔>-]+\s*/, '').trim();
    if (!stripped) continue;
    const token = stripped.split(/[\s,()[\]|]+/)[0]?.trim() || '';
    if (!token || !AGY_SLUG_RE.test(token)) continue;
    if (!/[-./]/.test(token)) continue;
    if (/^(model|models|available|default|name|slug|status|id)$/i.test(token)) continue;

    const lower = token.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      rawSlugs.push(token);
    }
  }

  return {
    rawSlugs,
    families: clusterAgyModelSlugs(rawSlugs),
  };
}

export function clusterAgyModelSlugs(slugs = []) {
  const familyOrder = [];
  const familyMap = new Map();

  for (const rawSlug of Array.isArray(slugs) ? slugs : []) {
    const slug = String(rawSlug || '').trim();
    if (!slug) continue;

    const suffixMatch = AGY_EFFORT_SUFFIX_RE.exec(slug);
    let familyId = slug.toLowerCase();
    let effortKey = '';

    if (suffixMatch && suffixMatch[1]) {
      familyId = suffixMatch[1].toLowerCase();
      effortKey = normalizeEffort(suffixMatch[2]);
    }

    let entry = familyMap.get(familyId);
    if (!entry) {
      entry = {
        id: familyId,
        label: formatAgyFamilyLabel(familyId),
        effortSlugs: {},
        supportedEfforts: [],
        defaultSlug: slug,
        hasEffortSuffixVariants: false,
      };
      familyMap.set(familyId, entry);
      familyOrder.push(entry);
    }

    if (effortKey) {
      entry.effortSlugs[effortKey] = slug;
      entry.hasEffortSuffixVariants = true;
      if (!entry.supportedEfforts.includes(effortKey)) {
        entry.supportedEfforts.push(effortKey);
      }
    } else if (!entry.defaultSlug) {
      entry.defaultSlug = slug;
    }
  }

  return familyOrder.map((entry) => {
    const sortedEfforts = entry.supportedEfforts
      .slice()
      .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));

    let defaultSlug = entry.defaultSlug;
    if (entry.hasEffortSuffixVariants) {
      defaultSlug =
        entry.effortSlugs.medium ||
        entry.effortSlugs.high ||
        entry.effortSlugs.low ||
        entry.effortSlugs.xhigh ||
        defaultSlug;
    }

    return Object.freeze({
      id: entry.id,
      label: entry.label,
      defaultSlug,
      effortSlugs: Object.freeze({ ...entry.effortSlugs }),
      supportedEfforts: Object.freeze(
        entry.hasEffortSuffixVariants ? sortedEfforts : ['low', 'medium', 'high', 'xhigh'],
      ),
      hasEffortSuffixVariants: entry.hasEffortSuffixVariants,
    });
  });
}

const FALLBACK_AGY_FAMILIES = Object.freeze(clusterAgyModelSlugs(AGY_FALLBACK_SLUGS));

export function updateAgyModelsCacheFromOutput(stdout, { now = Date.now() } = {}) {
  const parsed = parseAgyModelsOutput(stdout);
  if (parsed.rawSlugs.length === 0) {
    return null;
  }
  agyModelsCache = {
    fetchedAt: now,
    source: 'live',
    rawSlugs: Object.freeze(parsed.rawSlugs.slice()),
    families: Object.freeze(parsed.families.slice()),
  };
  return agyModelsCache;
}

export function clearModelCatalogCache() {
  agyModelsCache = {
    fetchedAt: 0,
    source: 'fallback',
    rawSlugs: [],
    families: [],
  };
  runtimeModelCatalog.clear();
}

function defaultSpawnAgyModels(binaryPath, { env = process.env, platform = process.platform, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const cleanEnv = {};
    for (const [k, v] of Object.entries(env || {})) {
      if (v === undefined) continue;
      if (/^(FEISHU_|LARK_)/i.test(k)) continue;
      if (/(APP_SECRET|ENCRYPT_KEY|VERIFICATION_TOKEN)/i.test(k)) continue;
      cleanEnv[k] = v;
    }

    let cmd = String(binaryPath || 'agy').trim() || 'agy';
    let args = ['models'];
    const spawnOpts = {
      env: cleanEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    };

    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd)) {
      const comspec = cleanEnv.ComSpec || cleanEnv.COMSPEC || 'cmd.exe';
      const safeCmd = cmd.includes(' ') ? `"${cmd}"` : cmd;
      cmd = comspec;
      args = ['/d', '/s', '/c', `"${safeCmd} models"`];
      spawnOpts.windowsVerbatimArguments = true;
    }

    let child;
    try {
      child = spawn(cmd, args, spawnOpts);
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message || err), timedOut: false });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid && platform === 'win32') {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            shell: false,
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {});
        } else if (child.pid) {
          process.kill(child.pid, 'SIGKILL');
        }
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on('data', (chunk) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    const finish = (code, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: redactSensitive(Buffer.concat(errChunks).toString('utf8') || extraErr),
        timedOut,
      });
    };

    child.on('error', (err) => finish(-1, String(err?.message || err)));
    child.on('close', (code) => finish(code));
  });
}

export async function discoverAgyModels({
  binaryPath = 'agy',
  execProbe = null,
  env = process.env,
  platform = process.platform,
  timeoutMs = 5000,
  forceRefresh = false,
  ttlMs = DEFAULT_CATALOG_CACHE_TTL_MS,
  now = Date.now(),
} = {}) {
  if (
    !forceRefresh &&
    agyModelsCache.rawSlugs.length > 0 &&
    now - agyModelsCache.fetchedAt < ttlMs
  ) {
    return {
      source: 'cache',
      rawSlugs: agyModelsCache.rawSlugs.slice(),
      families: agyModelsCache.families.slice(),
    };
  }

  let res = null;
  try {
    if (typeof execProbe === 'function') {
      res = await execProbe(binaryPath, ['models'], { env, platform, timeoutMs });
    } else {
      res = await defaultSpawnAgyModels(binaryPath, { env, platform, timeoutMs });
    }
  } catch {
    res = null;
  }

  if (res && res.code === 0 && !res.timedOut && String(res.stdout || '').trim()) {
    const updated = updateAgyModelsCacheFromOutput(res.stdout, { now });
    if (updated) {
      return {
        source: 'live',
        rawSlugs: updated.rawSlugs.slice(),
        families: updated.families.slice(),
      };
    }
  }

  if (agyModelsCache.rawSlugs.length > 0) {
    return {
      source: 'cache',
      rawSlugs: agyModelsCache.rawSlugs.slice(),
      families: agyModelsCache.families.slice(),
    };
  }

  return {
    source: 'fallback',
    rawSlugs: AGY_FALLBACK_SLUGS.slice(),
    families: FALLBACK_AGY_FAMILIES.slice(),
  };
}

function getAgyFamilies(discoveredModels = null) {
  if (Array.isArray(discoveredModels) && discoveredModels.length > 0) {
    const clustered = clusterAgyModelSlugs(discoveredModels);
    if (clustered.length > 0) return clustered;
  }
  if (agyModelsCache.families.length > 0) {
    return agyModelsCache.families;
  }
  return FALLBACK_AGY_FAMILIES;
}

function pickNearestLowerOrEqualEffort(requestedEffort, supportedEfforts) {
  const norm = normalizeEffort(requestedEffort);
  if (!norm) return { effectiveEffort: '', degraded: false };
  const supported = Array.isArray(supportedEfforts) ? supportedEfforts : [];
  if (supported.length === 0) {
    return { effectiveEffort: '', degraded: false };
  }
  if (supported.includes(norm)) {
    return { effectiveEffort: norm, degraded: false };
  }

  const reqRank = EFFORT_ORDER.indexOf(norm);
  let bestLower = '';
  for (let i = reqRank - 1; i >= 0; i -= 1) {
    if (supported.includes(EFFORT_ORDER[i])) {
      bestLower = EFFORT_ORDER[i];
      break;
    }
  }
  if (bestLower) {
    return { effectiveEffort: bestLower, degraded: true };
  }

  for (const level of EFFORT_ORDER) {
    if (supported.includes(level)) {
      return { effectiveEffort: level, degraded: true };
    }
  }
  return { effectiveEffort: '', degraded: false };
}

export function getHarnessModelCatalog(harnessId, { discoveredModels = null } = {}) {
  const rawId = canonicalizeHarnessId(harnessId);
  const id = rawId === 'cursor' ? 'cursor-agent' : rawId;
  const caps = HARNESS_MODEL_CAPABILITIES[id] || {
    supportsModel: true,
    supportsEffort: false,
    effortLevels: [],
    supportsModelChangeOnResume: false,
  };

  if (id === 'agy') {
    const families = getAgyFamilies(discoveredModels);
    const models = [
      { id: '', label: '跟随默认', isDefaultOption: true, supportedEfforts: caps.effortLevels },
      ...families.map((fam) => ({
        id: fam.id,
        label: fam.label,
        defaultSlug: fam.defaultSlug,
        effortSlugs: fam.effortSlugs,
        supportedEfforts: fam.supportedEfforts,
        hasEffortSuffixVariants: fam.hasEffortSuffixVariants,
        isDefaultOption: false,
      })),
    ];
    return {
      harnessId: rawId || id,
      supportsModel: caps.supportsModel,
      supportsEffort: caps.supportsEffort,
      effortLevels: caps.effortLevels.slice(),
      supportsModelChangeOnResume: caps.supportsModelChangeOnResume,
      models,
    };
  }

  const runtimeEntry = runtimeModelCatalog.get(rawId) || runtimeModelCatalog.get(id) || null;
  const effectiveDiscovered =
    Array.isArray(discoveredModels) && discoveredModels.length > 0
      ? discoveredModels
      : runtimeEntry?.models?.length > 0
        ? runtimeEntry.models
        : null;

  const staticModels = (
    runtimeEntry?.replaceStatic
      ? [DEFAULT_MODEL_OPTION]
      : BUILTIN_STATIC_MODELS[id] || [DEFAULT_MODEL_OPTION]
  ).map((item) => ({
    ...item,
    supportedEfforts: caps.effortLevels.slice(),
  }));

  if (Array.isArray(effectiveDiscovered) && effectiveDiscovered.length > 0) {
    const existingIds = new Set(staticModels.map((m) => m.id.toLowerCase()));
    const merged = [staticModels[0]];
    const seen = new Set(['']);
    for (const raw of effectiveDiscovered) {
      const token = String(raw || '').trim();
      if (!token) continue;
      const lower = token.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      merged.push({
        id: token,
        label: formatGenericModelLabel(token),
        isDefaultOption: false,
        supportedEfforts: caps.effortLevels.slice(),
      });
    }
    for (const item of staticModels.slice(1)) {
      if (!seen.has(item.id.toLowerCase())) {
        seen.add(item.id.toLowerCase());
        merged.push(item);
      }
    }
    return {
      harnessId: rawId || id,
      supportsModel: caps.supportsModel,
      supportsEffort: caps.supportsEffort,
      effortLevels: caps.effortLevels.slice(),
      supportsModelChangeOnResume: caps.supportsModelChangeOnResume,
      models: existingIds.size > 0 ? merged : staticModels,
    };
  }

  return {
    harnessId: rawId || id,
    supportsModel: caps.supportsModel,
    supportsEffort: caps.supportsEffort,
    effortLevels: caps.effortLevels.slice(),
    supportsModelChangeOnResume: caps.supportsModelChangeOnResume,
    models: staticModels,
  };
}

function findAgyFamilyForInput(modelInput, families) {
  const clean = String(modelInput || '').trim();
  if (!clean) return { family: null, inferredEffort: '' };
  const lower = clean.toLowerCase();

  const exactFamily = families.find((f) => f.id === lower);
  if (exactFamily) {
    return { family: exactFamily, inferredEffort: '' };
  }

  for (const fam of families) {
    for (const [effKey, slug] of Object.entries(fam.effortSlugs || {})) {
      if (String(slug).toLowerCase() === lower) {
        return { family: fam, inferredEffort: effKey };
      }
    }
    if (String(fam.defaultSlug || '').toLowerCase() === lower) {
      return { family: fam, inferredEffort: '' };
    }
  }

  const suffixMatch = AGY_EFFORT_SUFFIX_RE.exec(lower);
  if (suffixMatch && suffixMatch[1]) {
    const baseFamily = families.find((f) => f.id === suffixMatch[1].toLowerCase());
    if (baseFamily) {
      return { family: baseFamily, inferredEffort: normalizeEffort(suffixMatch[2]) };
    }
  }

  return { family: null, inferredEffort: '' };
}

export function isModelCompatibleWithHarness(harnessId, modelId, { discoveredModels = null } = {}) {
  const cleanModel = String(modelId || '').trim();
  if (!cleanModel) return true;

  const rawId = canonicalizeHarnessId(harnessId);
  const id = rawId === 'cursor' ? 'cursor-agent' : rawId;
  const lower = cleanModel.toLowerCase();
  const catalog = getHarnessModelCatalog(id, { discoveredModels });

  if (id === 'agy') {
    const families = getAgyFamilies(discoveredModels);
    const { family } = findAgyFamilyForInput(cleanModel, families);
    return Boolean(family);
  }

  if (catalog.models.some((m) => m.id && m.id.toLowerCase() === lower)) {
    return true;
  }

  if (id === 'codex') return /^(?:gpt-|o[1-9]|codex)/i.test(lower);
  if (id === 'claude') return /^(?:sonnet|opus|haiku|claude-)/i.test(lower);
  if (id === 'gemini') return /^gemini-/i.test(lower) && !AGY_EFFORT_SUFFIX_RE.test(lower);
  if (id === 'arkcli' || id === 'ark-coding-plan') return /(?:doubao|ark-code|volcengine\/|ark\/)/i.test(lower);
  if (id === 'opencode') return cleanModel.includes('/') || /^(?:deepseek|qwen|doubao|ark-code)/i.test(lower);
  if (id === 'qwen' || id === 'bl' || id === 'dashscope') return /^qwen/i.test(lower);
  if (id === 'kimi' || id === 'moonshot') return /^(?:kimi|moonshot)/i.test(lower);
  if (id === 'qoder') return /^qoder/i.test(lower);
  if (id === 'glm' || id === 'zcode') return /^glm/i.test(lower);
  if (id === 'deepseek') return /^deepseek/i.test(lower);
  if (id === 'minimax' || id === 'minimax-code') return /^(?:minimax|abab)/i.test(lower);
  if (id === 'hunyuan') return /^hunyuan/i.test(lower);
  if (id === 'stepfun') return /^step/i.test(lower);
  if (id === 'vibe') return /^(?:devstral|codestral|mistral)/i.test(lower);
  if (id === 'grok') return /^grok/i.test(lower);
  if (id === 'mimo') return /(?:mimo|xiaomi)/i.test(lower);

  const openMultiProviderIds = new Set([
    'pi',
    'omp',
    'hermes',
    'cursor-agent',
    'copilot',
    'aider',
    'goose',
    'cline',
    'roo',
    'kilocode',
    'openhands',
    'auggie',
    'droid',
    'crush',
    'cn',
    'kiro',
    'junie',
    'jules',
    'devin',
    'rovodev',
    'autohand',
    'codebuff',
    'letta',
    'plandex',
    'openclaw',
    'codebuddy',
    'workbuddy',
    'iflow',
    'trae',
    'codearts',
    'comate',
    'siliconflow',
    'openrouter',
    'ollama',
    'lmstudio',
    'custom',
  ]);
  if (openMultiProviderIds.has(id) || runtimeModelCatalog.has(rawId) || runtimeModelCatalog.has(id)) {
    return true;
  }
  return false;
}

export function resolveModelExecutionSpec(
  harnessId,
  { model = '', effort = '', discoveredModels = null, carrier = '' } = {},
) {
  const rawId = canonicalizeHarnessId(harnessId);
  const id = rawId === 'cursor' ? 'cursor-agent' : rawId;
  const effectiveId =
    id === 'ark-coding-plan' && carrier ? canonicalizeHarnessId(carrier) : id;
  const catalog = getHarnessModelCatalog(id, { discoveredModels });
  const carrierCaps = HARNESS_MODEL_CAPABILITIES[effectiveId] || HARNESS_MODEL_CAPABILITIES[id] || {
    supportsModel: true,
    supportsEffort: false,
    effortLevels: [],
    supportsModelChangeOnResume: false,
  };

  const requestedModel = String(model || '').trim();
  const normalizedRequestedEffort = normalizeEffort(effort);

  if (id === 'agy') {
    const families = getAgyFamilies(discoveredModels);
    const { family, inferredEffort } = findAgyFamilyForInput(requestedModel, families);
    const desiredEffort = normalizedRequestedEffort || inferredEffort;

    if (family) {
      const supported = family.supportedEfforts || catalog.effortLevels;
      let effectiveEffort = '';
      let effortDegraded = false;

      if (desiredEffort) {
        const picked = pickNearestLowerOrEqualEffort(desiredEffort, supported);
        effectiveEffort = picked.effectiveEffort;
        effortDegraded = picked.degraded;
      }

      const cliModel =
        family.hasEffortSuffixVariants && effectiveEffort && family.effortSlugs[effectiveEffort]
          ? family.effortSlugs[effectiveEffort]
          : family.defaultSlug;

      return {
        harnessId: rawId || id,
        requestedModel,
        requestedEffort: normalizedRequestedEffort,
        familyId: family.id,
        modelLabel: family.label,
        cliModel,
        cliEffort: effectiveEffort,
        effectiveEffort,
        effortLabel: getEffortShortLabel(effectiveEffort),
        effortDegraded,
        supportsEffort: true,
        supportsModelChangeOnResume: carrierCaps.supportsModelChangeOnResume,
      };
    }

    const picked = desiredEffort
      ? pickNearestLowerOrEqualEffort(desiredEffort, catalog.effortLevels)
      : { effectiveEffort: '', degraded: false };

    return {
      harnessId: rawId || id,
      requestedModel,
      requestedEffort: normalizedRequestedEffort,
      familyId: requestedModel,
      modelLabel: requestedModel ? formatAgyFamilyLabel(requestedModel) : '默认模型',
      cliModel: requestedModel,
      cliEffort: picked.effectiveEffort,
      effectiveEffort: picked.effectiveEffort,
      effortLabel: getEffortShortLabel(picked.effectiveEffort),
      effortDegraded: picked.degraded,
      supportsEffort: true,
      supportsModelChangeOnResume: carrierCaps.supportsModelChangeOnResume,
    };
  }

  const matchedOption = requestedModel
    ? catalog.models.find((m) => m.id && m.id.toLowerCase() === requestedModel.toLowerCase())
    : null;
  const modelLabel = matchedOption
    ? matchedOption.label
    : requestedModel
      ? formatGenericModelLabel(requestedModel)
      : '默认模型';

  let cliEffort = '';
  let effectiveEffort = normalizedRequestedEffort;
  let effortDegraded = false;

  if (carrierCaps.supportsEffort && normalizedRequestedEffort) {
    const picked = pickNearestLowerOrEqualEffort(normalizedRequestedEffort, carrierCaps.effortLevels);
    cliEffort = picked.effectiveEffort;
    effectiveEffort = picked.effectiveEffort;
    effortDegraded = picked.degraded;
  }

  return {
    harnessId: rawId || id,
    requestedModel,
    requestedEffort: normalizedRequestedEffort,
    familyId: matchedOption ? matchedOption.id : requestedModel,
    modelLabel,
    cliModel: matchedOption ? matchedOption.id : requestedModel,
    cliEffort,
    effectiveEffort: carrierCaps.supportsEffort ? effectiveEffort : normalizedRequestedEffort,
    effortLabel: getEffortShortLabel(carrierCaps.supportsEffort ? effectiveEffort : normalizedRequestedEffort),
    effortDegraded,
    supportsEffort: Boolean(carrierCaps.supportsEffort),
    supportsModelChangeOnResume: Boolean(carrierCaps.supportsModelChangeOnResume),
  };
}

export function formatSelectionSummary({
  harnessId = '',
  harnessName = '',
  model = '',
  effort = '',
  discoveredModels = null,
  carrier = '',
} = {}) {
  const id = canonicalizeHarnessId(harnessId);
  const spec = resolveModelExecutionSpec(id, { model, effort, discoveredModels, carrier });
  const engineName = String(harnessName || '').trim() || getHarnessShortName(id);
  const parts = [engineName, spec.modelLabel];
  if (spec.supportsEffort || spec.effectiveEffort) {
    parts.push(spec.effortLabel);
  }
  return parts.join(' · ');
}
