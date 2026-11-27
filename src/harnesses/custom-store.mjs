import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { registerSensitiveSecrets } from '../logger.mjs';

export const CUSTOM_STORE_VERSION = 1;
export const CUSTOM_CONFIG_FILENAME = 'custom-harnesses.json';
export const CUSTOM_SECRETS_FILENAME = 'custom-harness-secrets.json';

const BUILTIN_HARNESS_IDS = new Set([
  'agy',
  'codex',
  'claude',
  'gemini',
  'pi',
  'omp',
  'hermes',
  'grok',
  'cursor-agent',
  'cursor',
  'copilot',
  'opencode',
  'aider',
  'goose',
  'cline',
  'roo',
  'kilocode',
  'kilo',
  'openhands',
  'auggie',
  'droid',
  'amp',
  'crush',
  'cn',
  'vibe',
  'kiro',
  'kiro-cli',
  'junie',
  'jules',
  'devin',
  'rovodev',
  'autohand',
  'codebuff',
  'letta',
  'plandex',
  'openclaw',
  'arkcli',
  'ark-coding-plan',
  'doubao-ark',
  'qwen',
  'kimi',
  'qoder',
  'qodercli',
  'codebuddy',
  'workbuddy',
  'iflow',
  'bl',
  'trae',
  'zcode',
  'glm',
  'mimo',
  'minimax-code',
  'deepseek',
  'codearts',
  'comate',
  'ollama',
  'lmstudio',
  'siliconflow',
  'dashscope',
  'moonshot',
  'minimax',
  'hunyuan',
  'stepfun',
  'openrouter',
  'custom',
]);

const VALID_CUSTOM_KINDS = new Set(['openai-compatible', 'anthropic-compatible', 'custom-cli']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'instance-data',
]);

/**
 * 12 家国内外主流大模型一键预设（含自定义 OpenAI / Anthropic 中转与本地接口）。
 * 选预设即可自动填入地址与推荐模型列表，只需填接口密钥就能使用。
 */
export const API_PROVIDER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek 官方接口',
    vendor: 'DeepSeek',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
    requiresApiKey: true,
    description: '深度求索官方直连接口，国内直连稳定。',
  }),
  Object.freeze({
    id: 'siliconflow',
    label: '硅基流动',
    vendor: 'SiliconFlow',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: Object.freeze([
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen3-Coder-480B-A35B-Instruct',
    ]),
    requiresApiKey: true,
    description: '聚合 DeepSeek 与千问等开源大模型，国内高速访问。',
  }),
  Object.freeze({
    id: 'dashscope',
    label: '阿里云百炼',
    vendor: 'Alibaba Cloud',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3-coder-plus',
    models: Object.freeze(['qwen3-coder-plus', 'qwen-max-latest', 'qwq-plus']),
    requiresApiKey: true,
    description: '通义千问官方兼容接口，适合日常问答与写代码。',
  }),
  Object.freeze({
    id: 'volces-ark',
    label: '火山方舟豆包',
    vendor: 'ByteDance / Volcengine',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-2.0-pro',
    models: Object.freeze(['doubao-seed-2.0-pro', 'doubao-seed-evolving']),
    requiresApiKey: true,
    description: '字节跳动火山方舟豆包官方接口。',
  }),
  Object.freeze({
    id: 'zhipu',
    label: '智谱开放平台',
    vendor: 'Zhipu AI',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.7',
    models: Object.freeze(['glm-4.7', 'glm-4-plus', 'glm-zero-preview']),
    requiresApiKey: true,
    description: '智谱 GLM 系列模型官方接口。',
  }),
  Object.freeze({
    id: 'moonshot',
    label: 'Kimi 开放平台',
    vendor: 'Moonshot AI',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2',
    models: Object.freeze(['kimi-k2', 'moonshot-v1-128k']),
    requiresApiKey: true,
    description: '月之暗面 Kimi 官方接口，长文处理表现稳定。',
  }),
  Object.freeze({
    id: 'minimax',
    label: 'MiniMax 开放平台',
    vendor: 'MiniMax',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-M1',
    models: Object.freeze(['MiniMax-M1', 'MiniMax-Text-01']),
    requiresApiKey: true,
    description: 'MiniMax 官方兼容接口。',
  }),
  Object.freeze({
    id: 'stepfun',
    label: '阶跃星辰',
    vendor: 'StepFun',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://api.stepfun.com/v1',
    defaultModel: 'step-2-16k',
    models: Object.freeze(['step-2-16k', 'step-r1-v-mini']),
    requiresApiKey: true,
    description: '阶跃星辰 Step 系列官方接口。',
  }),
  Object.freeze({
    id: 'hunyuan',
    label: '腾讯混元',
    vendor: 'Tencent',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: 'hunyuan-turbos-latest',
    models: Object.freeze(['hunyuan-turbos-latest', 'hunyuan-t1-latest']),
    requiresApiKey: true,
    description: '腾讯混元大模型官方兼容接口。',
  }),
  Object.freeze({
    id: 'qianfan',
    label: '百度千帆',
    vendor: 'Baidu',
    region: 'cn',
    kind: 'openai-compatible',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-4.5-turbo-128k',
    models: Object.freeze(['ernie-4.5-turbo-128k', 'deepseek-r1']),
    requiresApiKey: true,
    description: '百度千帆文心与托管模型官方接口。',
  }),
  Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    vendor: 'OpenRouter',
    region: 'global',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: Object.freeze([
      'anthropic/claude-sonnet-4',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-r1',
    ]),
    requiresApiKey: true,
    description: '聚合海外主流模型的统一接口网关。',
  }),
  Object.freeze({
    id: 'custom-openai',
    label: '自定义 OpenAI 兼容或本地接口',
    vendor: 'Custom',
    region: 'hybrid',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder',
    models: Object.freeze(['qwen2.5-coder', 'llama3.3']),
    requiresApiKey: false,
    description: '适用于 OneAPI、NewAPI、Ollama、LM Studio 或 vLLM。',
  }),
  Object.freeze({
    id: 'custom-anthropic',
    label: '自定义 Anthropic 兼容接口',
    vendor: 'Custom',
    region: 'hybrid',
    kind: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-20250514',
    models: Object.freeze(['claude-sonnet-4-20250514', 'claude-opus-4-20250514']),
    requiresApiKey: true,
    description: '适用于 Anthropic 官方或兼容 Messages 协议的中转服务。',
  }),
]);

