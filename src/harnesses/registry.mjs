import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSensitive } from '../logger.mjs';
import { registerCustomHarnessLabel } from './labels.mjs';
import { buildHarnessLoginAction } from './login-launcher.mjs';
import {
  canonicalizeHarnessId,
  discoverAgyModels,
  getHarnessModelCatalog,
  parseAgyModelsOutput,
  updateAgyModelsCacheFromOutput,
  updateRuntimeModelCatalog,
} from './model-catalog.mjs';

export { discoverAgyModels, getHarnessModelCatalog };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const INITIAL_GLOBAL_FETCH = globalThis.fetch;

export const DEFAULT_CN_NO_PROXY_HOSTS = Object.freeze([
  '127.0.0.1',
  'localhost',
  '::1',
  '.feishu.cn',
  'open.feishu.cn',
  '.volces.com',
  '.aliyuncs.com',
  '.moonshot.cn',
  '.deepseek.com',
  '.bigmodel.cn',
]);

const BASIC_CLI_CAPS = Object.freeze({
  nativeResume: false,
  jsonSchema: false,
  planMode: false,
});

const RESUME_CLI_CAPS = Object.freeze({
  nativeResume: true,
  jsonSchema: false,
  planMode: false,
});

const RESUME_PLAN_CLI_CAPS = Object.freeze({
  nativeResume: true,
  jsonSchema: false,
  planMode: true,
});

const PLAN_ONLY_CLI_CAPS = Object.freeze({
  nativeResume: false,
  jsonSchema: false,
  planMode: true,
});

export const DIRECT_API_PROVIDER_SPECS = Object.freeze({
  deepseek: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnvKeys: Object.freeze(['DEEPSEEK_API_KEY']),
    defaultModel: 'deepseek-chat',
    models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
  }),
  glm: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnvKeys: Object.freeze(['ZHIPU_API_KEY', 'ZHIPUAI_API_KEY', 'GLM_API_KEY', 'BIGMODEL_API_KEY', 'ZAI_API_KEY']),
    defaultModel: 'glm-4-plus',
    models: Object.freeze(['glm-4.7', 'glm-4-plus', 'glm-z1-air']),
  }),
  siliconflow: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyEnvKeys: Object.freeze(['SILICONFLOW_API_KEY']),
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: Object.freeze([
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen3-Coder-480B-A35B-Instruct',
    ]),
  }),
  dashscope: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnvKeys: Object.freeze(['DASHSCOPE_API_KEY']),
    defaultModel: 'qwen3-coder-plus',
    models: Object.freeze(['qwen3-coder-plus', 'qwen-max', 'qwen-plus']),
  }),
  moonshot: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKeyEnvKeys: Object.freeze(['MOONSHOT_API_KEY']),
    defaultModel: 'kimi-k2-0711-preview',
    models: Object.freeze(['kimi-k2-0711-preview', 'moonshot-v1-128k']),
  }),
  minimax: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKeyEnvKeys: Object.freeze(['MINIMAX_API_KEY']),
    defaultModel: 'MiniMax-M1',
    models: Object.freeze(['MiniMax-M1', 'MiniMax-Text-01']),
  }),
  hunyuan: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    apiKeyEnvKeys: Object.freeze(['HUNYUAN_API_KEY']),
    defaultModel: 'hunyuan-turbos-latest',
    models: Object.freeze(['hunyuan-turbos-latest', 'hunyuan-t1-latest']),
  }),
  stepfun: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://api.stepfun.com/v1',
    apiKeyEnvKeys: Object.freeze(['STEP_API_KEY']),
    defaultModel: 'step-2-16k',
    models: Object.freeze(['step-2-16k', 'step-r1-v-mini']),
  }),
  openrouter: Object.freeze({
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnvKeys: Object.freeze(['OPENROUTER_API_KEY']),
    defaultModel: 'anthropic/claude-sonnet-4.5',
    models: Object.freeze(['anthropic/claude-sonnet-4.5', 'openai/gpt-5', 'deepseek/deepseek-r1']),
  }),
});

/**
 * Supported domestic, global & local offline AI harnesses (60 built-in entries).
 */