const PRESET_MAP = new Map(API_PROVIDER_PRESETS.map((item) => [item.id, item]));

const PRESET_ALIASES = new Map([
  ['bailian', 'dashscope'],
  ['ark', 'volces-ark'],
  ['kimi', 'moonshot'],
  ['custom', 'custom-openai'],
]);

export function listApiProviderPresets() {
  return API_PROVIDER_PRESETS;
}

export function getApiProviderPreset(presetId) {
  const key = String(presetId || '').trim().toLowerCase();
  const canonical = PRESET_ALIASES.get(key) || key;
  return PRESET_MAP.get(canonical) || null;
}

export function isLoopbackApiUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * 将 API Key 脱敏为安全展示形式（如 sk-...abcd），绝不暴露原文。
 */
export function maskApiKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return '';
  if (key.length <= 8) return '***';
  const tail = key.slice(-4);
  const head = key.startsWith('sk-') ? 'sk-' : key.slice(0, 3);
  return `${head}...${tail}`;
}

function isAbsolutePathCrossPlatform(input) {
  return /^[a-zA-Z]:[\\/]/.test(input) || input.startsWith('/');
}

function hasParentTraversal(input) {
  const segments = input.split(/[\\/]+/);
  return segments.some((seg) => seg === '..');
}

function isUncPath(input) {
  return input.startsWith('\\\\') || input.startsWith('//');
}

/**
 * 校验用户填写的可执行文件路径。
 * 拒绝空字节、换行、控制字符、UNC 网络路径与相对路径穿越，并确认目标存在且非目录。
 */
export function validateExecutablePath(
  filePath,
  { existsSync = fs.existsSync, statSync = fs.statSync, requireExists = true } = {},
) {
  if (typeof filePath !== 'string') {
    return { ok: false, code: 'invalid_type', error: '程序路径必须是文本。' };
  }
  if (CONTROL_CHAR_RE.test(filePath)) {
    return { ok: false, code: 'control_chars', error: '程序路径不能包含空字节、换行或控制字符。' };
  }
  const trimmed = filePath.trim();
  if (!trimmed) {
    return { ok: false, code: 'empty', error: '请填写程序的完整路径。' };
  }
  if (isUncPath(trimmed)) {
    return { ok: false, code: 'unc_rejected', error: '不允许填写网络共享路径，请选择本机程序文件。' };
  }
  if (hasParentTraversal(trimmed)) {
    return { ok: false, code: 'path_traversal', error: '程序路径不能包含上级目录穿越片段（..）。' };
  }
  if (!isAbsolutePathCrossPlatform(trimmed)) {
    return { ok: false, code: 'not_absolute', error: '请填写完整的绝对路径（例如 D:\\tools\\codex.exe 或 /usr/local/bin/codex）。' };
  }

  if (requireExists) {
    let exists = false;
    try {
      exists = Boolean(existsSync(trimmed));
    } catch {
      exists = false;
    }
    if (!exists) {
      return { ok: false, code: 'not_found', error: '找不到这个程序文件，请核对路径是否完整。' };
    }
    try {
      const stat = statSync(trimmed);
      if (stat && typeof stat.isDirectory === 'function' && stat.isDirectory()) {
        return { ok: false, code: 'is_directory', error: '这里需要填具体程序文件，不能只填文件夹。' };
      }
    } catch {
      return { ok: false, code: 'stat_failed', error: '无法读取该程序文件状态，请检查文件权限。' };
    }
  }

  return { ok: true, normalizedPath: trimmed };
}

/**
 * 校验用户添加的额外扫描目录路径。
 */
export function validateScanDirPath(
  dirPath,
  { existsSync = fs.existsSync, statSync = fs.statSync, requireExists = true } = {},
) {
  if (typeof dirPath !== 'string') {
    return { ok: false, code: 'invalid_type', error: '扫描目录必须是文本。' };
  }
  if (CONTROL_CHAR_RE.test(dirPath)) {
    return { ok: false, code: 'control_chars', error: '目录路径不能包含控制字符或换行。' };
  }
  const trimmed = dirPath.trim();
  if (!trimmed) {
    return { ok: false, code: 'empty', error: '请填写要扫描的文件夹路径。' };
  }
  if (isUncPath(trimmed)) {
    return { ok: false, code: 'unc_rejected', error: '不允许添加网络共享文件夹，请选择本机目录。' };
  }
  if (hasParentTraversal(trimmed)) {
    return { ok: false, code: 'path_traversal', error: '目录路径不能包含上级目录穿越片段（..）。' };
  }
  if (!isAbsolutePathCrossPlatform(trimmed)) {
    return { ok: false, code: 'not_absolute', error: '请填写完整的文件夹绝对路径。' };
  }

  if (requireExists) {
    let exists = false;
    try {
      exists = Boolean(existsSync(trimmed));
    } catch {
      exists = false;
    }
    if (!exists) {
      return { ok: false, code: 'not_found', error: '找不到这个文件夹，请核对路径。' };
    }
    try {
      const stat = statSync(trimmed);
      if (stat && typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
        return { ok: false, code: 'not_directory', error: '这里需要填文件夹路径，而不是单个文件。' };
      }
    } catch {
      return { ok: false, code: 'stat_failed', error: '无法读取该文件夹状态，请检查权限。' };
    }
  }

  return { ok: true, normalizedPath: trimmed.replace(/[\\/]+$/, (m) => (trimmed.length <= 3 ? m : '')) || trimmed };
}

function parseIpv4Octets(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function classifyIpv4(octets) {
  const [a, b, c, d] = octets;
  if (a === 169 && b === 254 && c === 169 && d === 254) return 'metadata';
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'metadata';
  if (a === 127 && b === 0 && c === 0 && d === 1) return 'loopback_exact';
  if (a === 127) return 'loopback_other';
  if (a === 0) return 'unspecified';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'link_local';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a >= 224) return 'reserved';
  return 'public';
}