export const SUPPORTED_HARNESSES = Object.freeze([
  // --- International & Hybrid Mainstream Coding Agents ---
  Object.freeze({
    id: 'agy',
    name: 'Antigravity',
    vendor: 'Google',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'AGY_BIN',
    binaries: Object.freeze(['agy']),
    capabilities: Object.freeze({
      nativeResume: true,
      jsonSchema: true,
      planMode: true,
    }),
  }),
  Object.freeze({
    id: 'codex',
    name: 'OpenAI Codex',
    vendor: 'OpenAI',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CODEX_BIN',
    binaries: Object.freeze(['codex']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CLAUDE_BIN',
    binaries: Object.freeze(['claude']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'gemini',
    name: 'Google Gemini',
    vendor: 'Google',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'GEMINI_BIN',
    binaries: Object.freeze(['gemini']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'pi',
    name: 'Pi Coding Agent',
    vendor: 'Pi',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'PI_BIN',
    binaries: Object.freeze(['pi']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'omp',
    name: 'Oh-My-Pi',
    vendor: 'Oh-My-Pi',
    region: 'hybrid',
    kind: 'cli',
    binEnvKey: 'OMP_BIN',
    binaries: Object.freeze(['omp']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'hermes',
    name: 'Hermes Agent',
    vendor: 'Nous Research',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'HERMES_BIN',
    binaries: Object.freeze(['hermes']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'grok',
    name: 'xAI Grok',
    vendor: 'xAI',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'GROK_BIN',
    binaries: Object.freeze(['grok']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'cursor-agent',
    name: 'Cursor Agent',
    vendor: 'Cursor',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CURSOR_AGENT_BIN',
    binaries: Object.freeze(['cursor-agent']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'copilot',
    name: 'GitHub Copilot',
    vendor: 'GitHub',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'COPILOT_BIN',
    binaries: Object.freeze(['copilot']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    vendor: 'OpenCode',
    region: 'hybrid',
    kind: 'cli',
    binEnvKey: 'OPENCODE_BIN',
    binaries: Object.freeze(['opencode']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'aider',
    name: 'Aider',
    vendor: 'Aider',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'AIDER_BIN',
    binaries: Object.freeze(['aider']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'goose',
    name: 'Block Goose',
    vendor: 'Block',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'GOOSE_BIN',
    binaries: Object.freeze(['goose']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'cline',
    name: 'Cline',
    vendor: 'Cline',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CLINE_BIN',
    binaries: Object.freeze(['cline']),
    capabilities: PLAN_ONLY_CLI_CAPS,
  }),
  Object.freeze({
    id: 'roo',
    name: 'Roo Code',
    vendor: 'Roo Code',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'ROO_BIN',
    binaries: Object.freeze(['roo']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'kilocode',
    name: 'Kilo Code',
    vendor: 'Kilo',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'KILOCODE_BIN',
    binaries: Object.freeze(['kilocode', 'kilo']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'openhands',
    name: 'OpenHands',
    vendor: 'All Hands AI',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'OPENHANDS_BIN',
    binaries: Object.freeze(['openhands']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'auggie',
    name: 'Augment Code',
    vendor: 'Augment',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'AUGGIE_BIN',
    binaries: Object.freeze(['auggie']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'droid',
    name: 'Factory Droid',
    vendor: 'Factory',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'DROID_BIN',
    binaries: Object.freeze(['droid']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'amp',
    name: 'Sourcegraph Amp',
    vendor: 'Sourcegraph',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'AMP_BIN',
    binaries: Object.freeze(['amp']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'crush',
    name: 'Charm Crush',
    vendor: 'Charm',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CRUSH_BIN',
    binaries: Object.freeze(['crush']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'cn',
    name: 'Continue',
    vendor: 'Continue',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CN_BIN',
    binaries: Object.freeze(['cn']),
    capabilities: PLAN_ONLY_CLI_CAPS,
  }),
  Object.freeze({
    id: 'vibe',
    name: 'Mistral Vibe',
    vendor: 'Mistral AI',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'VIBE_BIN',
    binaries: Object.freeze(['vibe']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'kiro',
    name: 'Amazon Kiro',
    vendor: 'Amazon',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'KIRO_BIN',
    binaries: Object.freeze(['kiro-cli']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'junie',
    name: 'JetBrains Junie',
    vendor: 'JetBrains',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'JUNIE_BIN',
    binaries: Object.freeze(['junie']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'jules',
    name: 'Google Jules',
    vendor: 'Google',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'JULES_BIN',
    binaries: Object.freeze(['jules']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'devin',
    name: 'Devin',
    vendor: 'Cognition',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'DEVIN_BIN',
    binaries: Object.freeze(['devin']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'rovodev',
    name: 'Atlassian Rovo Dev',
    vendor: 'Atlassian',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'ROVODEV_BIN',
    binaries: Object.freeze(['rovodev', 'acli']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'autohand',
    name: 'Autohand Code',
    vendor: 'Autohand',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'AUTOHAND_BIN',
    binaries: Object.freeze(['autohand']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'codebuff',
    name: 'Codebuff',
    vendor: 'Codebuff',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'CODEBUFF_BIN',
    binaries: Object.freeze(['codebuff']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'letta',
    name: 'Letta Code',
    vendor: 'Letta',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'LETTA_BIN',
    binaries: Object.freeze(['letta']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'plandex',
    name: 'Plandex',
    vendor: 'Plandex',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'PLANDEX_BIN',
    binaries: Object.freeze(['plandex']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'openclaw',
    name: 'OpenClaw',
    vendor: 'OpenClaw',
    region: 'global',
    kind: 'cli',
    binEnvKey: 'OPENCLAW_BIN',
    binaries: Object.freeze(['openclaw']),
    capabilities: BASIC_CLI_CAPS,
  }),

  // --- Domestic Mainstream Coding Agents ---
  Object.freeze({
    id: 'arkcli',
    name: '豆包 (火山方舟)',
    vendor: 'ByteDance / Volcengine Ark',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'ARKCLI_BIN',
    binaries: Object.freeze(['arkcli']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'ark-coding-plan',
    name: '豆包 · 火山方舟 Coding Plan',
    vendor: 'ByteDance / Volcengine Ark',
    region: 'cn',
    kind: 'carrier',
    binEnvKey: 'ARK_CODING_PLAN_CARRIER',
    binaries: Object.freeze([]),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'qwen',
    name: '通义千问 Code',
    vendor: 'Alibaba Cloud',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'QWEN_BIN',
    binaries: Object.freeze(['qwen']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'kimi',
    name: 'Kimi Code',
    vendor: 'Moonshot AI',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'KIMI_BIN',
    binaries: Object.freeze(['kimi']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'qoder',
    name: 'Qoder',
    vendor: 'Alibaba',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'QODER_BIN',
    binaries: Object.freeze(['qoder', 'qodercli']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'codebuddy',
    name: '腾讯 CodeBuddy',
    vendor: 'Tencent',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'CODEBUDDY_BIN',
    binaries: Object.freeze(['codebuddy', 'cbc']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'workbuddy',
    name: '腾讯 WorkBuddy',
    vendor: 'Tencent',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'WORKBUDDY_BIN',
    binaries: Object.freeze(['workbuddy']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'iflow',
    name: '阿里心流',
    vendor: 'Alibaba',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'IFLOW_BIN',
    binaries: Object.freeze(['iflow']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'bl',
    name: '阿里云百炼',
    vendor: 'Alibaba Cloud Bailian',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'BL_BIN',
    binaries: Object.freeze(['bl']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'trae',
    name: '字节 Trae',
    vendor: 'ByteDance',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'TRAE_BIN',
    binaries: Object.freeze(['trae-agent', 'trae-cli', 'trae']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'zcode',
    name: '智谱 ZCode',
    vendor: 'Zhipu AI',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'ZCODE_BIN',
    binaries: Object.freeze(['zcode']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),
  Object.freeze({
    id: 'glm',
    name: '智谱 GLM',
    vendor: 'Zhipu AI',
    region: 'cn',
    kind: 'hybrid-api',
    binEnvKey: 'GLM_BIN',
    binaries: Object.freeze(['glm', 'autoglm']),
    baseUrl: DIRECT_API_PROVIDER_SPECS.glm.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.glm.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'mimo',
    name: '小米 MiMo',
    vendor: 'Xiaomi',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'MIMO_BIN',
    binaries: Object.freeze(['mimo', 'mimocode']),
    capabilities: RESUME_CLI_CAPS,
  }),
  Object.freeze({
    id: 'minimax-code',
    name: 'MiniMax 编程版',
    vendor: 'MiniMax',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'MINIMAX_CODE_BIN',
    binaries: Object.freeze(['mcode', 'mmx', 'minimax-code']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    region: 'cn',
    kind: 'hybrid-api',
    binEnvKey: 'DEEPSEEK_BIN',
    binaries: Object.freeze(['deepseek', 'deepseek-cli']),
    baseUrl: DIRECT_API_PROVIDER_SPECS.deepseek.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.deepseek.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'codearts',
    name: '华为云码道',
    vendor: 'Huawei Cloud',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'CODEARTS_BIN',
    binaries: Object.freeze(['codearts']),
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'comate',
    name: '百度文心快码',
    vendor: 'Baidu',
    region: 'cn',
    kind: 'cli',
    binEnvKey: 'COMATE_BIN',
    binaries: Object.freeze(['comatecli', 'comate']),
    capabilities: RESUME_PLAN_CLI_CAPS,
  }),

  // --- Local Zero-Cost Offline Model Runners ---
  Object.freeze({
    id: 'ollama',
    name: 'Ollama 本地模型',
    vendor: 'Ollama',
    region: 'local',
    kind: 'openai-compatible',
    binEnvKey: 'OLLAMA_BIN',
    binaries: Object.freeze(['ollama']),
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:latest',
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'lmstudio',
    name: 'LM Studio 本地模型',
    vendor: 'LM Studio',
    region: 'local',
    kind: 'openai-compatible',
    binEnvKey: 'LMS_BIN',
    binaries: Object.freeze(['lms']),
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: '',
    capabilities: BASIC_CLI_CAPS,
  }),

  // --- Direct API Key Harnesses ---
  Object.freeze({
    id: 'siliconflow',
    name: '硅基流动',
    vendor: 'SiliconFlow',
    region: 'cn',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.siliconflow.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.siliconflow.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'dashscope',
    name: '通义百炼',
    vendor: 'Alibaba Cloud',
    region: 'cn',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.dashscope.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.dashscope.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'moonshot',
    name: '月之暗面',
    vendor: 'Moonshot AI',
    region: 'cn',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.moonshot.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.moonshot.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'minimax',
    name: 'MiniMax',
    vendor: 'MiniMax',
    region: 'cn',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.minimax.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.minimax.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'hunyuan',
    name: '腾讯混元',
    vendor: 'Tencent',
    region: 'cn',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.hunyuan.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.hunyuan.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'stepfun',
    name: '阶跃星辰',
    vendor: 'StepFun',
    region: 'cn',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.stepfun.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.stepfun.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),
  Object.freeze({
    id: 'openrouter',
    name: 'OpenRouter',
    vendor: 'OpenRouter',
    region: 'global',
    kind: 'openai-compatible',
    binEnvKey: '',
    binaries: Object.freeze([]),
    baseUrl: DIRECT_API_PROVIDER_SPECS.openrouter.baseUrl,
    defaultModel: DIRECT_API_PROVIDER_SPECS.openrouter.defaultModel,
    capabilities: BASIC_CLI_CAPS,
  }),

  // --- Environment Command Template Entry ---
  Object.freeze({
    id: 'custom',
    name: '自定义命令 AI',
    vendor: 'Custom',
    region: 'hybrid',
    kind: 'custom-cli',
    binEnvKey: 'CUSTOM_HARNESS_CMD',
    binaries: Object.freeze([]),
    capabilities: BASIC_CLI_CAPS,
  }),
]);

const HARNESS_MAP = new Map(SUPPORTED_HARNESSES.map((item) => [item.id, item]));
const runtimeCustomDescriptors = new Map();

const AUTH_FAILURE_RE =
  /(not\s+logged\s+in|logged\s+out|unauthenticated|unauthorized|login\s+required|please\s+log\s*in|sign\s+in\s+required|sign\s+in\s+again|authentication\s+(failed|required)|failed\s+to\s+authenticate|login\s+reached\s+its\s+time\s+limit|"loggedIn"\s*:\s*false|invalid[\s_-]*api[\s_-]*key|missing[\s_-]*api[\s_-]*key|未登录|请先登录|需要登录|登录已过期|认证失败|鉴权失败)/i;

const VERSION_LINE_RE = /(?:\bv?\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?\b)/;

export const ARK_CODING_PLAN_MODELS = Object.freeze([
  'doubao-seed-evolving',
  'doubao-seed-2.1-pro',
  'ark-code-latest',
]);

const ARK_MODEL_TOKEN_RE =
  /(?:^|[\s,;"'])((?:(?:volcengine|volces|ark|ark-coding-plan|doubao-ark|bytedance-ark)\/)?(?:doubao-seed-evolving|doubao-seed-2\.1-pro|doubao-seed-[a-z0-9._-]+|doubao-[a-z0-9._-]+|ark-code-latest|ark-code-[a-z0-9._-]+)|(?:volcengine|volces|ark-coding-plan|doubao-ark|bytedance-ark)\/[a-z0-9._-]+|(?:ark)\/[a-z0-9._-]+)(?=$|[\s,;"'])/gi;

const ARK_HOST_RE = /(?:^|\/\/|\.)(?:ark(?:\.[a-z0-9-]+)?\.volces\.com|volcengine\.com|volces\.com)(?:\/|:|$)/i;
const ZHIPU_HOST_RE = /(?:^|\/\/|\.)(?:open\.bigmodel\.cn|bigmodel\.cn|api\.z\.ai)(?:\/|:|$)/i;

const NON_SECRET_CONFIG_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_MODEL',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'CODEX_BASE_URL',
  'CODEX_MODEL',
  'OPENCODE_MODEL',
  'ARK_BASE_URL',
  'ARK_MODEL',
  'DOUBAO_MODEL',
  'ARK_CODING_PLAN_MODEL',
  'ARK_CODING_PLAN_CARRIER',
  'OLLAMA_HOST',
  'LMSTUDIO_HOST',
  'ZHIPU_BASE_URL',
  'DEEPSEEK_BASE_URL',
  'GOOSE_PROVIDER',
  'GOOSE_MODEL',
  'AIDER_MODEL',
  'COPILOT_MODEL',
]);

const SECRET_KEY_NAME_RE = /(key|secret|token|pass|auth|cred)/i;

const SAFE_WIN_PATH_EXPAND_VARS = new Set([
  'USERPROFILE',
  'SYSTEMROOT',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PROGRAMDATA',
  'COMMONPROGRAMFILES',
  'HOMEDRIVE',
  'HOMEPATH',
  'NVM_SYMLINK',
  'NVM_HOME',
  'PNPM_HOME',
  'BUN_INSTALL',
  'VOLTA_HOME',
  'CARGO_HOME',
  'GOPATH',
]);

function normalizeCustomKind(rawKind) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (k === 'anthropic-compatible' || k === 'anthropic') return 'anthropic-compatible';
  if (k === 'openai-compatible' || k === 'openai') return 'openai-compatible';
  return 'custom-cli';
}

function expandTildeDir(dirStr, homeDir, platform) {
  const trimmed = String(dirStr || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir || trimmed;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    return homeDir ? pathMod.join(homeDir, trimmed.slice(2)) : trimmed;
  }
  return trimmed;
}

function expandSafeWindowsVars(input, env) {
  return String(input || '').replace(/%([A-Za-z0-9_()]+)%/g, (full, varName) => {
    const upper = String(varName || '').toUpperCase();
    if (!SAFE_WIN_PATH_EXPAND_VARS.has(upper)) return full;
    for (const [k, v] of Object.entries(env || {})) {
      if (k.toUpperCase() === upper && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
    return full;
  });
}

function extractRegQueryPathValue(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (m && m[1]) {
      return m[1].trim();
    }
  }
  return '';
}

export function mergePathStrings(primaryPath, secondaryPath, platform = 'win32') {
  const delimiter = platform === 'win32' ? ';' : ':';
  const merged = [];
  const seen = new Set();
  for (const segment of `${primaryPath || ''}${delimiter}${secondaryPath || ''}`.split(delimiter)) {
    const clean = segment.trim().replace(/^"+|"+$/g, '');
    if (!clean) continue;
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
  }
  return merged.join(delimiter);
}

/**
 * Windowless fast Windows Registry PATH reader (HKCU + HKLM).
 * Picks up newly installed CLIs immediately on "Rescan" without restarting the daemon.
 */
export async function readWindowsRegistryPath({
  execProbe = defaultExecProbe,
  env = process.env,
  platform = process.platform,
  timeoutMs = 1500,
} = {}) {
  if (platform !== 'win32') return '';
  const keys = [
    'HKCU\\Environment',
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  ];
  const results = await Promise.all(
    keys.map((regKey) =>
      execProbe('reg.exe', ['query', regKey, '/v', 'Path'], { env, platform: 'win32', timeoutMs }).catch(() => null),
    ),
  );
  const parts = [];
  for (const res of results) {
    if (res && res.code === 0 && res.stdout) {
      const rawVal = extractRegQueryPathValue(res.stdout);
      if (rawVal) {
        parts.push(expandSafeWindowsVars(rawVal, env));
      }
    }
  }
  return mergePathStrings(parts[0] || '', parts[1] || '', 'win32');
}

/**
 * Return well-known non-PATH installation directories across Windows / macOS / Linux.
 */
export function getExpandedSearchDirs(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const homeDir = String(options.homedir || env?.USERPROFILE || env?.HOME || os.homedir() || '').trim();
  const extraScanDirs = Array.isArray(options.extraScanDirs) ? options.extraScanDirs : [];
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const candidates = [];
  for (const extra of extraScanDirs) {
    const expanded = expandTildeDir(extra, homeDir, platform);
    if (expanded) candidates.push(expanded);
  }

  if (platform === 'win32') {
    const appData = String(env?.APPDATA || (homeDir ? pathMod.join(homeDir, 'AppData', 'Roaming') : '')).trim();
    const localAppData = String(env?.LOCALAPPDATA || (homeDir ? pathMod.join(homeDir, 'AppData', 'Local') : '')).trim();
    const programFiles = String(env?.ProgramFiles || 'C:\\Program Files').trim();

    if (appData) {
      candidates.push(pathMod.join(appData, 'npm'));
      candidates.push(pathMod.join(appData, 'fnm'));
      candidates.push(pathMod.join(appData, 'Python', 'Scripts'));
    }
    if (localAppData) {
      candidates.push(pathMod.join(localAppData, 'pnpm'));
      candidates.push(pathMod.join(localAppData, 'omp'));
      candidates.push(pathMod.join(localAppData, 'Volta', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
      candidates.push(pathMod.join(localAppData, 'Microsoft', 'WindowsApps'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'Antigravity', 'bin'));
      candidates.push(pathMod.join(localAppData, 'agy', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'Ollama'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'Trae', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'Trae CN', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Programs', 'Qoder', 'bin'));
      candidates.push(pathMod.join(localAppData, 'Kiro-Cli'));
      candidates.push(pathMod.join(localAppData, 'mimocode', 'bin'));
    }
    if (env?.PNPM_HOME) candidates.push(String(env.PNPM_HOME).trim());
    if (env?.BUN_INSTALL) candidates.push(pathMod.join(String(env.BUN_INSTALL).trim(), 'bin'));
    if (env?.NVM_SYMLINK) candidates.push(String(env.NVM_SYMLINK).trim());
    if (env?.VOLTA_HOME) candidates.push(pathMod.join(String(env.VOLTA_HOME).trim(), 'bin'));
    if (homeDir) {
      candidates.push(pathMod.join(homeDir, '.bun', 'bin'));
      candidates.push(pathMod.join(homeDir, '.local', 'bin'));
      candidates.push(pathMod.join(homeDir, '.cargo', 'bin'));
      candidates.push(pathMod.join(homeDir, 'go', 'bin'));
      candidates.push(pathMod.join(homeDir, 'scoop', 'shims'));
      candidates.push(pathMod.join(homeDir, '.lmstudio', 'bin'));
      candidates.push(pathMod.join(homeDir, '.opencode', 'bin'));
      candidates.push(pathMod.join(homeDir, '.volta', 'bin'));
      candidates.push(pathMod.join(homeDir, '.claude', 'local'));
      candidates.push(pathMod.join(homeDir, '.claude', 'bin'));
      candidates.push(pathMod.join(homeDir, '.kimi', 'bin'));
      candidates.push(pathMod.join(homeDir, '.qoder', 'bin'));
      candidates.push(pathMod.join(homeDir, '.qoder', 'bin', 'qodercli'));
      candidates.push(pathMod.join(homeDir, '.qoder', 'entry'));
      candidates.push(pathMod.join(homeDir, '.amp', 'bin'));
      candidates.push(pathMod.join(homeDir, '.augment', 'bin'));
      candidates.push(pathMod.join(homeDir, '.factory', 'bin'));
      candidates.push(pathMod.join(homeDir, '.minimax-code'));
      candidates.push(pathMod.join(homeDir, '.minimax-code', 'bin'));
      candidates.push(pathMod.join(homeDir, '.omp', 'bin'));
      candidates.push(pathMod.join(homeDir, '.pi', 'bin'));
      candidates.push(pathMod.join(homeDir, '.hermes', 'bin'));
    }
    if (programFiles) {
      candidates.push(pathMod.join(programFiles, 'nodejs'));
      candidates.push(pathMod.join(programFiles, 'GitHub CLI'));
    }
  } else {
    candidates.push('/opt/homebrew/bin');
    candidates.push('/opt/homebrew/sbin');
    candidates.push('/usr/local/bin');
    candidates.push('/home/linuxbrew/.linuxbrew/bin');
    if (env?.PNPM_HOME) candidates.push(String(env.PNPM_HOME).trim());
    if (env?.BUN_INSTALL) candidates.push(pathMod.join(String(env.BUN_INSTALL).trim(), 'bin'));
    if (env?.VOLTA_HOME) candidates.push(pathMod.join(String(env.VOLTA_HOME).trim(), 'bin'));
    if (homeDir) {
      candidates.push(pathMod.join(homeDir, '.local', 'bin'));
      candidates.push(pathMod.join(homeDir, '.bun', 'bin'));
      candidates.push(pathMod.join(homeDir, '.cargo', 'bin'));
      candidates.push(pathMod.join(homeDir, 'go', 'bin'));
      candidates.push(pathMod.join(homeDir, '.npm-global', 'bin'));
      candidates.push(pathMod.join(homeDir, '.npm', 'bin'));
      candidates.push(pathMod.join(homeDir, 'Library', 'pnpm'));
      candidates.push(pathMod.join(homeDir, '.local', 'share', 'pnpm'));
      candidates.push(pathMod.join(homeDir, '.volta', 'bin'));
      candidates.push(pathMod.join(homeDir, '.asdf', 'shims'));
      candidates.push(pathMod.join(homeDir, '.local', 'share', 'mise', 'shims'));
      candidates.push(pathMod.join(homeDir, '.lmstudio', 'bin'));
      candidates.push(pathMod.join(homeDir, '.cursor', 'bin'));
      candidates.push(pathMod.join(homeDir, '.opencode', 'bin'));
      candidates.push(pathMod.join(homeDir, '.claude', 'local'));
      candidates.push(pathMod.join(homeDir, '.claude', 'bin'));
      candidates.push(pathMod.join(homeDir, '.kimi', 'bin'));
      candidates.push(pathMod.join(homeDir, '.amp', 'bin'));
      candidates.push(pathMod.join(homeDir, '.augment', 'bin'));
      candidates.push(pathMod.join(homeDir, '.factory', 'bin'));
      candidates.push(pathMod.join(homeDir, '.minimax-code', 'bin'));
      candidates.push(pathMod.join(homeDir, '.omp', 'bin'));
      candidates.push(pathMod.join(homeDir, '.pi', 'bin'));
      candidates.push(pathMod.join(homeDir, '.hermes', 'bin'));
      candidates.push(pathMod.join(homeDir, '.roo', 'cli', 'bin'));
    }
    if (platform === 'darwin') {
      candidates.push('/Applications/Antigravity.app/Contents/Resources/app/bin');
      candidates.push('/Applications/Cursor.app/Contents/Resources/app/bin');
      candidates.push('/Applications/Ollama.app/Contents/Resources');
      candidates.push('/Applications/Trae.app/Contents/Resources/app/bin');
    } else {
      candidates.push('/snap/bin');
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const dir of candidates) {
    const clean = String(dir || '').trim();
    if (!clean) continue;
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(clean);
  }
  return deduped;
}

function resolveEffectiveDataDir(dataDir, env) {
  if (dataDir && String(dataDir).trim()) {
    const clean = String(dataDir).trim();
    return path.isAbsolute(clean) ? clean : path.resolve(PROJECT_ROOT, clean);
  }
  if (env?.DATA_DIR && String(env.DATA_DIR).trim()) {
    const clean = String(env.DATA_DIR).trim();
    return path.isAbsolute(clean) ? clean : path.resolve(PROJECT_ROOT, clean);
  }
  return path.join(PROJECT_ROOT, 'data');
}

function readStoredCustomApiKeys({
  resolvedDataDir,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  hasExplicitDataDir = false,
} = {}) {
  const secretsPath = path.join(resolvedDataDir, 'custom-harness-secrets.json');
  const exists =
    existsSync(secretsPath) || (hasExplicitDataDir && existsSync !== fs.existsSync && fs.existsSync(secretsPath));
  if (!exists) return {};
  try {
    const raw =
      existsSync(secretsPath) || readFileSync !== fs.readFileSync
        ? readFileSync(secretsPath, 'utf8')
        : fs.readFileSync(secretsPath, 'utf8');
    const parsed = JSON.parse(String(raw || '{}'));
    if (parsed && typeof parsed === 'object' && parsed.apiKeys && typeof parsed.apiKeys === 'object') {
      return parsed.apiKeys;
    }
  } catch {
    // ignore malformed or unreadable secrets file
  }
  return {};
}

function isLoopbackApiUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch {
    return false;
  }
}

export function loadCustomHarnessesConfig({
  dataDir = '',
  env = process.env,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  includeInternalSecrets = false,
  customStore = null,
} = {}) {
  const empty = { pathOverrides: {}, extraScanDirs: [], customHarnesses: [] };
  const resolvedDataDir = resolveEffectiveDataDir(dataDir, env);
  const filePath = path.join(resolvedDataDir, 'custom-harnesses.json');

  const hasExplicitDataDir = Boolean((dataDir && String(dataDir).trim()) || (env?.DATA_DIR && String(env.DATA_DIR).trim()));
  let parsed = null;
  if (customStore && typeof customStore.getPublicState === 'function') {
    const pub = customStore.getPublicState();
    parsed = {
      pathOverrides: pub?.pathOverrides || {},
      extraScanDirs: pub?.extraScanDirs || [],
      customHarnesses: customStore.listCustomHarnesses?.({ includeDisabled: true }) || pub?.customHarnesses || [],
    };
  } else {
    const fileExists = existsSync(filePath) || (hasExplicitDataDir && existsSync !== fs.existsSync && fs.existsSync(filePath));
    if (!fileExists) {
      return empty;
    }
    try {
      const rawContent =
        existsSync(filePath) || readFileSync !== fs.readFileSync
          ? readFileSync(filePath, 'utf8')
          : fs.readFileSync(filePath, 'utf8');
      parsed = JSON.parse(String(rawContent || '{}'));
    } catch {
      return empty;
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return empty;
  }

  const storedSecrets = customStore
    ? {}
    : readStoredCustomApiKeys({
        resolvedDataDir,
        existsSync,
        readFileSync,
        hasExplicitDataDir,
      });

  const pathOverrides = {};
  if (parsed.pathOverrides && typeof parsed.pathOverrides === 'object') {
    for (const [k, v] of Object.entries(parsed.pathOverrides)) {
      const rawKey = canonicalizeHarnessId(k);
      const id = rawKey === 'cursor' ? 'cursor-agent' : rawKey;
      const bin = String(v || '').trim();
      if (id && bin) {
        pathOverrides[id] = bin;
      }
    }
  }

  const extraScanDirs = Array.isArray(parsed.extraScanDirs)
    ? parsed.extraScanDirs.map((d) => String(d || '').trim()).filter(Boolean)
    : [];

  const customHarnesses = [];
  if (Array.isArray(parsed.customHarnesses)) {
    for (const rawItem of parsed.customHarnesses) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const id = String(rawItem.id || '').trim().toLowerCase();
      if (!id) continue;
      const enabled = rawItem.enabled !== false;
      const kind = normalizeCustomKind(rawItem.kind);
      const label = String(rawItem.label || rawItem.name || id).trim();
      const models = Array.isArray(rawItem.models)
        ? rawItem.models
            .map((m) => (typeof m === 'string' ? m.trim() : String(m?.id || m?.name || '').trim()))
            .filter(Boolean)
        : [];
      const defaultModel = String(rawItem.defaultModel || models[0] || '').trim();
      const storeApiKey =
        customStore && typeof customStore.getApiKey === 'function'
          ? String(customStore.getApiKey(id) || '').trim()
          : '';
      const diskApiKey = typeof storedSecrets[id] === 'string' ? storedSecrets[id].trim() : '';
      const inlineApiKey = String(rawItem.apiKey || '').trim();
      const resolvedSecret = storeApiKey || diskApiKey || inlineApiKey;
      const hasInlineApiKey = Boolean(resolvedSecret) || Boolean(rawItem.hasApiKey);

      const entry = {
        id,
        label,
        name: label,
        vendor: String(rawItem.vendor || rawItem.presetId || 'Custom').trim() || 'Custom',
        region: String(rawItem.region || 'hybrid').trim() || 'hybrid',
        kind,
        presetId: String(rawItem.presetId || '').trim().toLowerCase(),
        binPath: String(rawItem.binPath || '').trim(),
        argsTemplate: String(rawItem.argsTemplate || rawItem.commandTemplate || '').trim(),
        stdinPrompt: Boolean(rawItem.stdinPrompt),
        baseUrl: String(rawItem.baseUrl || '').trim(),
        apiKeyEnv: String(rawItem.apiKeyEnv || '').trim(),
        hasInlineApiKey,
        hasApiKey: hasInlineApiKey,
        defaultModel,
        models,
        enabled,
        isCustom: true,
        capabilities: { ...BASIC_CLI_CAPS },
      };

      if (includeInternalSecrets && resolvedSecret) {
        entry._inlineApiKey = resolvedSecret;
      }

      customHarnesses.push(entry);

      if (enabled) {
        registerCustomHarnessLabel(id, label);
        if (models.length > 0 || defaultModel) {
          updateRuntimeModelCatalog(id, models, { defaultModel, replaceStatic: true });
        }
        const { _inlineApiKey, ...safeDescriptor } = entry;
        runtimeCustomDescriptors.set(id, Object.freeze(safeDescriptor));
      } else {
        runtimeCustomDescriptors.delete(id);
      }
    }
  }

  return { pathOverrides, extraScanDirs, customHarnesses };
}

export function getHarnessDescriptor(harnessId, options = {}) {
  const canonical = canonicalizeHarnessId(harnessId);
  if (!canonical) return null;
  const key = canonical === 'cursor' ? 'cursor-agent' : canonical;

  if (HARNESS_MAP.has(key)) {
    return HARNESS_MAP.get(key);
  }
  if (runtimeCustomDescriptors.has(key)) {
    return runtimeCustomDescriptors.get(key);
  }
  loadCustomHarnessesConfig(options);
  return runtimeCustomDescriptors.get(key) || null;
}

function readNonSecretConfigValue(env, key) {
  if (!env || typeof env !== 'object' || !NON_SECRET_CONFIG_KEYS.has(key) || SECRET_KEY_NAME_RE.test(key)) {
    return '';
  }
  if (!Object.prototype.hasOwnProperty.call(env, key)) return '';
  return String(env[key] || '').trim();
}

export function matchArkCodingPlanModels(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const found = [];
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    ARK_MODEL_TOKEN_RE.lastIndex = 0;
    let match;
    while ((match = ARK_MODEL_TOKEN_RE.exec(trimmed)) !== null) {
      const token = redactSensitive(String(match[1] || '').trim());
      const norm = token.toLowerCase();
      if (token && !seen.has(norm)) {
        seen.add(norm);
        found.push(token);
      }
    }
  }
  return found;
}

function isArkEndpointUrl(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) return false;
  return ARK_HOST_RE.test(raw);
}

export function isZhipuEndpointUrl(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) return false;
  return ZHIPU_HOST_RE.test(raw);
}

function detectCarrierArkCodingPlan(carrierId, { env, opencodeModelsOutput = '' } = {}) {
  const models = [];
  const vias = [];
  const addModels = (list) => {
    for (const m of list) {
      if (!models.some((existing) => existing.toLowerCase() === m.toLowerCase())) {
        models.push(m);
      }
    }
  };

  if (carrierId === 'opencode') {
    const listed = matchArkCodingPlanModels(opencodeModelsOutput);
    if (listed.length > 0) {
      addModels(listed);
      vias.push('opencode models');
    }
    const envModels = matchArkCodingPlanModels(
      [
        readNonSecretConfigValue(env, 'OPENCODE_MODEL'),
        readNonSecretConfigValue(env, 'ARK_CODING_PLAN_MODEL'),
        readNonSecretConfigValue(env, 'ARK_MODEL'),
        readNonSecretConfigValue(env, 'DOUBAO_MODEL'),
      ].join('\n'),
    );
    if (envModels.length > 0) {
      addModels(envModels);
      vias.push('模型环境变量');
    }
    if (hasEnvVar(env, 'ARK_CODING_PLAN_API_KEY') || hasEnvVar(env, 'VOLC_ARK_API_KEY') || hasEnvVar(env, 'ARK_API_KEY')) {
      vias.push('ARK_API_KEY 环境变量键名');
    }
  } else if (carrierId === 'claude') {
    if (isArkEndpointUrl(readNonSecretConfigValue(env, 'ANTHROPIC_BASE_URL'))) {
      vias.push('ANTHROPIC_BASE_URL (方舟端点)');
    }
    const envModels = matchArkCodingPlanModels(
      [
        readNonSecretConfigValue(env, 'ANTHROPIC_MODEL'),
        readNonSecretConfigValue(env, 'ANTHROPIC_DEFAULT_SONNET_MODEL'),
        readNonSecretConfigValue(env, 'ANTHROPIC_DEFAULT_OPUS_MODEL'),
        readNonSecretConfigValue(env, 'CLAUDE_MODEL'),
      ].join('\n'),
    );
    if (envModels.length > 0) {
      addModels(envModels);
      vias.push('Claude 模型配置');
    }
  } else if (carrierId === 'codex') {
    if (
      isArkEndpointUrl(readNonSecretConfigValue(env, 'OPENAI_BASE_URL')) ||
      isArkEndpointUrl(readNonSecretConfigValue(env, 'CODEX_BASE_URL')) ||
      isArkEndpointUrl(readNonSecretConfigValue(env, 'ARK_BASE_URL'))
    ) {
      vias.push('OPENAI_BASE_URL/ARK_BASE_URL (方舟端点)');
    }
    const envModels = matchArkCodingPlanModels(
      [
        readNonSecretConfigValue(env, 'CODEX_MODEL'),
        readNonSecretConfigValue(env, 'OPENAI_MODEL'),
        readNonSecretConfigValue(env, 'ARK_MODEL'),
      ].join('\n'),
    );
    if (envModels.length > 0) {
      addModels(envModels);
      vias.push('Codex 模型配置');
    }
  }

  return {
    detected: models.length > 0 || vias.length > 0,
    models,
    via: vias.join(' + '),
  };
}

export function hasEnvVar(env, key) {
  if (!env || typeof env !== 'object' || !key) return false;
  if (!Object.prototype.hasOwnProperty.call(env, key)) return false;
  const val = env[key];
  return typeof val === 'string' ? val.trim().length > 0 : Boolean(val);
}

function mergeNoProxyList(existingNoProxy) {
  const merged = [];
  const seen = new Set();
  const pushItem = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    merged.push(clean);
  };
  for (const item of String(existingNoProxy || '').split(',')) {
    pushItem(item);
  }
  for (const item of DEFAULT_CN_NO_PROXY_HOSTS) {
    pushItem(item);
  }
  return merged.join(',');
}

/**
 * Strip Feishu/Lark secrets from child probe environments and merge domestic direct NO_PROXY.
 */
export function buildSanitizedProbeEnv(baseEnv = process.env) {
  const cleanEnv = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    if (/^(FEISHU_|LARK_)/i.test(key)) continue;
    if (/(APP_SECRET|ENCRYPT_KEY|VERIFICATION_TOKEN)/i.test(key)) continue;
    cleanEnv[key] = val;
  }
  const mergedNoProxy = mergeNoProxyList(cleanEnv.NO_PROXY || cleanEnv.no_proxy || '');
  cleanEnv.NO_PROXY = mergedNoProxy;
  cleanEnv.no_proxy = mergedNoProxy;
  cleanEnv.PYTHONIOENCODING = 'utf-8';
  cleanEnv.LANG = cleanEnv.LANG || 'zh_CN.UTF-8';
  return cleanEnv;
}

function parseLocalProxyHostPort(rawValue) {
  const str = String(rawValue || '').trim();
  if (!str) return null;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(str) ? str : `http://${str}`;
    const parsed = new URL(withScheme);
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(parsed.port);
    if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: host === 'localhost' ? '127.0.0.1' : host, port };
    }
  } catch {
    // ignore malformed proxy URL
  }
  return null;
}

function probeLocalTcpPort(host, port, timeoutMs = 150) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const done = (reachable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(reachable);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Fast 150ms local proxy liveness check.
 * Automatically strips dead local proxy variables (e.g. after closing Clash/Surge)
 * so child CLIs never fail with ECONNREFUSED 127.0.0.1:<port>.
 */
export async function sanitizeDeadLocalProxyEnv(envObj, { timeoutMs = 150 } = {}) {
  if (!envObj || typeof envObj !== 'object') return { env: envObj, strippedKeys: [] };
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  const endpointsToProbe = new Map();
  const keyToEndpoint = new Map();

  for (const key of proxyKeys) {
    if (!Object.prototype.hasOwnProperty.call(envObj, key) || !envObj[key]) continue;
    const target = parseLocalProxyHostPort(envObj[key]);
    if (!target) continue;
    const addrKey = `${target.host}:${target.port}`;
    keyToEndpoint.set(key, addrKey);
    if (!endpointsToProbe.has(addrKey)) {
      endpointsToProbe.set(addrKey, target);
    }
  }

  if (endpointsToProbe.size === 0) {
    return { env: envObj, strippedKeys: [] };
  }

  const reachability = new Map();
  await Promise.all(
    Array.from(endpointsToProbe.entries()).map(async ([addrKey, target]) => {
      const ok = await probeLocalTcpPort(target.host, target.port, timeoutMs);
      reachability.set(addrKey, ok);
    }),
  );

  const strippedKeys = [];
  for (const [key, addrKey] of keyToEndpoint.entries()) {
    if (reachability.get(addrKey) === false) {
      delete envObj[key];
      strippedKeys.push(key);
    }
  }
  return { env: envObj, strippedKeys };
}

export function extractCommandHead(commandTemplate) {
  const raw = String(commandTemplate || '').trim();
  if (!raw) return '';
  if (raw.startsWith('"')) {
    const end = raw.indexOf('"', 1);
    return end > 1 ? raw.slice(1, end).trim() : raw.slice(1).trim();
  }
  if (raw.startsWith("'")) {
    const end = raw.indexOf("'", 1);
    return end > 1 ? raw.slice(1, end).trim() : raw.slice(1).trim();
  }
  const match = /^(\S+)/.exec(raw);
  return match ? match[1] : '';
}

function isWindowsBatchExt(filePath) {
  return /\.(?:cmd|bat)$/i.test(String(filePath || '').trim());
}

function quoteWinArgForProbe(arg) {
  const str = String(arg ?? '');
  if (/[\0\r\n]/.test(str)) {
    throw new Error('安全拦截：探测参数包含非法控制字符');
  }
  if (str === '') return '""';
  if (/^[A-Za-z0-9._:/\\=@-]+$/.test(str)) return str;
  const escaped = str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  if (/[&|<>()%!^]/.test(str)) {
    return `"${escaped}"`.replace(/[()!^"<>&|%]/g, '^$&');
  }
  return `"${escaped}"`;
}

function killProbeTree(pid, platform) {
  if (!pid || pid <= 0) return;
  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
}

export async function defaultExecProbe(command, args = [], options = {}) {
  const platform = options.platform || process.platform;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;
  const env = buildSanitizedProbeEnv(options.env || process.env);
  await sanitizeDeadLocalProxyEnv(env, { timeoutMs: 150 });

  return new Promise((resolve) => {
    let spawnBin = command;
    let spawnArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
    const spawnOpts = {
      cwd: options.cwd || process.cwd(),
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    };

    if (platform === 'win32' && isWindowsBatchExt(command)) {
      const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
      const cmdLine = [quoteWinArgForProbe(command), ...spawnArgs.map(quoteWinArgForProbe)].join(' ');
      spawnBin = comspec;
      spawnArgs = ['/d', '/s', '/c', `"${cmdLine}"`];
      spawnOpts.windowsVerbatimArguments = true;
    }

    let child;
    try {
      child = spawn(spawnBin, spawnArgs, spawnOpts);
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message || err), timedOut: false });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProbeTree(child.pid, platform);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    const finish = (code, extraStderr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8') || extraStderr;
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    };

    child.on('error', (err) => finish(-1, String(err?.message || err)));
    child.on('close', (code) => finish(code));
  });
}

function rankWindowsCandidate(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.exe')) return 1;
  if (lower.endsWith('.com')) return 2;
  if (lower.endsWith('.cmd')) return 3;
  if (lower.endsWith('.bat')) return 4;
  if (lower.endsWith('.ps1')) return 9;
  return 5;
}

function pickBestResolvedPath(stdout, platform) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  if (platform !== 'win32') return lines[0];
  const valid = lines.filter((line) => !line.toLowerCase().endsWith('.ps1'));
  const pool = valid.length > 0 ? valid : lines;
  pool.sort((a, b) => rankWindowsCandidate(a) - rankWindowsCandidate(b));
  return pool[0];
}

function resolveBinaryInDirs(commandName, dirs, { platform = process.platform, existsSync = fs.existsSync } = {}) {
  const raw = String(commandName || '').trim();
  if (!raw || !Array.isArray(dirs) || dirs.length === 0) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  if (platform === 'win32') {
    const hasExt = /\.[a-z0-9]+$/i.test(raw);
    const exts = hasExt ? [''] : ['.exe', '.com', '.cmd', '.bat'];
    for (const dir of dirs) {
      if (!dir) continue;
      for (const ext of exts) {
        const candidate = pathMod.join(dir, `${raw}${ext}`);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return '';
  }

  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = pathMod.join(dir, raw);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function resolveBinaryFromPath(
  commandName,
  {
    env = process.env,
    platform = process.platform,
    existsSync = fs.existsSync,
    extraDirs = [],
    fallbackDirs = [],
  } = {},
) {
  const raw = String(commandName || '').trim();
  if (!raw) return '';

  if (raw.includes('\\') || raw.includes('/')) {
    return existsSync(raw) ? raw : '';
  }

  if (Array.isArray(extraDirs) && extraDirs.length > 0) {
    const fromExtra = resolveBinaryInDirs(raw, extraDirs, { platform, existsSync });
    if (fromExtra) return fromExtra;
  }

  const rawPath = env?.PATH || env?.Path || env?.path || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = String(rawPath).split(delimiter).filter(Boolean);
  const fromPath = resolveBinaryInDirs(raw, pathDirs, { platform, existsSync });
  if (fromPath) return fromPath;

  if (Array.isArray(fallbackDirs) && fallbackDirs.length > 0) {
    const fromFallback = resolveBinaryInDirs(raw, fallbackDirs, { platform, existsSync });
    if (fromFallback) return fromFallback;
  }

  return '';
}

async function locateBinary(
  candidates,
  {
    harnessId = '',
    env,
    execProbe,
    platform,
    existsSync,
    timeoutMs,
    customBinaryPaths = null,
    extraScanDirs = [],
    expandedDirs = [],
  },
) {
  const locator = platform === 'win32' ? 'where.exe' : 'which';
  const useSubprocessLocator = execProbe !== defaultExecProbe;

  if (harnessId && customBinaryPaths && typeof customBinaryPaths === 'object') {
    const customOverride = String(customBinaryPaths[harnessId] || '').trim();
    if (customOverride) {
      if (customOverride.includes('\\') || customOverride.includes('/')) {
        if (existsSync(customOverride)) return customOverride;
      } else {
        const resolvedOverride = resolveBinaryFromPath(customOverride, {
          env,
          platform,
          existsSync,
          extraDirs: extraScanDirs,
          fallbackDirs: expandedDirs,
        });
        if (resolvedOverride) return resolvedOverride;
      }
    }
  }

  for (const candidate of candidates) {
    const clean = String(candidate || '').trim();
    if (!clean) continue;

    if (clean.includes('\\') || clean.includes('/')) {
      if (existsSync(clean)) return clean;
      continue;
    }

    if (extraScanDirs.length > 0) {
      const fromUserExtra = resolveBinaryInDirs(clean, extraScanDirs, { platform, existsSync });
      if (fromUserExtra) return fromUserExtra;
    }

    if (useSubprocessLocator) {
      const res = await execProbe(locator, [clean], { env, platform, timeoutMs });
      if (res && res.code === 0) {
        const picked = pickBestResolvedPath(res.stdout, platform);
        if (picked) return picked;
      }
    }

    const fromPathOrExpanded = resolveBinaryFromPath(clean, {
      env,
      platform,
      existsSync,
      fallbackDirs: expandedDirs,
    });
    if (fromPathOrExpanded) return fromPathOrExpanded;
  }

  return '';
}

function extractVersion(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = VERSION_LINE_RE.exec(line);
    if (match) {
      return redactSensitive(line.slice(0, 120));
    }
  }
  return lines[0] ? redactSensitive(lines[0].slice(0, 120)) : '';
}

function joinHome(homeDir, platform, ...segments) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  return pathMod.join(homeDir, ...segments);
}

function hasAnyExistingDir(dirs, existsSync) {
  return dirs.some((dir) => Boolean(dir) && existsSync(dir));
}

function normalizeLocalBaseUrl(rawUrl, defaultUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return defaultUrl;
  let normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  normalized = normalized.replace(/\/\/0\.0\.0\.0(?=[:/]|$)/, '//127.0.0.1').replace(/\/+$/, '');
  return normalized;
}

async function fetchJsonWithShortTimeout(url, { fetchImpl, timeoutMs = 600 } = {}) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== 'function') {
    return { ok: false, data: null, error: 'fetch unavailable' };
  }

  const controller = new AbortController();
  let timeoutId = null;
  const timeoutPromise = new Promise((resolve) => {
    timeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
      resolve({ ok: false, data: null, timedOut: true, error: 'timeout' });
    }, timeoutMs);
  });

  const requestPromise = (async () => {
    try {
      const res = await fn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res || !res.ok) {
        return { ok: false, data: null, status: res?.status || 0, error: `HTTP ${res?.status || 0}` };
      }
      const data = await res.json();
      return { ok: true, data, status: res.status };
    } catch (err) {
      return { ok: false, data: null, error: String(err?.message || err) };
    }
  })();

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function probeOllamaHarness(descriptor, ctx) {
  const { env, execProbe, platform, timeoutMs, shouldProbeLocalHttp, fetchImpl, ollamaBaseUrl } = ctx;
  const configuredBin =
    descriptor.binEnvKey && hasEnvVar(env, descriptor.binEnvKey) ? String(env[descriptor.binEnvKey]).trim() : '';
  const candidates = configuredBin ? [configuredBin, ...descriptor.binaries] : [...descriptor.binaries];
  const binaryPath = await locateBinary(candidates, { ...ctx, harnessId: descriptor.id });

  const baseHost = normalizeLocalBaseUrl(
    ollamaBaseUrl || readNonSecretConfigValue(env, 'OLLAMA_HOST'),
    'http://127.0.0.1:11434',
  ).replace(/\/v1$/i, '');

  let httpModels = [];
  let httpOnline = false;

  if (shouldProbeLocalHttp) {
    const tagsRes = await fetchJsonWithShortTimeout(`${baseHost}/api/tags`, {
      fetchImpl,
      timeoutMs: Math.min(600, timeoutMs),
    });
    if (tagsRes.ok && tagsRes.data && typeof tagsRes.data === 'object') {
      httpOnline = true;
      const list = Array.isArray(tagsRes.data.models) ? tagsRes.data.models : [];
      for (const item of list) {
        const modelName = String(item?.name || item?.model || '').trim();
        if (modelName && !httpModels.includes(modelName)) {
          httpModels.push(modelName);
        }
      }
    }
  }

  let version = '';
  if (binaryPath) {
    const verRes = await execProbe(binaryPath, ['--version'], { env, platform, timeoutMs });
    if (verRes && verRes.code === 0) {
      version = extractVersion(verRes.stdout, verRes.stderr);
    }
  }

  if (httpOnline && httpModels.length > 0) {
    updateRuntimeModelCatalog('ollama', httpModels, { defaultModel: httpModels[0], replaceStatic: true });
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'openai-compatible',
      installed: true,
      ready: true,
      binaryPath,
      resolvedBinPath: binaryPath,
      baseUrl: `${baseHost}/v1`,
      defaultModel: httpModels[0],
      version: version || 'HTTP 11434',
      reason: redactSensitive(`Ollama 本地服务在线，已识别 ${httpModels.length} 个本地模型（${httpModels.slice(0, 3).join(', ')}）`),
      availableModels: httpModels,
      capabilities: { ...descriptor.capabilities },
    };
  }

  if (httpOnline && httpModels.length === 0) {
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'openai-compatible',
      installed: true,
      ready: false,
      binaryPath,
      resolvedBinPath: binaryPath,
      baseUrl: `${baseHost}/v1`,
      version: version || 'HTTP 11434',
      reason: 'Ollama 本地服务已启动，但尚未拉取模型，请先运行 ollama pull qwen2.5-coder',
      capabilities: { ...descriptor.capabilities },
    };
  }

  if (binaryPath) {
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'openai-compatible',
      installed: true,
      ready: false,
      binaryPath,
      resolvedBinPath: binaryPath,
      baseUrl: `${baseHost}/v1`,
      version,
      reason: '已安装 Ollama，请先启动本地服务（ollama serve）并拉取模型',
      capabilities: { ...descriptor.capabilities },
    };
  }

  return {
    id: descriptor.id,
    name: descriptor.name,
    vendor: descriptor.vendor,
    region: descriptor.region,
    kind: 'openai-compatible',
    installed: false,
    ready: false,
    binaryPath: '',
    resolvedBinPath: '',
    version: '',
    reason: '未检测到 Ollama 本地服务或可执行文件',
    capabilities: { ...descriptor.capabilities },
  };
}

async function probeLmStudioHarness(descriptor, ctx) {
  const { env, execProbe, platform, timeoutMs, shouldProbeLocalHttp, fetchImpl, lmstudioBaseUrl } = ctx;
  const configuredBin =
    descriptor.binEnvKey && hasEnvVar(env, descriptor.binEnvKey) ? String(env[descriptor.binEnvKey]).trim() : '';
  const candidates = configuredBin ? [configuredBin, ...descriptor.binaries] : [...descriptor.binaries];
  const binaryPath = await locateBinary(candidates, { ...ctx, harnessId: descriptor.id });

  const baseHost = normalizeLocalBaseUrl(
    lmstudioBaseUrl || readNonSecretConfigValue(env, 'LMSTUDIO_HOST'),
    'http://127.0.0.1:1234',
  ).replace(/\/v1$/i, '');

  let httpModels = [];
  let httpOnline = false;

  if (shouldProbeLocalHttp) {
    const modelsRes = await fetchJsonWithShortTimeout(`${baseHost}/v1/models`, {
      fetchImpl,
      timeoutMs: Math.min(600, timeoutMs),
    });
    if (modelsRes.ok && modelsRes.data && typeof modelsRes.data === 'object') {
      httpOnline = true;
      const list = Array.isArray(modelsRes.data.data)
        ? modelsRes.data.data
        : Array.isArray(modelsRes.data.models)
          ? modelsRes.data.models
          : [];
      for (const item of list) {
        const modelId = String(item?.id || item?.name || '').trim();
        if (modelId && !httpModels.includes(modelId)) {
          httpModels.push(modelId);
        }
      }
    }
  }

  let version = '';
  if (binaryPath) {
    const verRes = await execProbe(binaryPath, ['--version'], { env, platform, timeoutMs });
    if (verRes && verRes.code === 0) {
      version = extractVersion(verRes.stdout, verRes.stderr);
    }
  }

  if (httpOnline && httpModels.length > 0) {
    updateRuntimeModelCatalog('lmstudio', httpModels, { defaultModel: httpModels[0], replaceStatic: true });
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'openai-compatible',
      installed: true,
      ready: true,
      binaryPath,
      resolvedBinPath: binaryPath,
      baseUrl: `${baseHost}/v1`,
      defaultModel: httpModels[0],
      version: version || 'HTTP 1234',
      reason: redactSensitive(`LM Studio 本地服务在线，已加载 ${httpModels.length} 个本地模型（${httpModels.slice(0, 3).join(', ')}）`),
      availableModels: httpModels,
      capabilities: { ...descriptor.capabilities },
    };
  }

  if (httpOnline && httpModels.length === 0) {
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'openai-compatible',
      installed: true,
      ready: false,
      binaryPath,
      resolvedBinPath: binaryPath,
      baseUrl: `${baseHost}/v1`,
      version: version || 'HTTP 1234',
      reason: 'LM Studio 本地服务已开启，但尚未加载模型',
      capabilities: { ...descriptor.capabilities },
    };
  }

  if (binaryPath) {
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'openai-compatible',
      installed: true,
      ready: false,
      binaryPath,
      resolvedBinPath: binaryPath,
      baseUrl: `${baseHost}/v1`,
      version,
      reason: '已安装 LM Studio，请开启本地服务端口 1234 并加载模型',
      capabilities: { ...descriptor.capabilities },
    };
  }

  return {
    id: descriptor.id,
    name: descriptor.name,
    vendor: descriptor.vendor,
    region: descriptor.region,
    kind: 'openai-compatible',
    installed: false,
    ready: false,
    binaryPath: '',
    resolvedBinPath: '',
    version: '',
    reason: '未检测到 LM Studio 本地服务或 lms 命令',
    capabilities: { ...descriptor.capabilities },
  };
}

function probePureApiProvider(descriptor, env) {
  const spec = DIRECT_API_PROVIDER_SPECS[descriptor.id];
  const matchedKey = spec?.apiKeyEnvKeys?.find((k) => hasEnvVar(env, k)) || '';
  if (matchedKey) {
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: spec.kind,
      installed: true,
      ready: true,
      binaryPath: '',
      resolvedBinPath: '',
      baseUrl: spec.baseUrl,
      apiKeyEnv: matchedKey,
      defaultModel: spec.defaultModel,
      version: 'API',
      reason: `检测到 ${matchedKey} 环境变量已配置（直连 API）`,
      availableModels: [...spec.models],
      capabilities: { ...descriptor.capabilities },
    };
  }
  const primaryKey = spec?.apiKeyEnvKeys?.[0] || 'API_KEY';
  return {
    id: descriptor.id,
    name: descriptor.name,
    vendor: descriptor.vendor,
    region: descriptor.region,
    kind: spec?.kind || 'openai-compatible',
    installed: false,
    ready: false,
    binaryPath: '',
    resolvedBinPath: '',
    version: '',
    reason: `未配置 ${primaryKey} 环境变量`,
    capabilities: { ...descriptor.capabilities },
  };
}

function checkDeclarativeCliReadiness({ env, existsSync, envKeys = [], paths = [], loginHint = '' }) {
  if (envKeys.some((k) => hasEnvVar(env, k))) {
    return { ready: true, reason: '检测到对应环境变量密钥已配置' };
  }
  if (hasAnyExistingDir(paths, existsSync)) {
    return { ready: true, reason: '检测到本地登录配置目录' };
  }
  return { ready: false, reason: loginHint || '还没登录，登录账号后就能用' };
}

async function probeReadiness(
  descriptor,
  binaryPath,
  versionOk,
  { env, execProbe, platform, existsSync, readFileSync = fs.readFileSync, homeDir, timeoutMs },
) {
  const id = descriptor.id;
  const appData = env?.APPDATA || joinHome(homeDir, platform, 'AppData', 'Roaming');
  const localAppData = env?.LOCALAPPDATA || joinHome(homeDir, platform, 'AppData', 'Local');

  if (id === 'agy') {
    const modelsRes = await execProbe(binaryPath, ['models'], { env, platform, timeoutMs });
    const combined = `${modelsRes?.stdout || ''}\n${modelsRes?.stderr || ''}`;
    if (modelsRes && modelsRes.code === 0 && modelsRes.stdout.trim() && !AUTH_FAILURE_RE.test(combined)) {
      const parsedAgy = parseAgyModelsOutput(modelsRes.stdout);
      if (parsedAgy.rawSlugs.length > 0) {
        updateAgyModelsCacheFromOutput(modelsRes.stdout);
      }
      return {
        ready: true,
        reason: '模型列表探测通过（agy models）',
        discoveredModels: parsedAgy.rawSlugs,
      };
    }
    if (AUTH_FAILURE_RE.test(combined)) {
      return { ready: false, reason: '未登录或会话已过期，请先登录 Antigravity' };
    }
    const agyDirs = [
      joinHome(homeDir, platform, '.gemini', 'antigravity-cli'),
      joinHome(homeDir, platform, '.gemini', 'antigravity'),
    ];
    if (hasAnyExistingDir(agyDirs, existsSync)) {
      return { ready: true, reason: '已安装且检测到 Antigravity 本地配置目录' };
    }
    return { ready: false, reason: '未检测到 Antigravity 登录态，请先打开 Antigravity 登录账号' };
  }

  if (id === 'codex') {
    const arkInfo = detectCarrierArkCodingPlan('codex', { env });
    const arkSuffix = arkInfo.detected
      ? `；已接入火山方舟 Coding Plan${arkInfo.models.length ? `（${arkInfo.models.slice(0, 3).join(', ')}）` : ''}`
      : '';
    const statusRes = await execProbe(binaryPath, ['login', 'status'], { env, platform, timeoutMs });
    const combined = `${statusRes?.stdout || ''}\n${statusRes?.stderr || ''}`;
    if (statusRes && statusRes.code === 0 && !AUTH_FAILURE_RE.test(combined)) {
      return { ready: true, reason: `已登录（codex login status 通过）${arkSuffix}`, arkCodingPlan: arkInfo };
    }
    if (arkInfo.detected) {
      return { ready: true, reason: `已接入火山方舟 Coding Plan（${arkInfo.via}）`, arkCodingPlan: arkInfo };
    }
    if (hasEnvVar(env, 'OPENAI_API_KEY')) {
      return { ready: true, reason: '检测到 OPENAI_API_KEY 环境变量已配置', arkCodingPlan: arkInfo };
    }
    return { ready: false, reason: 'Codex 还没登录，登录账号后就能用', arkCodingPlan: arkInfo };
  }

  if (id === 'claude') {
    const arkInfo = detectCarrierArkCodingPlan('claude', { env });
    const arkSuffix = arkInfo.detected
      ? `；已接入火山方舟 Coding Plan${arkInfo.models.length ? `（${arkInfo.models.slice(0, 3).join(', ')}）` : ''}`
      : '';
    const envKeys = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
    ];
    if (envKeys.some((k) => hasEnvVar(env, k))) {
      return { ready: true, reason: `检测到 Anthropic/Claude 环境变量已配置${arkSuffix}`, arkCodingPlan: arkInfo };
    }
    if (arkInfo.detected) {
      return { ready: true, reason: `已接入火山方舟 Coding Plan（${arkInfo.via}）`, arkCodingPlan: arkInfo };
    }
    const statusRes = await execProbe(binaryPath, ['auth', 'status'], {
      env,
      platform,
      timeoutMs: Math.min(timeoutMs, 2500),
    });
    const statusOut = String(statusRes?.stdout || '').trim();
    const statusCombined = `${statusOut}\n${statusRes?.stderr || ''}`;
    if (statusOut.startsWith('{') && statusOut.endsWith('}')) {
      try {
        const parsedAuth = JSON.parse(statusOut);
        if (parsedAuth && typeof parsedAuth === 'object') {
          if (parsedAuth.loggedIn === false) {
            return {
              ready: false,
              reason: 'Claude 还没登录，登录账号后就能用',
              arkCodingPlan: arkInfo,
            };
          }
          if (parsedAuth.loggedIn === true) {
            const expMs = parsedAuth.loginExpiresAt ? Date.parse(String(parsedAuth.loginExpiresAt)) : NaN;
            if (Number.isFinite(expMs) && expMs < Date.now()) {
              return {
                ready: false,
                reason: 'Claude 登录状态已过期，重新登录一下就能用',
                arkCodingPlan: arkInfo,
              };
            }
            return {
              ready: true,
              reason: `已登录（claude auth status 通过）${arkSuffix}`,
              arkCodingPlan: arkInfo,
            };
          }
        }
      } catch {
        // fall through to text check
      }
    }
    if (AUTH_FAILURE_RE.test(statusCombined)) {
      return {
        ready: false,
        reason: 'Claude 还没登录，登录账号后就能用',
        arkCodingPlan: arkInfo,
      };
    }
    if (existsSync(joinHome(homeDir, platform, '.claude'))) {
      return { ready: true, reason: `检测到 ~/.claude 本地配置目录${arkSuffix}`, arkCodingPlan: arkInfo };
    }
    return {
      ready: false,
      reason: 'Claude 还没登录，登录账号后就能用',
      arkCodingPlan: arkInfo,
    };
  }

  if (id === 'arkcli') {
    const envKeys = ['ARK_API_KEY', 'VOLC_ARK_API_KEY', 'DOUBAO_API_KEY', 'ARK_CODING_PLAN_API_KEY'];
    const arkDirs = [
      joinHome(homeDir, platform, '.arkcli'),
      joinHome(homeDir, platform, '.ark'),
      joinHome(homeDir, platform, '.volcengine'),
      joinHome(homeDir, platform, '.config', 'arkcli'),
    ];
    const configuredModels = matchArkCodingPlanModels(
      [
        readNonSecretConfigValue(env, 'ARK_CODING_PLAN_MODEL'),
        readNonSecretConfigValue(env, 'ARK_MODEL'),
        readNonSecretConfigValue(env, 'DOUBAO_MODEL'),
      ].join('\n'),
    );
    const arkInfo = {
      detected: true,
      models: configuredModels.length > 0 ? configuredModels : [...ARK_CODING_PLAN_MODELS],
      via: 'arkcli',
    };
    if (envKeys.some((k) => hasEnvVar(env, k))) {
      return { ready: true, reason: '已安装 arkcli 且检测到火山方舟环境变量键名已配置', arkCodingPlan: arkInfo };
    }
    if (hasAnyExistingDir(arkDirs, existsSync)) {
      return { ready: true, reason: '已安装 arkcli 且检测到火山方舟本地配置目录', arkCodingPlan: arkInfo };
    }
    return {
      ready: false,
      reason: '豆包编程版已经装好，登录账号后就能用',
      arkCodingPlan: { ...arkInfo, detected: false },
    };
  }

  // P1-2: Never mark gemini ready solely because ~/.gemini exists (Antigravity creates ~/.gemini too!).
  if (id === 'gemini') {
    const envKeys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'];
    if (envKeys.some((k) => hasEnvVar(env, k))) {
      return { ready: true, reason: '检测到 Gemini/Google 环境变量已配置' };
    }
    const oauthPath = joinHome(homeDir, platform, '.gemini', 'oauth_creds.json');
    const accountsPath = joinHome(homeDir, platform, '.gemini', 'google_accounts.json');
    if (existsSync(oauthPath)) {
      try {
        const raw = readFileSync(oauthPath, 'utf8');
        if (raw && raw.trim().startsWith('{')) {
          const meta = JSON.parse(raw);
          const hasTokenField = Boolean(meta?.access_token || meta?.refresh_token || meta?.id_token);
          const expiryMs = typeof meta?.expiry_date === 'number' ? meta.expiry_date : NaN;
          if (!hasTokenField) {
            return { ready: false, reason: 'Gemini 登录状态需要更新，重新登录一下就能用' };
          }
          if (Number.isFinite(expiryMs) && expiryMs > 0 && expiryMs < Date.now()) {
            return { ready: false, reason: 'Gemini 登录状态已过期，重新登录一下就能用' };
          }
        }
      } catch {
        // Synthetic existsSync in unit tests without real file content falls through cleanly.
      }
      return { ready: true, reason: '检测到 Gemini OAuth 登录文件' };
    }
    if (existsSync(accountsPath)) {
      return { ready: true, reason: '检测到 Gemini Google 账号登录文件' };
    }
    return { ready: false, reason: 'Gemini 还没登录，用 Google 账号登录一下就能用' };
  }

  if (id === 'opencode') {
    const modelsRes = await execProbe(binaryPath, ['models'], { env, platform, timeoutMs });
    const combined = `${modelsRes?.stdout || ''}\n${modelsRes?.stderr || ''}`;
    const arkInfo = detectCarrierArkCodingPlan('opencode', {
      env,
      opencodeModelsOutput: modelsRes?.stdout || '',
    });
    const arkSuffix = arkInfo.detected
      ? `；已接入火山方舟 Coding Plan${arkInfo.models.length ? `（${arkInfo.models.slice(0, 3).join(', ')}）` : ''}`
      : '';
    if (modelsRes && modelsRes.code === 0 && modelsRes.stdout.trim() && !AUTH_FAILURE_RE.test(combined)) {
      const discoveredModels = String(modelsRes.stdout || '')
        .split(/\r?\n/)
        .map((line) => redactSensitive(line.trim().split(/\s+/)[0] || ''))
        .filter((token) => Boolean(token) && token.includes('/'))
        .slice(0, 32);
      return {
        ready: true,
        reason: `模型列表探测通过（opencode models）${arkSuffix}`,
        arkCodingPlan: arkInfo,
        discoveredModels,
      };
    }
    const openCodeDirs = [
      joinHome(homeDir, platform, '.config', 'opencode'),
      joinHome(homeDir, platform, '.local', 'share', 'opencode'),
      joinHome(homeDir, platform, '.opencode'),
    ];
    if (hasAnyExistingDir(openCodeDirs, existsSync)) {
      return {
        ready: true,
        reason: `检测到 OpenCode 本地配置目录${arkSuffix}`,
        arkCodingPlan: arkInfo,
      };
    }
    return {
      ready: false,
      reason: 'OpenCode 还没登录，登录模型账号后就能用',
      arkCodingPlan: arkInfo,
    };
  }

  if (id === 'qwen') {
    if (existsSync(joinHome(homeDir, platform, '.qwen'))) {
      return { ready: true, reason: '检测到 ~/.qwen 本地配置目录' };
    }
    const envKeys = ['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY'];
    if (envKeys.some((k) => hasEnvVar(env, k))) {
      return { ready: true, reason: '检测到通义千问相关环境变量已配置' };
    }
    return { ready: false, reason: '通义千问还没登录，登录账号后就能用' };
  }

  if (id === 'kimi') {
    if (existsSync(joinHome(homeDir, platform, '.kimi'))) {
      return { ready: true, reason: '检测到 ~/.kimi 本地配置目录' };
    }
    const envKeys = ['KIMI_API_KEY', 'MOONSHOT_API_KEY'];
    if (envKeys.some((k) => hasEnvVar(env, k))) {
      return { ready: true, reason: '检测到 Kimi/Moonshot 环境变量已配置' };
    }
    return { ready: false, reason: 'Kimi 还没登录，登录账号后就能用' };
  }

  // P1-2: Strict config/auth check for qoder, omp, and pi (no bare --version false positives).
  if (id === 'qoder') {
    if (!versionOk) {
      return { ready: false, reason: '已找到 qoder 但版本探测失败' };
    }
    return checkDeclarativeCliReadiness({
      env,
      existsSync,
      envKeys: ['QODER_API_KEY', 'QODER_TOKEN'],
      paths: [joinHome(homeDir, platform, '.qoder'), joinHome(homeDir, platform, '.config', 'qoder')],
      loginHint: '已经装好，登录账号后就能用',
    });
  }

  if (id === 'omp') {
    if (!versionOk) {
      return { ready: false, reason: '已找到 omp 但版本探测失败' };
    }
    return checkDeclarativeCliReadiness({
      env,
      existsSync,
      envKeys: ['OMP_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
      paths: [joinHome(homeDir, platform, '.omp'), joinHome(homeDir, platform, '.config', 'omp')],
      loginHint: '已经装好，登录模型账号后就能用',
    });
  }

  if (id === 'pi') {
    if (!versionOk) {
      return { ready: false, reason: '已找到 pi 但版本探测失败' };
    }
    return checkDeclarativeCliReadiness({
      env,
      existsSync,
      envKeys: ['PI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
      paths: [joinHome(homeDir, platform, '.pi'), joinHome(homeDir, platform, '.config', 'pi')],
      loginHint: '已经装好，登录模型账号后就能用',
    });
  }

  const declarativeMap = {
    hermes: {
      envKeys: ['NOUS_API_KEY', 'HERMES_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      paths: [joinHome(homeDir, platform, '.hermes'), joinHome(homeDir, platform, '.config', 'hermes')],
      loginHint: '已经装好，完成登录配置后就能用',
    },
    grok: {
      envKeys: ['XAI_API_KEY', 'GROK_API_KEY'],
      paths: [joinHome(homeDir, platform, '.grok'), joinHome(homeDir, platform, '.config', 'grok')],
      loginHint: '已经装好，登录账号后就能用',
    },
    'cursor-agent': {
      envKeys: ['CURSOR_API_KEY'],
      paths: [joinHome(homeDir, platform, '.cursor'), joinHome(homeDir, platform, '.config', 'cursor')],
      loginHint: '请打开 Cursor 登录账号，或配置 CURSOR_API_KEY',
    },
    copilot: {
      envKeys: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
      paths: [
        joinHome(homeDir, platform, '.copilot'),
        joinHome(homeDir, platform, '.config', 'github-copilot'),
        appData ? path.win32.join(String(appData), 'GitHub CLI') : '',
        joinHome(homeDir, platform, '.config', 'gh'),
      ],
      loginHint: '已经装好，登录 GitHub 账号后就能用',
    },
    aider: {
      envKeys: [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'DEEPSEEK_API_KEY',
        'GEMINI_API_KEY',
        'OPENROUTER_API_KEY',
        'DASHSCOPE_API_KEY',
        'AIDER_OPENAI_API_KEY',
        'AIDER_ANTHROPIC_API_KEY',
      ],
      paths: [joinHome(homeDir, platform, '.aider.conf.yml'), joinHome(homeDir, platform, '.aider')],
      loginHint: '请先为 Aider 配置模型密钥或 ~/.aider.conf.yml',
    },
    goose: {
      envKeys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'DATABRICKS_HOST'],
      paths: [
        joinHome(homeDir, platform, '.config', 'goose'),
        appData ? path.win32.join(String(appData), 'Block', 'goose') : '',
      ],
      loginHint: '已经装好，完成模型设置后就能用',
    },
    cline: {
      envKeys: ['CLINE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY'],
      paths: [joinHome(homeDir, platform, '.cline')],
      loginHint: '已经装好，登录账号后就能用',
    },
    roo: {
      envKeys: ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ROO_API_KEY'],
      paths: [joinHome(homeDir, platform, '.roo'), joinHome(homeDir, platform, '.config', 'roo')],
      loginHint: '已经装好，登录账号后就能用',
    },
    kilocode: {
      envKeys: ['KILOCODE_API_KEY', 'KILO_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY'],
      paths: [
        joinHome(homeDir, platform, '.kilocode'),
        joinHome(homeDir, platform, '.config', 'kilo'),
        joinHome(homeDir, platform, '.kilo'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    openhands: {
      envKeys: ['LLM_API_KEY', 'OPENHANDS_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      paths: [joinHome(homeDir, platform, '.openhands'), joinHome(homeDir, platform, '.openhands-state')],
      loginHint: '已经装好，完成初始化后就能用',
    },
    auggie: {
      envKeys: ['AUGMENT_SESSION_AUTH', 'AUGMENT_API_TOKEN'],
      paths: [joinHome(homeDir, platform, '.augment')],
      loginHint: '已经装好，登录账号后就能用',
    },
    droid: {
      envKeys: ['FACTORY_API_KEY'],
      paths: [joinHome(homeDir, platform, '.factory')],
      loginHint: '已经装好，登录账号后就能用',
    },
    amp: {
      envKeys: ['AMP_API_KEY', 'SRC_ACCESS_TOKEN'],
      paths: [
        joinHome(homeDir, platform, '.config', 'amp'),
        joinHome(homeDir, platform, '.local', 'share', 'amp'),
        joinHome(homeDir, platform, '.amp'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    crush: {
      envKeys: ['HYPER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'ZAI_API_KEY', 'MINIMAX_API_KEY'],
      paths: [
        joinHome(homeDir, platform, '.local', 'share', 'crush'),
        joinHome(homeDir, platform, '.config', 'crush'),
        joinHome(homeDir, platform, '.crush'),
      ],
      loginHint: '已经装好，登录模型账号后就能用',
    },
    cn: {
      envKeys: ['CONTINUE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      paths: [joinHome(homeDir, platform, '.continue')],
      loginHint: '已经装好，登录账号后就能用',
    },
    vibe: {
      envKeys: ['MISTRAL_API_KEY'],
      paths: [joinHome(homeDir, platform, '.vibe'), joinHome(homeDir, platform, '.config', 'vibe')],
      loginHint: '已经装好，登录账号后就能用',
    },
    kiro: {
      envKeys: ['KIRO_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_BEARER_TOKEN'],
      paths: [
        joinHome(homeDir, platform, '.kiro'),
        joinHome(homeDir, platform, '.aws', 'sso', 'cache'),
        joinHome(homeDir, platform, '.local', 'share', 'amazon-q'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    junie: {
      envKeys: ['JUNIE_API_KEY'],
      paths: [joinHome(homeDir, platform, '.junie')],
      loginHint: '已经装好，登录账号后就能用',
    },
    jules: {
      envKeys: ['JULES_API_KEY', 'GOOGLE_API_KEY'],
      paths: [joinHome(homeDir, platform, '.jules'), joinHome(homeDir, platform, '.config', 'jules')],
      loginHint: '已经装好，用 Google 账号登录后就能用',
    },
    devin: {
      envKeys: ['DEVIN_API_KEY'],
      paths: [joinHome(homeDir, platform, '.devin'), joinHome(homeDir, platform, '.config', 'devin')],
      loginHint: '已经装好，登录账号后就能用',
    },
    rovodev: {
      envKeys: ['ROVODEV_API_KEY', 'ATLASSIAN_API_TOKEN'],
      paths: [joinHome(homeDir, platform, '.rovodev'), joinHome(homeDir, platform, '.config', 'acli')],
      loginHint: '已经装好，登录账号后就能用',
    },
    autohand: {
      envKeys: ['AUTOHAND_API_KEY', 'AUTOHAND_AI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY'],
      paths: [joinHome(homeDir, platform, '.autohand')],
      loginHint: '已经装好，登录账号后就能用',
    },
    codebuff: {
      envKeys: ['CODEBUFF_API_KEY'],
      paths: [
        joinHome(homeDir, platform, '.config', 'manicode'),
        joinHome(homeDir, platform, '.codebuff'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    letta: {
      envKeys: ['LETTA_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      paths: [joinHome(homeDir, platform, '.letta')],
      loginHint: '已经装好，登录账号后就能用',
    },
    plandex: {
      envKeys: ['PLANDEX_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'],
      paths: [joinHome(homeDir, platform, '.plandex'), joinHome(homeDir, platform, '.plandex-home')],
      loginHint: '已经装好，登录账号后就能用',
    },
    openclaw: {
      envKeys: ['OPENCLAW_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      paths: [joinHome(homeDir, platform, '.openclaw'), joinHome(homeDir, platform, '.config', 'openclaw')],
      loginHint: '已经装好，登录账号后就能用',
    },
    codebuddy: {
      envKeys: ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'],
      paths: [joinHome(homeDir, platform, '.codebuddy'), joinHome(homeDir, platform, '.config', 'codebuddy')],
      loginHint: '已经装好，登录账号后就能用',
    },
    workbuddy: {
      envKeys: ['WORKBUDDY_API_KEY', 'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'],
      paths: [
        joinHome(homeDir, platform, '.workbuddy'),
        joinHome(homeDir, platform, '.codebuddy'),
        joinHome(homeDir, platform, '.config', 'workbuddy'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    iflow: {
      envKeys: ['IFLOW_API_KEY', 'DASHSCOPE_API_KEY'],
      paths: [joinHome(homeDir, platform, '.iflow'), joinHome(homeDir, platform, '.config', 'iflow')],
      loginHint: '已经装好，登录账号后就能用',
    },
    bl: {
      envKeys: ['DASHSCOPE_API_KEY', 'BAILIAN_API_KEY', 'BAILIAN_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_ID'],
      paths: [
        joinHome(homeDir, platform, '.bailian'),
        joinHome(homeDir, platform, '.config', 'bailian'),
        joinHome(homeDir, platform, '.alibabacloud'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    trae: {
      envKeys: ['TRAE_API_KEY', 'DOUBAO_API_KEY', 'ARK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
      paths: [
        joinHome(homeDir, platform, '.trae'),
        joinHome(homeDir, platform, '.trae-cn'),
        joinHome(homeDir, platform, '.config', 'trae'),
      ],
      loginHint: '请先登录 Trae 账号或配置模型密钥',
    },
    zcode: {
      envKeys: ['ZCODE_API_KEY', 'ZHIPU_API_KEY', 'ZAI_API_KEY', 'BIGMODEL_API_KEY'],
      paths: [joinHome(homeDir, platform, '.zcode'), joinHome(homeDir, platform, '.config', 'zcode')],
      loginHint: '已经装好，登录账号后就能用',
    },
    mimo: {
      envKeys: ['MIMO_API_KEY', 'XIAOMI_API_KEY', 'MIMOCODE_CONSOLE_TOKEN', 'MIMOCODE_AUTH_CONTENT'],
      paths: [
        joinHome(homeDir, platform, '.config', 'mimocode'),
        joinHome(homeDir, platform, '.local', 'share', 'mimocode'),
        localAppData ? path.win32.join(String(localAppData), 'mimocode') : '',
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    'minimax-code': {
      envKeys: ['MINIMAX_API_KEY', 'MCODE_PROVIDER_API_KEY'],
      paths: [joinHome(homeDir, platform, '.minimax'), joinHome(homeDir, platform, '.minimax-code')],
      loginHint: '已经装好，登录账号后就能用',
    },
    codearts: {
      envKeys: ['CODEARTS_CLI_AK', 'CODEARTS_API_KEY', 'HUAWEICLOUD_SDK_AK'],
      paths: [
        joinHome(homeDir, platform, '.codearts'),
        joinHome(homeDir, platform, '.config', 'codearts'),
        joinHome(homeDir, platform, '.kooCli'),
      ],
      loginHint: '已经装好，登录账号后就能用',
    },
    comate: {
      envKeys: ['COMATE_LICENSE', 'COMATE_API_KEY', 'QIANFAN_API_KEY'],
      paths: [joinHome(homeDir, platform, '.comate')],
      loginHint: '已经装好，登录账号后就能用',
    },
  };

  if (id === 'kiro') {
    const kiroEnvKeys = ['KIRO_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_BEARER_TOKEN'];
    if (kiroEnvKeys.some((k) => hasEnvVar(env, k))) {
      return { ready: true, reason: '检测到 Kiro/AWS 环境变量已配置' };
    }
    const whoamiRes = await execProbe(binaryPath, ['whoami'], {
      env,
      platform,
      timeoutMs: Math.min(timeoutMs, 3000),
    });
    const whoamiCombined = `${whoamiRes?.stdout || ''}\n${whoamiRes?.stderr || ''}`.trim();
    if (whoamiRes && !whoamiRes.timedOut) {
      if (AUTH_FAILURE_RE.test(whoamiCombined)) {
        return { ready: false, reason: 'Kiro 尚未登录，已经装好，登录账号后就能用' };
      }
      if (whoamiRes.code === 0 && whoamiCombined) {
        return { ready: true, reason: '已登录（kiro-cli whoami 通过）' };
      }
    }
    return checkDeclarativeCliReadiness({
      env,
      existsSync,
      ...declarativeMap.kiro,
    });
  }

  if (id === 'goose' && readNonSecretConfigValue(env, 'GOOSE_PROVIDER')) {
    return { ready: true, reason: '检测到 GOOSE_PROVIDER 已配置' };
  }

  if (declarativeMap[id]) {
    return checkDeclarativeCliReadiness({
      env,
      existsSync,
      ...declarativeMap[id],
    });
  }

  return { ready: false, reason: '还没登录，登录账号后就能用' };
}

async function probeCustomConfigEntry(entry, ctx) {
  const { env, execProbe, platform, timeoutMs } = ctx;

  if (entry.kind === 'custom-cli') {
    const cmdCandidates = [entry.binPath, extractCommandHead(entry.argsTemplate)].filter(Boolean);
    const binaryPath = await locateBinary(cmdCandidates, { ...ctx, harnessId: entry.id });
    if (!binaryPath) {
      return {
        id: entry.id,
        name: entry.label,
        label: entry.label,
        vendor: entry.vendor,
        region: entry.region,
        kind: entry.kind,
        isCustom: true,
        installed: false,
        ready: false,
        binaryPath: '',
        resolvedBinPath: '',
        version: '',
        reason: '未找到自定义命令可执行文件',
        capabilities: { ...entry.capabilities },
      };
    }

    const verRes = await execProbe(binaryPath, ['--version'], { env, platform, timeoutMs });
    const version = verRes && verRes.code === 0 ? extractVersion(verRes.stdout, verRes.stderr) : '';
    return {
      id: entry.id,
      name: entry.label,
      label: entry.label,
      vendor: entry.vendor,
      region: entry.region,
      kind: entry.kind,
      isCustom: true,
      installed: true,
      ready: true,
      binaryPath,
      resolvedBinPath: binaryPath,
      defaultModel: entry.defaultModel,
      availableModels: entry.models,
      version,
      reason: '自定义命令行工具已就绪',
      capabilities: { ...entry.capabilities },
    };
  }

  if (!entry.baseUrl) {
    return {
      id: entry.id,
      name: entry.label,
      label: entry.label,
      vendor: entry.vendor,
      region: entry.region,
      kind: entry.kind,
      isCustom: true,
      installed: false,
      ready: false,
      binaryPath: '',
      resolvedBinPath: '',
      version: '',
      reason: '自定义接口缺少服务地址',
      capabilities: { ...entry.capabilities },
    };
  }

  if (entry.apiKeyEnv && !entry.hasInlineApiKey && !hasEnvVar(env, entry.apiKeyEnv)) {
    return {
      id: entry.id,
      name: entry.label,
      label: entry.label,
      vendor: entry.vendor,
      region: entry.region,
      kind: entry.kind,
      isCustom: true,
      installed: true,
      ready: false,
      binaryPath: '',
      resolvedBinPath: '',
      baseUrl: entry.baseUrl,
      defaultModel: entry.defaultModel,
      availableModels: entry.models,
      version: 'API',
      reason: `未配置 ${entry.apiKeyEnv} 环境变量`,
      capabilities: { ...entry.capabilities },
    };
  }

  if (entry.presetId && !entry.hasInlineApiKey && !isLoopbackApiUrl(entry.baseUrl)) {
    return {
      id: entry.id,
      name: entry.label,
      label: entry.label,
      vendor: entry.vendor,
      region: entry.region,
      kind: entry.kind,
      isCustom: true,
      installed: true,
      ready: false,
      binaryPath: '',
      resolvedBinPath: '',
      baseUrl: entry.baseUrl,
      defaultModel: entry.defaultModel,
      availableModels: entry.models,
      version: 'API',
      reason: '尚未配置接口密钥',
      capabilities: { ...entry.capabilities },
    };
  }

  return {
    id: entry.id,
    name: entry.label,
    label: entry.label,
    vendor: entry.vendor,
    region: entry.region,
    kind: entry.kind,
    isCustom: true,
    installed: true,
    ready: true,
    binaryPath: '',
    resolvedBinPath: '',
    baseUrl: entry.baseUrl,
    defaultModel: entry.defaultModel,
    availableModels: entry.models,
    version: 'API',
    reason: redactSensitive(`已配置自定义接口（${entry.baseUrl}）`),
    capabilities: { ...entry.capabilities },
  };
}

async function probeSingleHarness(descriptor, ctx) {
  const { env, execProbe, platform, existsSync, homeDir, timeoutMs } = ctx;

  if (descriptor.id === 'ollama') {
    return probeOllamaHarness(descriptor, ctx);
  }
  if (descriptor.id === 'lmstudio') {
    return probeLmStudioHarness(descriptor, ctx);
  }

  if (
    descriptor.kind === 'openai-compatible' &&
    descriptor.binaries.length === 0 &&
    DIRECT_API_PROVIDER_SPECS[descriptor.id]
  ) {
    return probePureApiProvider(descriptor, env);
  }

  if (descriptor.id === 'custom') {
    if (!hasEnvVar(env, 'CUSTOM_HARNESS_CMD')) {
      return {
        id: descriptor.id,
        name: descriptor.name,
        vendor: descriptor.vendor,
        region: descriptor.region,
        kind: descriptor.kind,
        installed: false,
        ready: false,
        binaryPath: '',
        resolvedBinPath: '',
        version: '',
        reason: '未配置 CUSTOM_HARNESS_CMD 环境变量',
        capabilities: { ...descriptor.capabilities },
      };
    }

    const cmdHead = extractCommandHead(env.CUSTOM_HARNESS_CMD);
    const binaryPath = cmdHead ? await locateBinary([cmdHead], { ...ctx, harnessId: descriptor.id }) : '';
    if (!binaryPath) {
      return {
        id: descriptor.id,
        name: descriptor.name,
        vendor: descriptor.vendor,
        region: descriptor.region,
        kind: descriptor.kind,
        installed: false,
        ready: false,
        binaryPath: '',
        resolvedBinPath: '',
        version: '',
        reason: 'CUSTOM_HARNESS_CMD 指定的命令未在 PATH 中找到',
        capabilities: { ...descriptor.capabilities },
      };
    }

    const verRes = await execProbe(binaryPath, ['--version'], { env, platform, timeoutMs });
    const version = verRes && verRes.code === 0 ? extractVersion(verRes.stdout, verRes.stderr) : '';
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: descriptor.kind,
      installed: true,
      ready: true,
      binaryPath,
      resolvedBinPath: binaryPath,
      version,
      reason: '已配置 CUSTOM_HARNESS_CMD 且可执行文件可用',
      capabilities: { ...descriptor.capabilities },
    };
  }

  const configuredBin =
    descriptor.binEnvKey && hasEnvVar(env, descriptor.binEnvKey) ? String(env[descriptor.binEnvKey]).trim() : '';
  const candidates = configuredBin ? [configuredBin, ...descriptor.binaries] : [...descriptor.binaries];
  const binaryPath = await locateBinary(candidates, { ...ctx, harnessId: descriptor.id });

  if (!binaryPath) {
    if (descriptor.id === 'deepseek') {
      return probePureApiProvider(descriptor, env);
    }
    if (descriptor.id === 'glm') {
      const anthropicBase = readNonSecretConfigValue(env, 'ANTHROPIC_BASE_URL');
      if (isZhipuEndpointUrl(anthropicBase) && (hasEnvVar(env, 'ANTHROPIC_API_KEY') || hasEnvVar(env, 'ANTHROPIC_AUTH_TOKEN'))) {
        return {
          id: descriptor.id,
          name: descriptor.name,
          vendor: descriptor.vendor,
          region: descriptor.region,
          kind: 'anthropic-compatible',
          installed: true,
          ready: true,
          binaryPath: '',
          resolvedBinPath: '',
          baseUrl: anthropicBase,
          defaultModel: 'glm-4.7',
          availableModels: [...DIRECT_API_PROVIDER_SPECS.glm.models],
          version: 'API',
          reason: '检测到智谱 ANTHROPIC_BASE_URL (open.bigmodel.cn) 及密钥已配置',
          capabilities: { ...descriptor.capabilities },
        };
      }
      return probePureApiProvider(descriptor, env);
    }

    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: descriptor.kind,
      installed: false,
      ready: false,
      binaryPath: '',
      resolvedBinPath: '',
      version: '',
      reason: '未安装（未在 PATH 或常见安装目录中找到可执行文件）',
      capabilities: { ...descriptor.capabilities },
    };
  }

  const versionArgs = descriptor.id === 'jules' ? ['version'] : ['--version'];
  const verRes = await execProbe(binaryPath, versionArgs, { env, platform, timeoutMs });
  const versionOk = Boolean(verRes && verRes.code === 0 && !verRes.timedOut);
  const verCombined = `${verRes?.stdout || ''}\n${verRes?.stderr || ''}`;
  const isCopilotShimPath = /copilot-shim/i.test(String(binaryPath || ''));
  const isMissingShimOutput =
    verRes?.code === 127 ||
    /\bwas\s+not\s+found\b/i.test(verCombined) ||
    (descriptor.id === 'copilot' && (isCopilotShimPath || !versionOk));
  if (isCopilotShimPath || isMissingShimOutput) {
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: descriptor.kind,
      installed: false,
      ready: false,
      binaryPath: '',
      resolvedBinPath: '',
      version: '',
      reason: '未安装（检测到空壳占位程序，并非可用命令行工具）',
      capabilities: { ...descriptor.capabilities },
    };
  }
  const version = versionOk ? extractVersion(verRes?.stdout, verRes?.stderr) : '';

  if (descriptor.id === 'deepseek') {
    const ready = hasEnvVar(env, 'DEEPSEEK_API_KEY') || existsSync(joinHome(homeDir, platform, '.deepseek'));
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'cli',
      installed: true,
      ready,
      binaryPath,
      resolvedBinPath: binaryPath,
      version,
      reason: ready ? '已安装 DeepSeek 命令行且密钥就绪' : '请配置 DEEPSEEK_API_KEY 或完成 DeepSeek 登录',
      availableModels: [...DIRECT_API_PROVIDER_SPECS.deepseek.models],
      capabilities: { ...descriptor.capabilities },
    };
  }

  if (descriptor.id === 'glm') {
    const zhipuKeys = DIRECT_API_PROVIDER_SPECS.glm.apiKeyEnvKeys;
    const ready =
      zhipuKeys.some((k) => hasEnvVar(env, k)) ||
      existsSync(joinHome(homeDir, platform, '.glm'));
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: 'cli',
      installed: true,
      ready,
      binaryPath,
      resolvedBinPath: binaryPath,
      version,
      reason: ready ? '已安装智谱命令行且密钥就绪' : '请配置 ZHIPU_API_KEY 或完成智谱登录',
      availableModels: [...DIRECT_API_PROVIDER_SPECS.glm.models],
      capabilities: { ...descriptor.capabilities },
    };
  }

  const readiness = await probeReadiness(descriptor, binaryPath, versionOk, {
    env,
    execProbe,
    platform,
    existsSync,
    readFileSync: ctx.readFileSync || fs.readFileSync,
    homeDir,
    timeoutMs,
  });

  const result = {
    id: descriptor.id,
    name: descriptor.name,
    vendor: descriptor.vendor,
    region: descriptor.region,
    kind: descriptor.kind,
    installed: true,
    ready: Boolean(readiness.ready),
    binaryPath,
    resolvedBinPath: binaryPath,
    version,
    reason: redactSensitive(readiness.reason),
    capabilities: { ...descriptor.capabilities },
  };
  if (readiness.arkCodingPlan) {
    result.arkCodingPlan = readiness.arkCodingPlan;
  }
  const loginAction = buildHarnessLoginAction(descriptor.id, Boolean(readiness.ready));
  if (loginAction) {
    result.loginAction = loginAction;
  }
  if (Array.isArray(readiness.discoveredModels) && readiness.discoveredModels.length > 0) {
    result.availableModels = readiness.discoveredModels;
    result.models = readiness.discoveredModels.slice();
  }
  return result;
}

function maybePromoteGlmViaClaudeCarrier(glmEntry, claudeEntry, env) {
  if (!glmEntry || (glmEntry.kind === 'cli' && glmEntry.ready)) return glmEntry;
  const anthropicBase = readNonSecretConfigValue(env, 'ANTHROPIC_BASE_URL');
  if (!isZhipuEndpointUrl(anthropicBase)) return glmEntry;
  if (claudeEntry && claudeEntry.installed && claudeEntry.ready) {
    return {
      ...glmEntry,
      kind: 'carrier',
      carrier: 'claude',
      installed: true,
      ready: true,
      binaryPath: claudeEntry.binaryPath,
      resolvedBinPath: claudeEntry.resolvedBinPath || claudeEntry.binaryPath,
      version: claudeEntry.version ? `via claude (${claudeEntry.version})` : 'via claude',
      reason: '已通过 Claude 接入智谱 open.bigmodel.cn 端点',
      availableModels: [...DIRECT_API_PROVIDER_SPECS.glm.models],
    };
  }
  return glmEntry;
}

function buildArkCodingPlanEntry(descriptor, probedById, env) {
  const preferredOrder = ['arkcli', 'opencode', 'claude', 'codex'];
  const requestedCarrier = readNonSecretConfigValue(env, 'ARK_CODING_PLAN_CARRIER').toLowerCase();
  const carrierOrder =
    requestedCarrier && preferredOrder.includes(requestedCarrier)
      ? [requestedCarrier, ...preferredOrder.filter((id) => id !== requestedCarrier)]
      : preferredOrder;

  const installedCarriers = [];
  const activeCarriers = [];
  const mergedModels = [];

  for (const cid of carrierOrder) {
    const item = probedById.get(cid);
    if (!item || !item.installed) continue;
    installedCarriers.push(item);
    const isActive = cid === 'arkcli' ? item.ready : Boolean(item.arkCodingPlan?.detected);
    if (isActive) {
      activeCarriers.push(item);
      for (const m of item.arkCodingPlan?.models || []) {
        if (!mergedModels.some((x) => x.toLowerCase() === m.toLowerCase())) {
          mergedModels.push(m);
        }
      }
    }
  }

  if (activeCarriers.length > 0) {
    const primary = activeCarriers[0];
    const models = mergedModels.length > 0 ? mergedModels : [...ARK_CODING_PLAN_MODELS];
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: descriptor.kind,
      installed: true,
      ready: true,
      binaryPath: primary.binaryPath,
      resolvedBinPath: primary.resolvedBinPath || primary.binaryPath,
      version: primary.version ? `via ${primary.id} (${primary.version})` : `via ${primary.id}`,
      reason: redactSensitive(
        `已通过 ${activeCarriers.map((c) => c.id).join('/')} 接入火山方舟 Coding Plan（${models.slice(0, 3).join(', ')}）`,
      ),
      capabilities: { ...descriptor.capabilities },
      arkCodingPlan: {
        detected: true,
        carrier: primary.id,
        carriers: activeCarriers.map((c) => c.id),
        models,
      },
      availableModels: models,
    };
  }

  if (installedCarriers.length > 0) {
    const primary = installedCarriers[0];
    return {
      id: descriptor.id,
      name: descriptor.name,
      vendor: descriptor.vendor,
      region: descriptor.region,
      kind: descriptor.kind,
      installed: true,
      ready: false,
      binaryPath: primary.binaryPath,
      resolvedBinPath: primary.resolvedBinPath || primary.binaryPath,
      version: primary.version ? `via ${primary.id} (${primary.version})` : `via ${primary.id}`,
      reason: `已检测到兼容载体（${installedCarriers.map((c) => c.id).join('/')}），登录方舟 Coding Plan 模型后就能用`,
      capabilities: { ...descriptor.capabilities },
      arkCodingPlan: {
        detected: false,
        carrier: '',
        carriers: [],
        models: [],
      },
    };
  }

  return {
    id: descriptor.id,
    name: descriptor.name,
    vendor: descriptor.vendor,
    region: descriptor.region,
    kind: descriptor.kind,
    installed: false,
    ready: false,
    binaryPath: '',
    resolvedBinPath: '',
    version: '',
    reason: '未安装 arkcli 或 OpenCode/Claude/Codex 任一火山方舟 Coding Plan 载体',
    capabilities: { ...descriptor.capabilities },
    arkCodingPlan: {
      detected: false,
      carrier: '',
      carriers: [],
      models: [],
    },
  };
}

/**
 * Automatically discover installed & ready AI harnesses on this machine.
 */
export async function discoverHarnesses(options = {}) {
  const rawEnv = options.env || process.env;
  const execProbe = options.execProbe || defaultExecProbe;
  const platform = options.platform || process.platform;
  const existsSync = options.existsSync || fs.existsSync;
  const readFileSync = options.readFileSync || fs.readFileSync;
  const homeDir = options.homedir || rawEnv.USERPROFILE || rawEnv.HOME || os.homedir();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;

  let env = { ...rawEnv };
  const shouldRefreshWinRegistryPath =
    platform === 'win32' &&
    (options.refreshWindowsPath === true || (execProbe === defaultExecProbe && options.env === undefined));

  if (shouldRefreshWinRegistryPath) {
    const registryPath = await readWindowsRegistryPath({
      execProbe,
      env,
      platform: 'win32',
      timeoutMs: Math.min(1500, timeoutMs),
    });
    if (registryPath) {
      env.PATH = mergePathStrings(env.PATH || env.Path || env.path || '', registryPath, 'win32');
      if (Object.prototype.hasOwnProperty.call(env, 'Path')) env.Path = env.PATH;
    }
  }

  const customConfig = loadCustomHarnessesConfig({
    dataDir: options.dataDir || options.customStore?.dataDir || '',
    env,
    existsSync,
    readFileSync,
    customStore: options.customStore || null,
  });

  const mergedCustomBinaryPaths = {
    ...customConfig.pathOverrides,
  };
  if (options.customBinaryPaths && typeof options.customBinaryPaths === 'object') {
    for (const [k, v] of Object.entries(options.customBinaryPaths)) {
      const rawKey = canonicalizeHarnessId(k);
      const id = rawKey === 'cursor' ? 'cursor-agent' : rawKey;
      const clean = String(v || '').trim();
      if (id && clean) {
        mergedCustomBinaryPaths[id] = clean;
      }
    }
  }

  const mergedExtraScanDirs = [];
  for (const d of [
    ...(Array.isArray(options.extraScanDirs) ? options.extraScanDirs : []),
    ...(Array.isArray(options.extraDirs) ? options.extraDirs : []),
    ...customConfig.extraScanDirs,
  ]) {
    const expanded = expandTildeDir(d, homeDir, platform);
    if (expanded && !mergedExtraScanDirs.includes(expanded)) {
      mergedExtraScanDirs.push(expanded);
    }
  }

  const allExpandedDirs = getExpandedSearchDirs({
    env,
    platform,
    homedir: homeDir,
    extraScanDirs: mergedExtraScanDirs,
  });
  const existingExpandedDirs = allExpandedDirs.filter((dir) => existsSync(dir));
  const existingExtraScanDirs = mergedExtraScanDirs.filter((dir) => existsSync(dir));

  const isHermeticSubprocessMock =
    execProbe !== defaultExecProbe &&
    !options.fetchImpl &&
    !options.ollamaBaseUrl &&
    !options.lmstudioBaseUrl &&
    !hasEnvVar(env, 'OLLAMA_HOST') &&
    !hasEnvVar(env, 'LMSTUDIO_HOST') &&
    globalThis.fetch === INITIAL_GLOBAL_FETCH;

  const ctx = {
    env,
    execProbe,
    platform,
    existsSync,
    readFileSync,
    homeDir,
    timeoutMs,
    customBinaryPaths: mergedCustomBinaryPaths,
    extraScanDirs: existingExtraScanDirs,
    expandedDirs: existingExpandedDirs,
    shouldProbeLocalHttp: !isHermeticSubprocessMock,
    fetchImpl: options.fetchImpl || null,
    ollamaBaseUrl: options.ollamaBaseUrl || '',
    lmstudioBaseUrl: options.lmstudioBaseUrl || '',
  };

  const directDescriptors = SUPPORTED_HARNESSES.filter((d) => d.id !== 'ark-coding-plan');
  const enabledCustomEntries = customConfig.customHarnesses.filter((item) => item.enabled !== false);

  const [directResults, customResults] = await Promise.all([
    Promise.all(directDescriptors.map((descriptor) => probeSingleHarness(descriptor, ctx))),
    Promise.all(enabledCustomEntries.map((entry) => probeCustomConfigEntry(entry, ctx))),
  ]);

  const probedById = new Map(directResults.map((item) => [item.id, item]));

  if (probedById.has('glm')) {
    probedById.set('glm', maybePromoteGlmViaClaudeCarrier(probedById.get('glm'), probedById.get('claude'), env));
  }

  const syncModelsFields = (item) => {
    if (!item || typeof item !== 'object') return item;
    const list =
      Array.isArray(item.availableModels) && item.availableModels.length > 0
        ? item.availableModels
        : Array.isArray(item.models) && item.models.length > 0
          ? item.models
          : null;
    if (!list) return item;
    return {
      ...item,
      availableModels: list.slice(),
      models: list.slice(),
    };
  };

  const builtinOrdered = SUPPORTED_HARNESSES.map((descriptor) => {
    if (descriptor.id === 'ark-coding-plan') {
      return syncModelsFields(buildArkCodingPlanEntry(descriptor, probedById, env));
    }
    return syncModelsFields(probedById.get(descriptor.id));
  });

  if (customResults.length === 0) {
    return builtinOrdered;
  }

  const byIdIndex = new Map(builtinOrdered.map((item, idx) => [item.id, idx]));
  const finalResults = builtinOrdered.slice();
  for (const customItem of customResults) {
    const normalizedCustom = syncModelsFields(customItem);
    if (byIdIndex.has(normalizedCustom.id)) {
      finalResults[byIdIndex.get(normalizedCustom.id)] = normalizedCustom;
    } else {
      finalResults.push(normalizedCustom);
    }
  }
  return finalResults;
}