function expandIpv6Groups(rawIp) {
  const ip = String(rawIp || '').toLowerCase();
  if (!ip) return null;

  // 处理 IPv4 尾段（例如 ::ffff:169.254.169.254）
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const rawGroups = [...left, ...Array(missing).fill('0'), ...right];
  if (rawGroups.length !== 8) return null;

  const groups = [];
  for (const g of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function classifyIpv6(ip) {
  const groups = expandIpv6Groups(ip);
  if (!groups) return 'invalid';

  const allZero = groups.every((g) => g === 0);
  if (allZero) return 'unspecified';

  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return 'loopback_exact';

  // IPv4-mapped ::ffff:a.b.c.d 或 IPv4-compatible ::a.b.c.d
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    (groups[5] === 0xffff || groups[5] === 0x0000);
  if (isV4Mapped) {
    const octets = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    const v4Class = classifyIpv4(octets);
    return v4Class === 'loopback_exact' ? 'loopback_mapped' : v4Class;
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    const octets = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    return classifyIpv4(octets);
  }

  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return 'private'; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return 'link_local'; // fe80::/10
  if ((first & 0xff00) === 0xff00) return 'reserved'; // ff00::/8 multicast
  if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return 'reserved'; // discard
  return 'public';
}

function stripBrackets(hostname) {
  const s = String(hostname || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1);
  }
  return s;
}

function isExplicitlyAllowedHost(host, allowedPrivateHosts) {
  if (!Array.isArray(allowedPrivateHosts) || allowedPrivateHosts.length === 0) return false;
  const target = host.toLowerCase();
  return allowedPrivateHosts.some((item) => stripBrackets(item).replace(/\.+$/, '') === target);
}

/**
 * 严格校验大模型接口 Base URL，防止 SSRF 攻击（云元数据、局域网内网、IPv6 映射绕过与非本机明文 HTTP）。
 */
export function validateApiBaseUrl(
  urlStr,
  { allowLocalhost = true, allowPrivateNetwork = false, allowedPrivateHosts = [] } = {},
) {
  if (typeof urlStr !== 'string') {
    return { ok: false, code: 'invalid_type', error: '接口地址必须是文本。' };
  }
  if (CONTROL_CHAR_RE.test(urlStr)) {
    return { ok: false, code: 'control_chars', error: '接口地址不能包含换行或控制字符。' };
  }
  const trimmed = urlStr.trim();
  if (!trimmed) {
    return { ok: false, code: 'empty', error: '请填写接口地址。' };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, code: 'whitespace', error: '接口地址中不能包含空格。' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid_url', error: '接口地址格式不对，请以 https:// 开头。' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, code: 'invalid_protocol', error: '仅支持 https 接口地址（本机模型服务支持 http://127.0.0.1 或 http://localhost）。' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, code: 'credentials_in_url', error: '不要把账号或密钥直接写在接口地址里，请填在密钥输入框中。' };
  }

  const rawHost = stripBrackets(parsed.hostname).replace(/\.+$/, '');
  if (!rawHost) {
    return { ok: false, code: 'missing_host', error: '接口地址缺少服务器域名或地址。' };
  }

  const inAllowList = isExplicitlyAllowedHost(rawHost, allowedPrivateHosts);
  const isLocalhostName = rawHost === 'localhost';

  // 1. 绝对拦截云元数据域名和 IP（除非显式写入白名单）
  if (!inAllowList && CLOUD_METADATA_HOSTS.has(rawHost)) {
    return { ok: false, code: 'ssrf_metadata', error: '出于安全限制，不允许访问云主机元数据地址。' };
  }

  // 2. IP 地址分类检测（涵盖 IPv4、IPv6 与 IPv4-mapped IPv6）
  const ipKind = net.isIP(rawHost);
  let isLoopbackExact = isLocalhostName;

  if (ipKind === 4) {
    const octets = parseIpv4Octets(rawHost);
    const cls = octets ? classifyIpv4(octets) : 'invalid';
    if (cls === 'metadata' && !inAllowList) {
      return { ok: false, code: 'ssrf_metadata', error: '出于安全限制，不允许访问云主机元数据地址。' };
    }
    if (cls === 'loopback_exact') {
      isLoopbackExact = true;
      if (!allowLocalhost && !allowPrivateNetwork && !inAllowList) {
        return { ok: false, code: 'localhost_disallowed', error: '当前不允许连接本机回环地址。' };
      }
    } else if (cls !== 'public') {
      if (!allowPrivateNetwork && !inAllowList) {
        return {
          ok: false,
          code: 'ssrf_private_ip',
          error: '出于安全限制，不允许连接局域网或保留网段地址，请使用公网 https 地址或本机 127.0.0.1。',
        };
      }
    }
  } else if (ipKind === 6) {
    const cls = classifyIpv6(rawHost);
    if (cls === 'metadata' && !inAllowList) {
      return { ok: false, code: 'ssrf_metadata', error: '出于安全限制，不允许访问云主机元数据地址。' };
    }
    if (cls === 'loopback_exact') {
      isLoopbackExact = true;
      if (!allowLocalhost && !allowPrivateNetwork && !inAllowList) {
        return { ok: false, code: 'localhost_disallowed', error: '当前不允许连接本机回环地址。' };
      }
    } else if (cls !== 'public') {
      if (!allowPrivateNetwork && !inAllowList) {
        return {
          ok: false,
          code: 'ssrf_private_ipv6',
          error: '出于安全限制，不允许连接内网或链路本地 IPv6 地址。',
        };
      }
    }
  } else {
    // 非标准 IP 字符串，拦截异常纯数字/十六进制混淆或内网单标签主机名
    if (!inAllowList && !isLocalhostName) {
      if (/^(?:0x[0-9a-f]+|\d+)$/i.test(rawHost)) {
        return { ok: false, code: 'ssrf_obfuscated_ip', error: '接口地址包含不规范的数字主机名，已拦截。' };
      }
      if (
        !allowPrivateNetwork &&
        (rawHost.endsWith('.local') ||
          rawHost.endsWith('.internal') ||
          rawHost.endsWith('.localhost') ||
          rawHost.endsWith('.lan') ||
          rawHost.endsWith('.home') ||
          !rawHost.includes('.'))
      ) {
        return {
          ok: false,
          code: 'ssrf_internal_host',
          error: '出于安全限制，不允许连接局域网内部域名，请使用公网 https 地址或本机 localhost。',
        };
      }
    }
  }

  // 3. 协议与主机匹配：公网强制 https，仅本机回环或显式放行允许 http
  if (parsed.protocol === 'http:') {
    if (!isLoopbackExact && !allowPrivateNetwork && !inAllowList) {
      return {
        ok: false,
        code: 'http_not_allowed',
        error: '公网接口必须使用 https 加密地址；只有本机 127.0.0.1 或 localhost 允许 http。',
      };
    }
    if (isLoopbackExact && !allowLocalhost && !allowPrivateNetwork && !inAllowList) {
      return {
        ok: false,
        code: 'localhost_disallowed',
        error: '当前不允许连接本机 http 地址。',
      };
    }
  }

  const normalizedUrl = parsed.toString().replace(/\/+$/, '');
  return {
    ok: true,
    normalizedUrl,
    hostname: rawHost,
    protocol: parsed.protocol,
    isLocalhost: isLoopbackExact,
  };
}

function atomicWriteJson(filePath, data, { mode } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  const payload = JSON.stringify(data, null, 2);

  const writeOpts = mode ? { encoding: 'utf8', mode } : { encoding: 'utf8' };
  fs.writeFileSync(tmpPath, payload, writeOpts);
  if (mode) {
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {
      // Windows does not enforce POSIX chmod bits.
    }
  }

  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      if (mode) {
        try {
          fs.chmodSync(filePath, mode);
        } catch {
          // Ignore chmod error on unsupported platforms.
        }
      }
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') {
        break;
      }
      const start = Date.now();
      while (Date.now() - start < 25 * (attempt + 1)) {
        // Brief pause for Windows file lock release.
      }
    }
  }

  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // Ignore cleanup error.
  }
  throw lastErr;
}

function getFileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return '';
  }
}

function createEmptyConfig() {
  return {
    version: CUSTOM_STORE_VERSION,
    pathOverrides: {},
    extraScanDirs: [],
    customHarnesses: [],
  };
}

function createEmptySecrets() {
  return {
    version: CUSTOM_STORE_VERSION,
    apiKeys: {},
  };
}

function sanitizeModelsList(models, defaultModel = '') {
  const seen = new Set();
  const list = [];
  for (const raw of Array.isArray(models) ? models : []) {
    const clean = String(raw || '').trim();
    if (!clean || CONTROL_CHAR_RE.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
  }
  const cleanDefault = String(defaultModel || '').trim();
  if (cleanDefault && !CONTROL_CHAR_RE.test(cleanDefault) && !seen.has(cleanDefault.toLowerCase())) {
    list.unshift(cleanDefault);
  }
  return list;
}

function slugifyCustomId(rawId, fallbackPrefix = 'custom-ai') {
  const raw = String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (raw && CUSTOM_ID_RE.test(raw) && !BUILTIN_HARNESS_IDS.has(raw)) {
    return raw;
  }
  const base = raw && !BUILTIN_HARNESS_IDS.has(`custom-${raw}`) ? `custom-${raw}` : `${fallbackPrefix}-${Date.now().toString(36)}`;
  return base.slice(0, 48).replace(/-+$/, '');
}

function sanitizeStoredCustomEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().toLowerCase();
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!id || !CUSTOM_ID_RE.test(id) || BUILTIN_HARNESS_IDS.has(id)) return null;
  if (!VALID_CUSTOM_KINDS.has(kind)) return null;

  const base = {
    id,
    label: String(raw.label || id).trim() || id,
    kind,
    enabled: raw.enabled !== false,
    createdAt: String(raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updatedAt || raw.createdAt || new Date().toISOString()),
  };

  if (kind === 'custom-cli') {
    return {
      ...base,
      binPath: String(raw.binPath || '').trim(),
      argsTemplate: String(raw.argsTemplate || '-p {prompt}').trim() || '-p {prompt}',
      stdinPrompt: Boolean(raw.stdinPrompt),
    };
  }

  const defaultModel = String(raw.defaultModel || '').trim();
  const models = sanitizeModelsList(raw.models, defaultModel);
  return {
    ...base,
    presetId: String(raw.presetId || '').trim().toLowerCase(),
    baseUrl: String(raw.baseUrl || '').trim(),
    defaultModel: defaultModel || models[0] || '',
    models,
  };
}

function normalizeConfigObject(parsed) {
  const pathOverrides = {};
  if (parsed?.pathOverrides && typeof parsed.pathOverrides === 'object' && !Array.isArray(parsed.pathOverrides)) {
    for (const [k, v] of Object.entries(parsed.pathOverrides)) {
      const key = String(k || '').trim().toLowerCase();
      const val = String(v || '').trim();
      if (key && val && !CONTROL_CHAR_RE.test(val)) {
        pathOverrides[key] = val;
      }
    }
  }

  const extraScanDirs = [];
  const seenDirs = new Set();
  for (const rawDir of Array.isArray(parsed?.extraScanDirs) ? parsed.extraScanDirs : []) {
    const clean = String(rawDir || '').trim();
    if (!clean || CONTROL_CHAR_RE.test(clean)) continue;
    const dedupKey = clean.toLowerCase();
    if (seenDirs.has(dedupKey)) continue;
    seenDirs.add(dedupKey);
    extraScanDirs.push(clean);
  }

  const customHarnesses = [];
  const seenIds = new Set();
  for (const rawItem of Array.isArray(parsed?.customHarnesses) ? parsed.customHarnesses : []) {
    const clean = sanitizeStoredCustomEntry(rawItem);
    if (!clean || seenIds.has(clean.id)) continue;
    seenIds.add(clean.id);
    customHarnesses.push(clean);
  }

  return {
    version: CUSTOM_STORE_VERSION,
    pathOverrides,
    extraScanDirs,
    customHarnesses,
  };
}

function normalizeSecretsObject(parsed) {
  const apiKeys = {};
  if (parsed?.apiKeys && typeof parsed.apiKeys === 'object' && !Array.isArray(parsed.apiKeys)) {
    for (const [k, v] of Object.entries(parsed.apiKeys)) {
      const id = String(k || '').trim().toLowerCase();
      const secret = typeof v === 'string' ? v.trim() : '';
      if (id && secret) {
        apiKeys[id] = secret;
      }
    }
  }
  return {
    version: CUSTOM_STORE_VERSION,
    apiKeys,
  };
}

/**
 * 跨进程实时同步的自定义 AI 与路径覆盖仓库。
 * 配置文件与密钥文件严格分离；读取时自动按文件状态检测磁盘变更并热刷新。
 */
export class CustomHarnessStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.configFile = options.configFile || path.join(this.dataDir, CUSTOM_CONFIG_FILENAME);
    this.secretsFile = options.secretsFile || path.join(this.dataDir, CUSTOM_SECRETS_FILENAME);
    this.allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
    this.allowedPrivateHosts = Array.isArray(options.allowedPrivateHosts) ? [...options.allowedPrivateHosts] : [];
    this._configStamp = '';
    this._secretsStamp = '';
    this._config = createEmptyConfig();
    this._secrets = createEmptySecrets();
    this.forceReload();
  }

  _loadConfigFromDisk() {
    if (!fs.existsSync(this.configFile)) {
      this._config = createEmptyConfig();
      this._configStamp = '';
      return;
    }
    try {
      const raw = fs.readFileSync(this.configFile, 'utf8');
      this._config = normalizeConfigObject(JSON.parse(raw));
      this._configStamp = getFileStamp(this.configFile);
    } catch {
      this._config = createEmptyConfig();
      this._configStamp = getFileStamp(this.configFile);
    }
  }

  _loadSecretsFromDisk() {
    if (!fs.existsSync(this.secretsFile)) {
      this._secrets = createEmptySecrets();
      this._secretsStamp = '';
      return;
    }
    try {
      const raw = fs.readFileSync(this.secretsFile, 'utf8');
      this._secrets = normalizeSecretsObject(JSON.parse(raw));
      this._secretsStamp = getFileStamp(this.secretsFile);
      registerSensitiveSecrets(Object.values(this._secrets.apiKeys));
    } catch {
      this._secrets = createEmptySecrets();
      this._secretsStamp = getFileStamp(this.secretsFile);
    }
  }

  forceReload() {
    this._loadConfigFromDisk();
    this._loadSecretsFromDisk();
  }

  reloadIfChanged() {
    const nextConfigStamp = getFileStamp(this.configFile);
    if (nextConfigStamp !== this._configStamp) {
      this._loadConfigFromDisk();
    }
    const nextSecretsStamp = getFileStamp(this.secretsFile);
    if (nextSecretsStamp !== this._secretsStamp) {
      this._loadSecretsFromDisk();
    }
  }

  _saveConfig() {
    atomicWriteJson(this.configFile, this._config);
    this._configStamp = getFileStamp(this.configFile);
  }

  _saveSecrets() {
    registerSensitiveSecrets(Object.values(this._secrets.apiKeys));
    atomicWriteJson(this.secretsFile, this._secrets, { mode: 0o600 });
    this._secretsStamp = getFileStamp(this.secretsFile);
  }

  _toPublicEntry(entry) {
    const secret = this._secrets.apiKeys[entry.id] || '';
    const pub = {
      ...entry,
      ...(Array.isArray(entry.models) ? { models: [...entry.models] } : {}),
    };
    if (entry.kind !== 'custom-cli') {
      pub.hasApiKey = Boolean(secret);
      pub.maskedApiKey = secret ? maskApiKey(secret) : '';
    }
    return pub;
  }

  /**
   * 获取公开安全状态：绝对不包含任何明文 API Key。
   */
  getPublicState() {
    this.reloadIfChanged();
    return {
      version: CUSTOM_STORE_VERSION,
      pathOverrides: { ...this._config.pathOverrides },
      extraScanDirs: [...this._config.extraScanDirs],
      customHarnesses: this._config.customHarnesses.map((entry) => this._toPublicEntry(entry)),
      presets: API_PROVIDER_PRESETS,
    };
  }

  getPathOverrides() {
    this.reloadIfChanged();
    return { ...this._config.pathOverrides };
  }

  setPathOverride(harnessId, binPath, options = {}) {
    this.reloadIfChanged();
    const id = String(harnessId || '').trim().toLowerCase();
    if (!id || !CUSTOM_ID_RE.test(id)) {
      throw new Error('AI 工具编号格式不正确。');
    }
    const check = validateExecutablePath(binPath, {
      existsSync: options.existsSync,
      statSync: options.statSync,
      requireExists: options.requireExists !== false,
    });
    if (!check.ok) {
      throw new Error(check.error);
    }
    this._config.pathOverrides[id] = check.normalizedPath;
    this._saveConfig();
    return { harnessId: id, binPath: check.normalizedPath };
  }

  removePathOverride(harnessId) {
    this.reloadIfChanged();
    const id = String(harnessId || '').trim().toLowerCase();
    if (!id || !Object.prototype.hasOwnProperty.call(this._config.pathOverrides, id)) {
      return false;
    }
    delete this._config.pathOverrides[id];
    this._saveConfig();
    return true;
  }

  getExtraScanDirs() {
    this.reloadIfChanged();
    return [...this._config.extraScanDirs];
  }

  addExtraScanDir(dirPath, options = {}) {
    this.reloadIfChanged();
    const check = validateScanDirPath(dirPath, {
      existsSync: options.existsSync,
      statSync: options.statSync,
      requireExists: options.requireExists !== false,
    });
    if (!check.ok) {
      throw new Error(check.error);
    }
    const lower = check.normalizedPath.toLowerCase();
    if (!this._config.extraScanDirs.some((d) => d.toLowerCase() === lower)) {
      this._config.extraScanDirs.push(check.normalizedPath);
      this._saveConfig();
    }
    return [...this._config.extraScanDirs];
  }

  removeExtraScanDir(dirPath) {
    this.reloadIfChanged();
    const target = String(dirPath || '').trim().toLowerCase();
    const before = this._config.extraScanDirs.length;
    this._config.extraScanDirs = this._config.extraScanDirs.filter((d) => d.toLowerCase() !== target);
    if (this._config.extraScanDirs.length !== before) {
      this._saveConfig();
      return true;
    }
    return false;
  }

  listCustomHarnesses({ includeDisabled = false } = {}) {
    this.reloadIfChanged();
    return this._config.customHarnesses
      .filter((entry) => includeDisabled || entry.enabled !== false)
      .map((entry) => this._toPublicEntry(entry));
  }

  getCustomHarness(id) {
    this.reloadIfChanged();
    const key = String(id || '').trim().toLowerCase();
    const found = this._config.customHarnesses.find((entry) => entry.id === key);
    return found ? this._toPublicEntry(found) : null;
  }

  /**
   * 仅供 openai-compat-runner.mjs 发请求时内部读取明文密钥。
   */
  getApiKey(id) {
    this.reloadIfChanged();
    const key = String(id || '').trim().toLowerCase();
    return this._secrets.apiKeys[key] || '';
  }

  setApiKey(id, apiKey) {
    this.reloadIfChanged();
    const key = String(id || '').trim().toLowerCase();
    if (!key) throw new Error('缺少自定义 AI 编号。');
    const clean = String(apiKey || '').trim();
    if (CONTROL_CHAR_RE.test(clean)) {
      throw new Error('接口密钥不能包含换行或控制字符。');
    }
    if (!clean) {
      delete this._secrets.apiKeys[key];
    } else {
      this._secrets.apiKeys[key] = clean;
    }
    this._saveSecrets();
    return { id: key, hasApiKey: Boolean(clean), maskedApiKey: maskApiKey(clean) };
  }

  deleteApiKey(id) {
    this.reloadIfChanged();
    const key = String(id || '').trim().toLowerCase();
    if (!key || !Object.prototype.hasOwnProperty.call(this._secrets.apiKeys, key)) {
      return false;
    }
    delete this._secrets.apiKeys[key];
    this._saveSecrets();
    return true;
  }

  upsertCustomHarness(input = {}, options = {}) {
    this.reloadIfChanged();
    if (!input || typeof input !== 'object') {
      throw new Error('缺少自定义 AI 配置内容。');
    }

    const preset = input.presetId ? getApiProviderPreset(input.presetId) : null;
    const kind = String(input.kind || preset?.kind || '').trim().toLowerCase();
    if (!VALID_CUSTOM_KINDS.has(kind)) {
      throw new Error('不支持的接入类型，仅支持 OpenAI 兼容接口、Anthropic 兼容接口或自定义命令行程序。');
    }

    const rawId = input.id
      ? String(input.id).trim().toLowerCase()
      : preset
        ? `custom-${preset.id}`
        : slugifyCustomId(input.label || kind, 'custom-ai');

    if (BUILTIN_HARNESS_IDS.has(rawId)) {
      throw new Error(`编号 ${rawId} 与内置工具重名，请换一个自定义名称。`);
    }
    if (!CUSTOM_ID_RE.test(rawId)) {
      throw new Error('自定义编号只能包含小写字母、数字、点号、下划线或短横线，且长度在 2 到 48 个字符之间。');
    }

    const existingIdx = this._config.customHarnesses.findIndex((item) => item.id === rawId);
    const existing = existingIdx >= 0 ? this._config.customHarnesses[existingIdx] : null;
    const now = new Date().toISOString();

    const label = String(input.label || existing?.label || preset?.label || rawId).trim();
    if (!label || CONTROL_CHAR_RE.test(label)) {
      throw new Error('请填写合法的显示名称。');
    }

    let entry;
    if (kind === 'custom-cli') {
      const rawBinPath = input.binPath !== undefined ? input.binPath : existing?.binPath || '';
      const pathCheck = validateExecutablePath(rawBinPath, {
        existsSync: options.existsSync,
        statSync: options.statSync,
        requireExists: options.skipPathCheck ? false : options.requireExists !== false,
      });
      if (!pathCheck.ok) {
        throw new Error(pathCheck.error);
      }
      const argsTemplate = String(
        input.argsTemplate !== undefined ? input.argsTemplate : existing?.argsTemplate || '-p {prompt}',
      ).trim();
      if (CONTROL_CHAR_RE.test(argsTemplate)) {
        throw new Error('启动参数模板不能包含换行或控制字符。');
      }
      entry = {
        id: rawId,
        label,
        kind: 'custom-cli',
        binPath: pathCheck.normalizedPath,
        argsTemplate: argsTemplate || '-p {prompt}',
        stdinPrompt: input.stdinPrompt !== undefined ? Boolean(input.stdinPrompt) : Boolean(existing?.stdinPrompt),
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing ? existing.enabled !== false : true,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
    } else {
      const rawBaseUrl = input.baseUrl !== undefined ? input.baseUrl : existing?.baseUrl || preset?.baseUrl || '';
      const urlCheck = validateApiBaseUrl(rawBaseUrl, {
        allowLocalhost: options.allowLocalhost !== false,
        allowPrivateNetwork: options.allowPrivateNetwork ?? this.allowPrivateNetwork,
        allowedPrivateHosts: options.allowedPrivateHosts ?? this.allowedPrivateHosts,
      });
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }

      const defaultModel = String(
        input.defaultModel !== undefined
          ? input.defaultModel
          : existing?.defaultModel || preset?.defaultModel || (Array.isArray(input.models) ? input.models[0] : '') || '',
      ).trim();
      const models = sanitizeModelsList(
        input.models !== undefined ? input.models : existing?.models || preset?.models || [],
        defaultModel,
      );
      if (!defaultModel && models.length === 0) {
        throw new Error('请至少填写一个可用的模型名称。');
      }

      entry = {
        id: rawId,
        label,
        kind,
        presetId: String(preset?.id || input.presetId || existing?.presetId || '').trim().toLowerCase(),
        baseUrl: urlCheck.normalizedUrl,
        defaultModel: defaultModel || models[0],
        models,
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing ? existing.enabled !== false : true,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
    }

    if (existingIdx >= 0) {
      this._config.customHarnesses[existingIdx] = entry;
    } else {
      this._config.customHarnesses.push(entry);
    }
    this._saveConfig();

    // 密钥统一写入独立 0600 密钥文件，绝不落入 custom-harnesses.json
    const providedKey = options.apiKey !== undefined ? options.apiKey : input.apiKey;
    if (kind !== 'custom-cli' && providedKey !== undefined) {
      const cleanKey = String(providedKey || '').trim();
      if (CONTROL_CHAR_RE.test(cleanKey)) {
        throw new Error('接口密钥不能包含换行或控制字符。');
      }
      if (cleanKey) {
        this._secrets.apiKeys[rawId] = cleanKey;
        this._saveSecrets();
      } else if (options.clearApiKey) {
        delete this._secrets.apiKeys[rawId];
        this._saveSecrets();
      }
    }

    return this._toPublicEntry(entry);
  }

  removeCustomHarness(id) {
    this.reloadIfChanged();
    const key = String(id || '').trim().toLowerCase();
    const idx = this._config.customHarnesses.findIndex((item) => item.id === key);
    if (idx < 0) return false;
    this._config.customHarnesses.splice(idx, 1);
    this._saveConfig();
    if (Object.prototype.hasOwnProperty.call(this._secrets.apiKeys, key)) {
      delete this._secrets.apiKeys[key];
      this._saveSecrets();
    }
    return true;
  }
}

export function createCustomHarnessStore(options = {}) {
  return new CustomHarnessStore(options);
}
