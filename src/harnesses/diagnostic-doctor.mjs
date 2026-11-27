import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { redactSensitive } from '../logger.mjs';
import { API_PROVIDER_PRESETS, getApiProviderPreset } from './custom-store.mjs';
import { FORBIDDEN_DASH_RE, JARGON_BLACKLIST, getHarnessLabel } from './labels.mjs';

const DEFAULT_PORT_TIMEOUT_MS = 600;
const MAX_DYNAMIC_PROGRAM_SUBDIRS = 40;

const SENSITIVE_KEY_NAME_RE = /(secret|token|password|passwd|apikey|api_key|authorization|cookie|private_key|credential)/i;
const SAFE_META_KEYS = new Set([
  'hasApiKey',
  'maskedApiKey',
  'requiresApiKey',
  'apiFallbackPreset',
  'presetId',
  'category',
  'status',
]);

const ENV_ALLOWLIST = new Set([
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'SHELL',
  'OS',
  'ComSpec',
]);

const JARGON_FALLBACK_WORD = '相关工具';

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const JARGON_PATTERNS = Object.freeze(
  JARGON_BLACKLIST.map((word) => new RegExp(escapeRegExp(word), 'gi')),
);

/**
 * 已知本地 CLI、桌面模型服务与主流 API 平台的识别画像，用于模糊匹配与针对性修复建议。
 */
export const DIAGNOSTIC_CATALOG = Object.freeze([
  Object.freeze({
    id: 'agy',
    label: 'Antigravity',
    kind: 'cli',
    binaries: Object.freeze(['agy']),
    aliases: Object.freeze(['agy', 'antigravity', '反重力']),
    loginGuide: '已经装好，登录 Antigravity 账号后点「重新检测」就能用。',
    installGuide: '如果还没装 Antigravity 命令行工具，可先安装后再点「重新检测」。',
  }),
  Object.freeze({
    id: 'claude',
    label: 'Claude',
    kind: 'cli',
    binaries: Object.freeze(['claude']),
    aliases: Object.freeze(['claude', 'claude code', 'anthropic', '克劳德']),
    loginGuide: '已经装好，点一下登录账号就能用。也可以用 Anthropic 兼容接口密钥直接接入。',
    installGuide: '可直接用接口密钥添加，不用装命令行。',
    apiFallbackPreset: 'custom-anthropic',
  }),
  Object.freeze({
    id: 'codex',
    label: 'Codex',
    kind: 'cli',
    binaries: Object.freeze(['codex']),
    aliases: Object.freeze(['codex', 'openai', 'chatgpt']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '可直接用接口密钥添加，不用装命令行。',
    apiFallbackPreset: 'openrouter',
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Gemini',
    kind: 'cli',
    binaries: Object.freeze(['gemini']),
    aliases: Object.freeze(['gemini', 'gemini cli', 'google']),
    loginGuide: '已经装好，点一下登录并授权，然后点「重新检测」就能用。',
    installGuide: '可直接用接口密钥接入，不用装命令行。',
    apiFallbackPreset: 'openrouter',
  }),
  Object.freeze({
    id: 'arkcli',
    label: '豆包 (火山方舟)',
    kind: 'cli',
    binaries: Object.freeze(['arkcli']),
    aliases: Object.freeze(['豆包', 'doubao', 'ark', 'arkcli', '火山', '火山方舟', '豆包编程版', 'ark-coding-plan']),
    loginGuide: '已经装好，点一下登录账号就能用。也可以选「火山方舟豆包」预设直接填接口密钥。',
    installGuide: '可以直接点「通过接口密钥添加」，选「火山方舟豆包」预设填上密钥就能立刻用，不用装命令行。',
    apiFallbackPreset: 'volces-ark',
  }),
  Object.freeze({
    id: 'qwen',
    label: '通义千问',
    kind: 'cli',
    binaries: Object.freeze(['qwen']),
    aliases: Object.freeze(['千问', '通义', '通义千问', 'qwen', 'qwen code', 'dashscope', '阿里']),
    loginGuide: '已经装好，点一下登录账号就能用。也可以选「阿里云百炼」预设直接填接口密钥。',
    installGuide: '可直接选「阿里云百炼」预设填接口密钥，不用装命令行。',
    apiFallbackPreset: 'dashscope',
  }),
  Object.freeze({
    id: 'bl',
    label: '阿里云百炼',
    kind: 'cli',
    binaries: Object.freeze(['bl']),
    aliases: Object.freeze(['bl', 'bailian', '百炼', '阿里云百炼', '通义百炼']),
    loginGuide: '已经装好，点一下登录账号就能用。也可以选「阿里云百炼」预设直接填接口密钥。',
    installGuide: '可先安装阿里云百炼命令行工具 bl，或直接选「阿里云百炼」预设填接口密钥。',
    apiFallbackPreset: 'dashscope',
  }),
  Object.freeze({
    id: 'kimi',
    label: 'Kimi',
    kind: 'cli',
    binaries: Object.freeze(['kimi']),
    aliases: Object.freeze(['kimi', 'moonshot', '月之暗面']),
    loginGuide: '已经装好，点一下登录账号就能用。也可以选「Kimi 开放平台」预设直接填接口密钥。',
    installGuide: '可直接点「通过接口密钥添加」，选「Kimi 开放平台」预设填上密钥就能用。',
    apiFallbackPreset: 'moonshot',
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    kind: 'cli',
    binaries: Object.freeze(['opencode']),
    aliases: Object.freeze(['opencode', 'open code']),
    loginGuide: '已经装好，点一下设置模型账号，然后点「重新检测」就能用。',
    installGuide: '可从 OpenCode 官网安装命令行工具，或直接改用接口密钥接入。',
  }),
  Object.freeze({
    id: 'qoder',
    label: 'Qoder',
    kind: 'cli',
    binaries: Object.freeze(['qoder', 'qodercli']),
    aliases: Object.freeze(['qoder', 'qodercli']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '可先安装 Qoder 命令行工具，或在「手动指定路径」中选中它的程序文件。',
  }),
  Object.freeze({
    id: 'omp',
    label: 'OMP',
    kind: 'cli',
    binaries: Object.freeze(['omp']),
    aliases: Object.freeze(['omp', 'oh-my-pi']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装 OMP，可先安装命令行后再重新检测。',
  }),
  Object.freeze({
    id: 'pi',
    label: 'Pi',
    kind: 'cli',
    binaries: Object.freeze(['pi']),
    aliases: Object.freeze(['pi', 'pi-coding-agent']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装 Pi，可先安装命令行后再重新检测。',
  }),
  Object.freeze({
    id: 'kiro',
    label: 'Kiro',
    kind: 'cli',
    binaries: Object.freeze(['kiro-cli']),
    aliases: Object.freeze(['kiro', 'kiro-cli', 'amazon q', 'aws q']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装 Kiro 命令行工具（kiro-cli），可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'copilot',
    label: 'GitHub Copilot',
    kind: 'cli',
    binaries: Object.freeze(['copilot']),
    aliases: Object.freeze(['copilot', 'github copilot', 'gh copilot']),
    loginGuide: '已经装好，点一下登录 GitHub 账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装 GitHub Copilot 命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'trae',
    label: '字节 Trae',
    kind: 'cli',
    binaries: Object.freeze(['trae-agent', 'trae-cli', 'trae']),
    aliases: Object.freeze(['trae', 'trae-cli', 'trae-agent', '字节 trae']),
    loginGuide: '打开 Trae 登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装字节 Trae 命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'codebuddy',
    label: '腾讯 CodeBuddy',
    kind: 'cli',
    binaries: Object.freeze(['codebuddy', 'cbc']),
    aliases: Object.freeze(['codebuddy', 'cbc', '腾讯 codebuddy']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装腾讯 CodeBuddy 命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'workbuddy',
    label: '腾讯 WorkBuddy',
    kind: 'cli',
    binaries: Object.freeze(['workbuddy']),
    aliases: Object.freeze(['workbuddy', '腾讯 workbuddy']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装腾讯 WorkBuddy 命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'iflow',
    label: '阿里心流',
    kind: 'cli',
    binaries: Object.freeze(['iflow']),
    aliases: Object.freeze(['iflow', '心流', '阿里心流']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装阿里心流命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'zcode',
    label: '智谱 ZCode',
    kind: 'cli',
    binaries: Object.freeze(['zcode']),
    aliases: Object.freeze(['zcode', '智谱 zcode']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装智谱 ZCode 命令行工具，可先安装后再重新检测。',
    apiFallbackPreset: 'zhipu',
  }),
  Object.freeze({
    id: 'codearts',
    label: '华为云码道',
    kind: 'cli',
    binaries: Object.freeze(['codearts']),
    aliases: Object.freeze(['codearts', '码道', '华为云码道']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装华为云码道命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'comate',
    label: '百度文心快码',
    kind: 'cli',
    binaries: Object.freeze(['comatecli', 'comate']),
    aliases: Object.freeze(['comate', 'comatecli', '文心快码', '百度文心快码']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装百度文心快码命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'mimo',
    label: '小米 MiMo',
    kind: 'cli',
    binaries: Object.freeze(['mimo', 'mimocode']),
    aliases: Object.freeze(['mimo', 'mimocode', '小米 mimo']),
    loginGuide: '已经装好，点一下登录账号，然后点「重新检测」就能用。',
    installGuide: '如果尚未安装小米 MiMo 命令行工具，可先安装后再重新检测。',
  }),
  Object.freeze({
    id: 'cursor',
    label: 'Cursor',
    kind: 'cli',
    binaries: Object.freeze(['cursor-agent', 'cursor']),
    aliases: Object.freeze(['cursor', 'cursor-agent', 'cursor cli']),
    loginGuide: '打开 Cursor 登录账号后就能用。',
    installGuide: 'Cursor 桌面软件本身不是独立命令行服务，请安装 cursor-agent 或改用对应模型的接口密钥。',
    apiFallbackPreset: 'openrouter',
  }),
  Object.freeze({
    id: 'ollama',
    label: 'Ollama 本地模型',
    kind: 'local-service',
    binaries: Object.freeze(['ollama']),
    aliases: Object.freeze(['ollama', '本地模型', '本地大模型']),
    localPort: 11434,
    localBaseUrl: 'http://127.0.0.1:11434/v1',
    serviceStartGuide: '请先打开 Ollama 应用，启动后再点「通过接口密钥添加」连到 http://127.0.0.1:11434/v1（密钥可留空）。',
    installGuide: '电脑上还没安装 Ollama，请先到 ollama.com 下载安装，再运行一次模型。',
    apiFallbackPreset: 'custom-openai',
  }),
  Object.freeze({
    id: 'lmstudio',
    label: 'LM Studio 本地模型',
    kind: 'local-service',
    binaries: Object.freeze(['lms']),
    aliases: Object.freeze(['lm studio', 'lmstudio', 'lms']),
    localPort: 1234,
    localBaseUrl: 'http://127.0.0.1:1234/v1',
    serviceStartGuide: '请打开 LM Studio 并开启左下角 Local Server（默认 1234 端口），然后连接到 http://127.0.0.1:1234/v1。',
    installGuide: '电脑上还没安装 LM Studio，请到 lmstudio.ai 安装并开启本地服务。',
    apiFallbackPreset: 'custom-openai',
  }),
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['deepseek', '深度求索', 'ds']),
    apiFallbackPreset: 'deepseek',
    apiGuide: 'DeepSeek 不需要安装本地命令行，直接在页面点「通过接口密钥添加」，选 DeepSeek 预设并贴入密钥就能立刻使用。',
  }),
  Object.freeze({
    id: 'siliconflow',
    label: '硅基流动',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['siliconflow', '硅基流动', '硅基']),
    apiFallbackPreset: 'siliconflow',
    apiGuide: '硅基流动通过接口密钥直连，点「通过接口密钥添加」选「硅基流动」预设贴入密钥即可。',
  }),
  Object.freeze({
    id: 'zhipu',
    label: '智谱清言 / GLM',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['zhipu', '智谱', '智谱清言', 'glm', 'bigmodel']),
    apiFallbackPreset: 'zhipu',
    apiGuide: '智谱模型通过接口密钥直连，点「通过接口密钥添加」选「智谱开放平台」预设贴入密钥即可。',
  }),
  Object.freeze({
    id: 'minimax',
    label: 'MiniMax',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['minimax', '海螺']),
    apiFallbackPreset: 'minimax',
    apiGuide: 'MiniMax 通过接口密钥直连，点「通过接口密钥添加」选 MiniMax 预设贴入密钥即可。',
  }),
  Object.freeze({
    id: 'stepfun',
    label: '阶跃星辰',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['stepfun', '阶跃', '阶跃星辰', '跃问']),
    apiFallbackPreset: 'stepfun',
    apiGuide: '阶跃星辰通过接口密钥直连，点「通过接口密钥添加」选「阶跃星辰」预设贴入密钥即可。',
  }),
  Object.freeze({
    id: 'hunyuan',
    label: '腾讯混元',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['hunyuan', '混元', '腾讯混元']),
    apiFallbackPreset: 'hunyuan',
    apiGuide: '腾讯混元通过接口密钥直连，点「通过接口密钥添加」选「腾讯混元」预设贴入密钥即可。',
  }),
  Object.freeze({
    id: 'qianfan',
    label: '百度千帆 / 文心',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['qianfan', '千帆', '百度千帆', '文心', '文心一言', 'ernie']),
    apiFallbackPreset: 'qianfan',
    apiGuide: '百度千帆通过接口密钥直连，点「通过接口密钥添加」选「百度千帆」预设贴入密钥即可。',
  }),
  Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'api-only',
    binaries: Object.freeze([]),
    aliases: Object.freeze(['openrouter']),
    apiFallbackPreset: 'openrouter',
    apiGuide: 'OpenRouter 通过接口密钥直连，点「通过接口密钥添加」选 OpenRouter 预设贴入密钥即可。',
  }),
]);

function normalizeDirKey(dirPath, platform) {
  const trimmed = String(dirPath || '').trim().replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function getPathDirsSet(env, platform) {
  const rawPath = env?.PATH || env?.Path || env?.path || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const set = new Set();
  for (const part of String(rawPath).split(delimiter)) {
    const clean = part.trim().replace(/^"(.*)"$/, '$1');
    if (!clean) continue;
    set.add(normalizeDirKey(clean, platform));
  }
  return set;
}

/**
 * 收集 25+ 个常见的非 PATH 用户安装目录，并合并用户额外配置的扫描目录。
 */
export function collectUnlistedSearchDirs({
  platform = process.platform,
  env = process.env,
  homeDir = '',
  customStore = null,
  readdirSync = fs.readdirSync,
  existsSync = fs.existsSync,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const resolvedHome =
    homeDir ||
    (platform === 'win32' ? env?.USERPROFILE || env?.HOME : env?.HOME || env?.USERPROFILE) ||
    os.homedir();

  const candidates = [];
  const add = (dir) => {
    const clean = String(dir || '').trim();
    if (clean) candidates.push(clean);
  };

  if (platform === 'win32') {
    const appData = env?.APPDATA || (resolvedHome ? pathMod.join(resolvedHome, 'AppData', 'Roaming') : '');
    const localAppData = env?.LOCALAPPDATA || (resolvedHome ? pathMod.join(resolvedHome, 'AppData', 'Local') : '');

    if (appData) {
      add(pathMod.join(appData, 'npm'));
      add(pathMod.join(appData, 'pnpm'));
      add(pathMod.join(appData, 'nvm'));
      add(pathMod.join(appData, 'Yarn', 'bin'));
    }
    if (localAppData) {
      add(pathMod.join(localAppData, 'pnpm'));
      add(pathMod.join(localAppData, 'Yarn', 'bin'));
      add(pathMod.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
      add(pathMod.join(localAppData, 'Volta', 'bin'));
      add(pathMod.join(localAppData, 'Programs', 'Ollama'));
      add(pathMod.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin'));
      add(pathMod.join(localAppData, 'Programs', 'Antigravity', 'bin'));
      add(pathMod.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'));
      add(pathMod.join(localAppData, 'Programs', 'Claude'));
      add(pathMod.join(localAppData, 'Programs', 'Qoder', 'bin'));
      add(pathMod.join(localAppData, 'Programs', 'LM Studio', 'resources', 'app', '.webpack'));
      add(pathMod.join(localAppData, 'Programs', 'Python', 'Scripts'));
      add(pathMod.join(localAppData, 'Kiro-Cli'));
      add(pathMod.join(localAppData, 'agy', 'bin'));

      // 枚举 AppData\Local\Programs 下一层子目录及其 bin 子目录
      const programsRoot = pathMod.join(localAppData, 'Programs');
      try {
        if (existsSync(programsRoot)) {
          const entries = readdirSync(programsRoot, { withFileTypes: true });
          let count = 0;
          for (const entry of entries) {
            if (count >= MAX_DYNAMIC_PROGRAM_SUBDIRS) break;
            const name = typeof entry === 'string' ? entry : entry?.name;
            if (!name || name.startsWith('.')) continue;
            if (typeof entry !== 'string' && typeof entry?.isDirectory === 'function' && !entry.isDirectory()) continue;
            count += 1;
            const sub = pathMod.join(programsRoot, name);
            add(sub);
            add(pathMod.join(sub, 'bin'));
          }
        }
      } catch {
        // Ignore directory listing errors.
      }
    }
    if (resolvedHome) {
      add(pathMod.join(resolvedHome, '.bun', 'bin'));
      add(pathMod.join(resolvedHome, '.local', 'bin'));
      add(pathMod.join(resolvedHome, '.cargo', 'bin'));
      add(pathMod.join(resolvedHome, 'scoop', 'shims'));
      add(pathMod.join(resolvedHome, '.volta', 'bin'));
      add(pathMod.join(resolvedHome, '.fnm', 'aliases', 'default'));
      add(pathMod.join(resolvedHome, '.nvm', 'current'));
      add(pathMod.join(resolvedHome, '.claude', 'local'));
      add(pathMod.join(resolvedHome, '.opencode', 'bin'));
      add(pathMod.join(resolvedHome, '.qoder', 'bin'));
      add(pathMod.join(resolvedHome, '.qoder', 'bin', 'qodercli'));
      add(pathMod.join(resolvedHome, '.qoder', 'entry'));
      add(pathMod.join(resolvedHome, '.antigravity', 'bin'));
      add(pathMod.join(resolvedHome, '.pyenv', 'pyenv-win', 'shims'));
      add(pathMod.join(resolvedHome, 'bin'));
    }
  } else {
    add('/opt/homebrew/bin');
    add('/opt/homebrew/sbin');
    add('/usr/local/bin');
    add('/usr/bin');
    add('/snap/bin');
    if (platform === 'darwin') {
      add('/Applications/Cursor.app/Contents/Resources/app/bin');
      add('/Applications/Ollama.app/Contents/Resources');
    }
    if (resolvedHome) {
      add(pathMod.join(resolvedHome, '.local', 'bin'));
      add(pathMod.join(resolvedHome, '.npm-global', 'bin'));
      add(pathMod.join(resolvedHome, '.npm', 'bin'));
      add(pathMod.join(resolvedHome, 'Library', 'pnpm'));
      add(pathMod.join(resolvedHome, '.local', 'share', 'pnpm'));
      add(pathMod.join(resolvedHome, '.pnpm-global', 'bin'));
      add(pathMod.join(resolvedHome, '.bun', 'bin'));
      add(pathMod.join(resolvedHome, '.cargo', 'bin'));
      add(pathMod.join(resolvedHome, '.volta', 'bin'));
      add(pathMod.join(resolvedHome, '.yarn', 'bin'));
      add(pathMod.join(resolvedHome, '.claude', 'local'));
      add(pathMod.join(resolvedHome, '.opencode', 'bin'));
      add(pathMod.join(resolvedHome, '.qoder', 'bin'));
      add(pathMod.join(resolvedHome, '.nvm', 'current', 'bin'));
      add(pathMod.join(resolvedHome, '.fnm', 'current', 'bin'));
      add(pathMod.join(resolvedHome, 'bin'));
    }
  }

  // 合并用户配置的额外扫描目录
  if (customStore && typeof customStore.getExtraScanDirs === 'function') {
    for (const extra of customStore.getExtraScanDirs()) {
      add(extra);
    }
  }

  // 去重，并标记哪些目录不在 PATH 中
  const pathSet = getPathDirsSet(env, platform);
  const seen = new Set();
  const ordered = [];
  for (const dir of candidates) {
    const key = normalizeDirKey(dir, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    ordered.push({
      dir,
      inPath: pathSet.has(key),
    });
  }
  return ordered;
}

function findBinaryInDirs(binaries, dirEntries, { platform, existsSync }) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : [''];

  for (const entry of dirEntries) {
    for (const binName of binaries) {
      const clean = String(binName || '').trim();
      if (!clean) continue;
      const hasExt = platform === 'win32' && /\.[a-z0-9]+$/i.test(clean);
      const tryExts = hasExt ? [''] : exts;
      for (const ext of tryExts) {
        const candidate = pathMod.join(entry.dir, `${clean}${ext}`);
        try {
          if (existsSync(candidate)) {
            return {
              path: candidate,
              inPath: entry.inPath,
              dir: entry.dir,
            };
          }
        } catch {
          // Ignore fs check error.
        }
      }
    }
  }
  return null;
}

function defaultProbeLocalPort(port, timeoutMs = DEFAULT_PORT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      resolve(open);
    };
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.destroy();
      finish(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      finish(false);
    });
    socket.once('error', () => {
      socket.destroy();
      finish(false);
    });
  });
}

const DIAGNOSIS_QUERY_STOPWORDS_RE =
  /(?:请问|问一下|问下|问诊|问|为什么|为啥|怎么|老是|总是|还是|一直|帮我|麻烦|能不能|可以|想要|想用|电脑上的|电脑上|电脑里|电脑|本机的|本机|本地的|本地|我的|检测不到|扫描不到|扫不到|识别不到|没检测到|没扫到|没识别到|找不到|没看到|看不到|没有显示|没有|用不了|不能用|无法使用|连不上|自检|诊断|排查|一下|命令行|工具|软件|程序|服务|模型|助手|ai|里|的|呢|呀|啊|吗|吧)/gi;

function tokenMatchesQuery(queryLower, tokenLower) {
  if (!queryLower || !tokenLower) return false;
  if (queryLower === tokenLower) return true;
  // Short ASCII tokens (<= 3 chars like pi, bl, ds, agy, omp, glm, lms, cbc) must match on token boundaries
  if (/^[a-z0-9_-]{1,3}$/i.test(tokenLower)) {
    const boundaryRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(tokenLower)}(?:$|[^a-z0-9])`, 'i');
    return boundaryRe.test(queryLower);
  }
  return queryLower.includes(tokenLower) || (queryLower.length >= 3 && tokenLower.includes(queryLower));
}

export function cleanDiagnosisTargetQuery(rawQuery) {
  const raw = String(rawQuery || '').trim();
  if (!raw) return '';
  const matched = matchCatalogByQuery(raw);
  if (matched.length > 0) {
    return matched[0].id;
  }
  const cleaned = raw
    .replace(DIAGNOSIS_QUERY_STOPWORDS_RE, ' ')
    .replace(/[？?！!，,。.、：:；;"'“”‘’（）()\[\]【】\s]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  // Reject residual single generic Chinese particles or punctuation
  if (/^[\u4e00-\u9fa5]$/.test(cleaned)) return '';
  return cleaned;
}

function matchCatalogByQuery(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];

  const exact = [];
  const partial = [];
  for (const item of DIAGNOSTIC_CATALOG) {
    const haystack = [item.id, item.label, ...item.aliases].map((s) => String(s || '').toLowerCase()).filter(Boolean);
    if (haystack.some((token) => token === q)) {
      exact.push(item);
    } else if (haystack.some((token) => tokenMatchesQuery(q, token))) {
      partial.push(item);
    }
  }
  return exact.length > 0 ? exact : partial;
}

function isApiKeyMissingReason(reason, { installedLocalCli = false } = {}) {
  if (installedLocalCli) return false;
  return /(api[_\s-]*key|密钥|token|未配置.*key)/i.test(String(reason || ''));
}

function normalizeDoctorChannel(channel) {
  return String(channel || '').trim().toLowerCase() === 'feishu' ? 'feishu' : 'web';
}

/**
 * 将包含网页端专属按钮说法的文案转为飞书聊天卡片可用指引，彻底消灭飞书上的网页「幽灵按钮」。
 */
export function adaptDoctorTextForChannel(text, channel = 'web') {
  let out = String(text || '');
  if (normalizeDoctorChannel(channel) !== 'feishu') {
    return out;
  }
  out = out
    .replace(/直接点击下方?[「『]绑定\s*([^」』]+?)\s*路径并启用[」』]/g, '直接点击下方「启用 $1」')
    .replace(/点击下方?[「『]绑定\s*([^」』]+?)\s*路径并启用[」』]/g, '点击下方「启用 $1」')
    .replace(/[「『]绑定\s*([^」』]+?)\s*路径并启用[」』]/g, '「启用 $1」')
    .replace(/[「『]一键绑定启用\s*([^」』]+?)[」』]/g, '「启用 $1」')
    .replace(/(?:可以?)?直接(?:在页面)?点(?:击)?(?:下方)?[「『](?:通过接口密钥添加|用接口密钥)[」』][^。！\n]*/g, '可在电脑端助手管理页添加接口密钥，配好后回飞书点下方「重新检查」')
    .replace(/在页面点(?:击)?[「『](?:通过接口密钥添加|用接口密钥)[」』][^。！\n]*/g, '可在电脑端助手管理页添加接口密钥，配好后回飞书点下方「重新检查」')
    .replace(/点(?:击)?(?:下方)?[「『](?:通过接口密钥添加|用接口密钥)[」』][^。！\n]*/g, '在电脑端助手管理页添加接口密钥，配好后回飞书点下方「重新检查」')
    .replace(/(?:也)?(?:可以?)?点(?:击)?(?:下方)?[「『](?:手动指定路径|填程序位置)[」』][^。！\n]*/g, '可在电脑端助手管理页指定安装路径，配好后回飞书点下方「重新检查」')
    .replace(/在[「『](?:手动指定路径|填程序位置)[」』][^。！\n]*/g, '在电脑端助手管理页指定安装路径，配好后回飞书点下方「重新检查」')
    .replace(/点(?:击)?(?:下方)?[「『]一键接入\s*([^」』]+?)[」』][^。！\n]*/g, '在电脑端助手管理页接入 $1，配好后回飞书点下方「重新检查」')
    .replace(/回到页面点(?:击)?[「『]重新检测[」』]/g, '回飞书点下方「重新检查」')
    .replace(/然后点(?:击)?[「『]重新检测[」』]/g, '配好后回飞书点下方「重新检查」')
    .replace(/后再点(?:击)?[「『]重新检测[」』]/g, '后回飞书点下方「重新检查」')
    .replace(/再重新检测/g, '后回飞书点下方「重新检查」')
    .replace(/直接在页面选[「『]([^」』]+?)[」』]预设填入接口密钥/g, '可在电脑端助手管理页选「$1」添加接口密钥，配好后回飞书点下方「重新检查」')
    .replace(/直接选[「『]([^」』]+?)[」』]预设填(?:入)?接口密钥/g, '在电脑端助手管理页选「$1」添加接口密钥，配好后回飞书点下方「重新检查」')
    .replace(/「重新自检」/g, '「重新检查」')
    .replace(/「切换 AI」/g, '「换回答的 AI」')
    .replace(/可{2,}/g, '可');
  return out;
}

/**
 * 清理输出文案中的破折号与黑话，确保给用户的每一句都是干净的大白话。
 */
export function cleanDoctorReplyText(text, { channel = 'web', surface = '' } = {}) {
  let out = adaptDoctorTextForChannel(String(text || ''), channel || surface || 'web');
  out = out
    .replace(/打开终端运行[^。；\n]*/g, '登录账号后就能用')
    .replace(/在?终端(?:里|中)?运行\s*[a-z0-9._-]+(?:\s+[a-z0-9._-]+)*/gi, '登录账号')
    .replace(/在终端/g, '在电脑上')
    .replace(/(?:npm|pnpm|yarn)\s+(?:install|i)\s+-g\s+[^\s。；,，]+/gi, '这个工具')
    .replace(/凭证/g, '登录状态');
  out = out.replace(new RegExp(FORBIDDEN_DASH_RE.source, 'g'), '，');
  for (const pattern of JARGON_PATTERNS) {
    out = out.replace(pattern, JARGON_FALLBACK_WORD);
  }
  return out.replace(/，{2,}/g, '，').trim();
}

/**
 * 严格脱敏任何即将送给就绪 AI 或返回给前端的诊断上下文，确保零密钥、零敏感环境变量外泄。
 */
export function sanitizeDiagnosticPayload(value, extraSecrets = []) {
  if (value == null) return value;
  if (typeof value === 'string') {
    let out = redactSensitive(value, extraSecrets);
    out = out
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
      .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
      .replace(/((?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)[^\s"',;}\n]+/gi, '$1[REDACTED]');
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticPayload(item, extraSecrets));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'env' && v && typeof v === 'object') {
        const safeEnv = {};
        for (const [ek, ev] of Object.entries(v)) {
          if (ENV_ALLOWLIST.has(ek)) {
            safeEnv[ek] = sanitizeDiagnosticPayload(String(ev ?? ''), extraSecrets);
          }
        }
        out[k] = safeEnv;
        continue;
      }
      if (!SAFE_META_KEYS.has(k) && SENSITIVE_KEY_NAME_RE.test(k)) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = sanitizeDiagnosticPayload(v, extraSecrets);
      }
    }
    return out;
  }
  return value;
}

/**
 * 「为什么检测不到我的 AI」深度探测。
 * 扫描 PATH、25+ 个常见非标准目录、用户自定义扫描目录和本地模型端口，并给出精准分类与一键修复动作。
 */
export async function runHarnessDiagnostics({
  targetQuery = '',
  registryHarnesses = [],
  customStore = null,
  channel = '',
  surface = '',
  platform = process.platform,
  env = process.env,
  homeDir = '',
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
  probeExecFn = null,
  probePortFn = defaultProbeLocalPort,
} = {}) {
  const resolvedChannel = normalizeDoctorChannel(channel || surface || 'web');
  const isFeishu = resolvedChannel === 'feishu';
  const regMap = new Map();
  for (const item of Array.isArray(registryHarnesses) ? registryHarnesses : []) {
    if (item && item.id) {
      regMap.set(String(item.id).toLowerCase(), item);
    }
  }

  const publicCustomState = customStore && typeof customStore.getPublicState === 'function' ? customStore.getPublicState() : null;
  const customApiEntries = Array.isArray(publicCustomState?.customHarnesses) ? publicCustomState.customHarnesses : [];
  const pathOverrides = publicCustomState?.pathOverrides || {};

  const searchDirs = collectUnlistedSearchDirs({
    platform,
    env,
    homeDir,
    customStore,
    readdirSync,
    existsSync,
  });
  const unlistedDirs = searchDirs.filter((d) => !d.inPath);
  const pathDirs = searchDirs.filter((d) => d.inPath);

  // 本地模型服务端口探测（Ollama 11434 / LM Studio 1234）
  const localServices = [];
  for (const item of DIAGNOSTIC_CATALOG.filter((c) => c.kind === 'local-service')) {
    let portOpen = false;
    try {
      portOpen = Boolean(await probePortFn(item.localPort));
    } catch {
      portOpen = false;
    }
    localServices.push({
      id: item.id,
      label: item.label,
      port: item.localPort,
      baseUrl: item.localBaseUrl,
      open: portOpen,
    });
  }
  const localServiceMap = new Map(localServices.map((s) => [s.id, s]));

  // 决定要诊断的目标集合：先做停用词清洗，避免把「问 为什么」等残渣当作陌生软件名
  const queryTrimmed = cleanDiagnosisTargetQuery(targetQuery);
  const matchedCatalog = queryTrimmed ? matchCatalogByQuery(queryTrimmed) : [];
  let targets;
  if (queryTrimmed && matchedCatalog.length > 0) {
    targets = matchedCatalog;
  } else {
    targets = DIAGNOSTIC_CATALOG.filter((item) => {
      if (item.kind === 'api-only') return false;
      const reg = regMap.get(item.id);
      if (reg && reg.ready) return false;
      return true;
    });
  }

  const findings = [];
  const quickActions = [];

  for (const item of targets) {
    const reg = regMap.get(item.id);
    const displayLabel = getHarnessLabel(item.id, item.label);

    // 1. 纯 API 平台（如 DeepSeek、智谱、硅基流动）
    if (item.kind === 'api-only') {
      const configured = customApiEntries.find(
        (c) => c.enabled !== false && (c.presetId === item.apiFallbackPreset || c.id.includes(item.id)),
      );
      if (configured && configured.hasApiKey) {
        findings.push({
          id: item.id,
          label: displayLabel,
          category: 'ready',
          discoveredBinPath: '',
          message: `${displayLabel} 已通过接口密钥配置好，可以直接切换使用。`,
          fixSteps: [],
          quickAction: null,
        });
      } else {
        const preset = getApiProviderPreset(item.apiFallbackPreset);
        const action = {
          type: 'add_api_key',
          presetId: preset?.id || item.apiFallbackPreset || 'custom-openai',
          label: `通过接口密钥添加 ${displayLabel}`,
        };
        quickActions.push(action);
        findings.push({
          id: item.id,
          label: displayLabel,
          category: 'needs_api_key',
          presetId: action.presetId,
          discoveredBinPath: '',
          message: isFeishu
            ? `${displayLabel} 需要填入接口密钥才能用，可在电脑端助手管理页选择「${preset?.label || displayLabel}」添加，配好后回飞书点下方「重新检查」。`
            : item.apiGuide || `${displayLabel} 需要填入接口密钥后使用。`,
          fixSteps: [
            isFeishu
              ? `在电脑端助手管理页添加「${preset?.label || displayLabel}」接口密钥，配好后回飞书点下方「重新检查」。`
              : `在页面切到「用接口密钥」，选择「${preset?.label || displayLabel}」并填入密钥即可。`,
          ],
          quickAction: action,
        });
      }
      continue;
    }

    // 2. 本地模型服务（Ollama / LM Studio）
    if (item.kind === 'local-service') {
      const svc = localServiceMap.get(item.id);
      const foundInUnlisted = findBinaryInDirs(item.binaries, unlistedDirs, { platform, existsSync });
      const foundInPath = findBinaryInDirs(item.binaries, pathDirs, { platform, existsSync });
      const discoveredPath = foundInPath?.path || foundInUnlisted?.path || '';

      if (svc?.open) {
        const action = {
          type: 'add_local_api',
          presetId: 'custom-openai',
          baseUrl: item.localBaseUrl,
          label: `一键接入 ${displayLabel}`,
        };
        quickActions.push(action);
        findings.push({
          id: item.id,
          label: displayLabel,
          category: 'ready',
          discoveredBinPath: discoveredPath,
          localPort: item.localPort,
          localBaseUrl: item.localBaseUrl,
          message: isFeishu
            ? `已检测到 ${displayLabel} 正在本机 ${item.localPort} 端口运行，可在电脑端助手管理页接入（地址 ${item.localBaseUrl}），配好后回飞书点下方「重新自检」。`
            : `已检测到 ${displayLabel} 正在本机 ${item.localPort} 端口运行，可直接作为自定义接口接入。`,
          fixSteps: [
            isFeishu
              ? `在电脑端助手管理页接入 ${displayLabel}（地址 ${item.localBaseUrl}），配好后回飞书点下方「重新自检」。`
              : `点击「一键接入 ${displayLabel}」，地址会自动填好为 ${item.localBaseUrl}。`,
          ],
          quickAction: action,
        });
      } else if (discoveredPath) {
        findings.push({
          id: item.id,
          label: displayLabel,
          category: 'port_closed',
          discoveredBinPath: discoveredPath,
          localPort: item.localPort,
          localBaseUrl: item.localBaseUrl,
          message: `在电脑上找到了 ${displayLabel}，但它的本地服务（${item.localPort} 端口）目前没有启动。`,
          fixSteps: [adaptDoctorTextForChannel(item.serviceStartGuide, resolvedChannel)],
          quickAction: null,
        });
      } else if (queryTrimmed) {
        findings.push({
          id: item.id,
          label: displayLabel,
          category: 'not_installed',
          discoveredBinPath: '',
          localPort: item.localPort,
          message: `本机未检测到 ${displayLabel} 程序，且 ${item.localPort} 端口未开启。`,
          fixSteps: [adaptDoctorTextForChannel(item.installGuide, resolvedChannel)],
          quickAction: null,
        });
      }
      continue;
    }

    // 3. 本地 CLI 工具
    if (reg?.ready) {
      findings.push({
        id: item.id,
        label: displayLabel,
        category: 'ready',
        discoveredBinPath: reg.binaryPath || '',
        message: `${displayLabel} 已经就绪，可以直接在列表中选择使用。`,
        fixSteps: [],
        quickAction: null,
      });
      continue;
    }

    if (reg?.installed) {
      const needsKey = isApiKeyMissingReason(reg.reason, { installedLocalCli: item.kind === 'cli' });
      const category = needsKey ? 'needs_api_key' : 'needs_login';
      const action = item.apiFallbackPreset
        ? {
            type: 'add_api_key',
            presetId: item.apiFallbackPreset,
            label: `改用 ${displayLabel} 接口密钥添加`,
          }
        : null;
      if (action) quickActions.push(action);
      findings.push({
        id: item.id,
        label: displayLabel,
        category,
        discoveredBinPath: reg.binaryPath || '',
        presetId: item.apiFallbackPreset || '',
        message: needsKey
          ? `已经找到 ${displayLabel}，但还没有填写对应的接口密钥。`
          : `已经找到 ${displayLabel}，但它还没有登录账号。`,
        fixSteps: [adaptDoctorTextForChannel(item.loginGuide, resolvedChannel)],
        quickAction: action,
      });
      continue;
    }

    // 未在 PATH 检测到：深度扫描 25+ 个非标准目录与额外扫描目录
    const unlistedHit = findBinaryInDirs(item.binaries, unlistedDirs, { platform, existsSync });
    const overrideHit =
      !unlistedHit && pathOverrides[item.id] && existsSync(pathOverrides[item.id])
        ? { path: pathOverrides[item.id], inPath: false }
        : null;
    const hit = unlistedHit || overrideHit;

    if (hit) {
      let versionHint = '';
      if (typeof probeExecFn === 'function') {
        try {
          const res = await probeExecFn(hit.path, ['--version']);
          if (res && res.code === 0) {
            versionHint = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
          }
        } catch {
          // Ignore version probe failure; file existence is still valid for binding.
        }
      }

      const action = {
        type: 'bind_path_override',
        harnessId: item.id,
        binPath: hit.path,
        label: isFeishu ? `启用 ${displayLabel}` : `绑定 ${displayLabel} 路径并启用`,
      };
      quickActions.push(action);
      findings.push({
        id: item.id,
        label: displayLabel,
        category: 'found_in_unlisted_dir',
        discoveredBinPath: hit.path,
        versionHint: sanitizeDiagnosticPayload(versionHint),
        message: `在电脑的非系统路径目录里找到了 ${displayLabel}（${hit.path}），只是它不在默认命令行 PATH 里，所以刚才没扫到。`,
        fixSteps: [
          isFeishu
            ? `直接点击下方「启用 ${displayLabel}」，不用自己配环境变量。`
            : `直接点击「绑定 ${displayLabel} 路径并启用」，不用自己配环境变量。`,
        ],
        quickAction: action,
      });
      continue;
    }

    // 既不在 PATH 也不在非标准目录
    const preset = item.apiFallbackPreset ? getApiProviderPreset(item.apiFallbackPreset) : null;
    const action = preset
      ? {
          type: 'add_api_key',
          presetId: preset.id,
          label: `通过接口密钥添加 ${preset.label}`,
        }
      : null;
    if (action && queryTrimmed) {
      quickActions.push(action);
    }

    // 全局未指定查询时，避免把用户从未装过的十几个工具全塞成 not_installed 噪音，只保留有针对性查询时的结果或放进 summary
    if (queryTrimmed) {
      findings.push({
        id: item.id,
        label: displayLabel,
        category: 'not_installed',
        discoveredBinPath: '',
        presetId: preset?.id || '',
        message: `在电脑常用安装目录里没有找到 ${displayLabel}。`,
        fixSteps: [adaptDoctorTextForChannel(item.installGuide, resolvedChannel)],
        quickAction: action,
      });
    }
  }

  // 用户查了完全陌生的工具名（不在内置表里）
  if (queryTrimmed && matchedCatalog.length === 0) {
    const cleanQuery = sanitizeDiagnosticPayload(queryTrimmed);
    const customAction = {
      type: 'add_api_key',
      presetId: 'custom-openai',
      label: '通过自定义接口或程序路径添加',
    };
    quickActions.push(customAction);
    findings.push({
      id: 'unknown',
      label: cleanQuery,
      category: 'not_installed',
      discoveredBinPath: '',
      message: isFeishu
        ? `暂未在内置清单和常用目录里找到「${cleanQuery}」。可在电脑端助手管理页添加接口密钥或指定安装路径，配好后回飞书点下方「重新自检」。`
        : `暂未在内置清单和常用目录里找到「${cleanQuery}」。如果它支持 OpenAI 或 Anthropic 接口，或者你有它的本地程序文件，可以直接手动添加。`,
      fixSteps: isFeishu
        ? ['可在电脑端助手管理页添加接口密钥或指定安装路径，配好后回飞书点下方「重新自检」。']
        : [
            '有接口地址和密钥时，点「通过接口密钥添加」选自定义接口。',
            '有本地可执行程序时，在自定义程序里填入完整路径即可。',
          ],
      quickAction: customAction,
    });
  }

  const readyHarnesses = (Array.isArray(registryHarnesses) ? registryHarnesses : [])
    .filter((h) => h && (h.ready === true || h.status === 'ready'))
    .map((h) => ({
      id: h.id,
      label: getHarnessLabel(h.id, h.name),
    }));

  const countsByCategory = {
    found_in_unlisted_dir: findings.filter((f) => f.category === 'found_in_unlisted_dir').length,
    needs_login: findings.filter((f) => f.category === 'needs_login').length,
    needs_api_key: findings.filter((f) => f.category === 'needs_api_key').length,
    port_closed: findings.filter((f) => f.category === 'port_closed').length,
    not_installed: findings.filter((f) => f.category === 'not_installed').length,
    ready: findings.filter((f) => f.category === 'ready').length,
  };

  return {
    channel: resolvedChannel,
    surface: resolvedChannel,
    targetQuery: sanitizeDiagnosticPayload(queryTrimmed),
    platform,
    scannedDirCount: searchDirs.length,
    unlistedDirCount: unlistedDirs.length,
    readyHarnesses,
    localServices,
    findings,
    quickActions,
    countsByCategory,
    availablePresetsCount: API_PROVIDER_PRESETS.length,
  };
}

function buildFallbackDiagnosisAdvice({ userQuestion, targetQuery, sanitizedSummary, channel = '', surface = '' }) {
  const resolvedChannel = normalizeDoctorChannel(
    channel || surface || sanitizedSummary?.channel || sanitizedSummary?.surface || 'web',
  );
  const isFeishu = resolvedChannel === 'feishu';
  const findings = Array.isArray(sanitizedSummary?.findings) ? sanitizedSummary.findings : [];
  const readyHarnesses = Array.isArray(sanitizedSummary?.readyHarnesses)
    ? sanitizedSummary.readyHarnesses.filter((h) => h && (h.label || h.id))
    : [];
  const readyFindings = findings.filter((f) => f.category === 'ready');
  const unlisted = findings.filter((f) => f.category === 'found_in_unlisted_dir');
  const needLogin = findings.filter((f) => f.category === 'needs_login');
  const needKey = findings.filter((f) => f.category === 'needs_api_key');
  const portClosed = findings.filter((f) => f.category === 'port_closed');
  const notInstalled = findings.filter((f) => f.category === 'not_installed');

  const cleanTarget = String(targetQuery || '').trim();
  const sentences = [];

  if (!cleanTarget && readyHarnesses.length > 0) {
    const names = readyHarnesses.map((h) => h.label || h.id).join('、');
    sentences.push(`当前电脑上已有 ${readyHarnesses.length} 款已就绪可直接使用的 AI：${names}。`);
  }

  if (cleanTarget && readyFindings.length > 0) {
    const first = readyFindings[0];
    sentences.push(
      isFeishu
        ? `${first.label} 已经就绪，可以直接点下方「换回答的 AI」或发送「换AI」选用它开始聊天。`
        : `${first.label} 已经就绪，可以直接在列表中选择使用。`,
    );
  }

  if (unlisted.length > 0) {
    const first = unlisted[0];
    sentences.push(
      `已经帮你从电脑的非默认目录里找到了 ${first.label}（路径在 ${first.discoveredBinPath}），刚才没检测到是因为这个目录不在系统默认命令路径里。`,
    );
    sentences.push(
      isFeishu
        ? `现在最省事的一步是直接点击下方「启用 ${first.label}」，点完马上就能用。`
        : `现在最省事的一步是直接点击「绑定 ${first.label} 路径并启用」，点完马上就能用。`,
    );
  }

  if (needLogin.length > 0) {
    const first = needLogin[0];
    const step = adaptDoctorTextForChannel(first.fixSteps?.[0] || '', resolvedChannel);
    sentences.push(`电脑上已经装了 ${first.label}，只是还没登录账号。${step}`.trim());
  }

  if (portClosed.length > 0) {
    const first = portClosed[0];
    const step = adaptDoctorTextForChannel(first.fixSteps?.[0] || '', resolvedChannel);
    sentences.push(`${first.label} 已经装在电脑里，但它的本地服务端口还没开。${step}`.trim());
  }

  if (needKey.length > 0) {
    const first = needKey[0];
    sentences.push(
      isFeishu
        ? `${first.label} 不需要本地命令行，可在电脑端助手管理页添加接口密钥，配好后回飞书点下方「重新检查」即可使用。`
        : `${first.label} 不需要本地命令行，直接切到「用接口密钥」选好预设、贴入接口密钥就能马上聊天。`,
    );
  }

  if (
    unlisted.length === 0 &&
    needLogin.length === 0 &&
    portClosed.length === 0 &&
    needKey.length === 0 &&
    notInstalled.length > 0
  ) {
    const first = notInstalled[0];
    const step = adaptDoctorTextForChannel(first.fixSteps?.[0] || '', resolvedChannel);
    sentences.push(`刚帮你在电脑常用目录都找了一遍，目前还没找到 ${first.label}。`);
    sentences.push(
      step ||
        (isFeishu
          ? '可在电脑端助手管理页添加接口密钥或指定安装路径，配好后回飞书点下方「重新检查」。'
          : '最省事的办法是直接切到「用接口密钥」，选一家国内或海外平台贴入密钥即可。'),
    );
  }

  if (
    !cleanTarget &&
    readyHarnesses.length > 0 &&
    unlisted.length === 0 &&
    needLogin.length === 0 &&
    portClosed.length === 0 &&
    needKey.length === 0 &&
    notInstalled.length === 0
  ) {
    sentences.push(
      isFeishu
        ? '已就绪的 AI 状态正常，发送「换AI」或点击下方「换回答的 AI」即可随时切换。如果想排查某一款未检测到的工具，可以直接发「自检 工具名」（比如「自检 kimi」）。'
        : '所有已就绪的 AI 状态正常，可直接切换使用；如果想排查某款未检测到的工具，可以在输入框里写上工具名定向排查。',
    );
  }

  if (sentences.length === 0) {
    if (readyHarnesses.length > 0) {
      const readyNames = readyHarnesses.map((h) => h.label || h.id).filter(Boolean).join('、');
      sentences.push(`本机已有 ${readyHarnesses.length} 个可直接使用的 AI（${readyNames}）。`);
      sentences.push(
        isFeishu
          ? '如果你装了其他工具却没扫到，可在电脑端助手管理页添加接口密钥或指定安装路径，配好后回飞书点下方「重新检查」。'
          : '如果你装了其他工具却没扫到，可以切到「用接口密钥」或「填程序位置」把它加进来。',
      );
    } else if (cleanTarget) {
      sentences.push(`目前电脑上还没有已登录的可用 AI，也没在常用目录里找到「${cleanTarget}」。`);
      sentences.push(
        isFeishu
          ? '可在电脑端助手管理页添加接口密钥或指定安装路径，配好后回飞书点下方「重新检查」。'
          : '最省事的一步是直接切到「用接口密钥」，从 DeepSeek、阿里云百炼、火山方舟豆包等预设里任选一家填入密钥就能立刻开始用。',
      );
    } else {
      sentences.push('目前电脑上还没有检测到已登录的可用 AI，也暂未在常用安装目录里扫描到已安装的命令行 AI 工具。');
      if (isFeishu) {
        sentences.push('可在电脑端助手管理页添加接口密钥或指定安装路径，配好后回飞书点下方「重新检查」。');
      } else {
        sentences.push('最省事的一步是直接切到「用接口密钥」，从 DeepSeek、阿里云百炼、火山方舟豆包等预设里任选一家填入密钥就能立刻开始用。');
        sentences.push('如果你已经在电脑别的文件夹装过命令行工具，也可以切到「填程序位置」把它直接选进来。');
      }
    }
  }

  return cleanDoctorReplyText(sentences.join('\n'), { channel: resolvedChannel });
}

function buildAdvisorPrompt({ userQuestion, targetQuery, sanitizedSummary, channel = '', surface = '' }) {
  const isFeishu =
    normalizeDoctorChannel(channel || surface || sanitizedSummary?.channel || sanitizedSummary?.surface || 'web') ===
    'feishu';
  const lines = [
    '你是用户的本地助手排障帮手。请严格依据下面已经脱敏的本机扫描结果，用 3 到 5 句通俗中文回答用户。',
    '写作要求：',
    '1. 必须如实依据 readyHarnesses 字段说明当前电脑上已经就绪的 AI 数量和名称，如果 readyHarnesses 非空，绝不可说电脑上没有可用 AI。',
    '2. 先说清真实检测状态或为什么没检测到目标工具，再给出现在最省事的一步怎么处理。',
    '3. 绝对不要使用长短破折号，不要使用专业工程黑话，不要编造扫描结果里不存在的文件路径。',
    '4. 如果扫描结果里已经在非标准目录找到了程序路径，务必明确说出路径并提醒点一键绑定即可。',
  ];
  if (isFeishu) {
    lines.push(
      '5. 当前展示在飞书聊天卡片里，卡片上只有「启用 XXX」（仅当扫描结果里存在 found_in_unlisted_dir 时出现）、「换回答的 AI」和「重新检查」按钮。严禁提及「通过接口密钥添加」「用接口密钥」「手动指定路径」「填程序位置」「一键接入 Ollama」「回到页面点重新检测」等网页端按钮；需要填密钥或指定路径时，统一提示去电脑端助手管理页操作，配好后回飞书点下方「重新检查」。',
    );
  }
  lines.push('');
  if (userQuestion) lines.push(`用户提问：${userQuestion}`);
  if (targetQuery) lines.push(`用户想找的工具：${targetQuery}`);
  lines.push(`本机脱敏扫描摘要：${JSON.stringify(sanitizedSummary)}`);
  return lines.join('\n');
}

/**
 * 一键调用本机就绪 AI 做人话排障诊断；若当前 0 个就绪 AI 或调用失败，自动返回清晰可读的兜底排查单。
 * 调用前严格脱敏所有密钥与敏感环境变量，绝不把任何明文密钥发给外部或本地模型。
 */
export async function askReadyAiForDiagnosis({
  userQuestion = '',
  targetQuery = '',
  diagnosticSummary = {},
  channel = '',
  surface = '',
  invokeReadyAiFn = null,
  extraSecrets = [],
} = {}) {
  const resolvedChannel = normalizeDoctorChannel(
    channel || surface || diagnosticSummary?.channel || diagnosticSummary?.surface || 'web',
  );
  const safeQuestion = sanitizeDiagnosticPayload(String(userQuestion || '').trim(), extraSecrets);
  const safeTarget = sanitizeDiagnosticPayload(String(targetQuery || '').trim(), extraSecrets);
  const sanitizedSummary = sanitizeDiagnosticPayload(diagnosticSummary || {}, extraSecrets);
  const quickActions = Array.isArray(sanitizedSummary?.quickActions) ? sanitizedSummary.quickActions : [];

  if (typeof invokeReadyAiFn === 'function') {
    const prompt = buildAdvisorPrompt({
      userQuestion: safeQuestion,
      targetQuery: safeTarget,
      sanitizedSummary,
      channel: resolvedChannel,
      surface: resolvedChannel,
    });
    try {
      const rawReply = await invokeReadyAiFn({
        prompt,
        userQuestion: safeQuestion,
        targetQuery: safeTarget,
        diagnosticSummary: sanitizedSummary,
        channel: resolvedChannel,
        surface: resolvedChannel,
      });

      const isObj = rawReply && typeof rawReply === 'object';
      const ok = isObj ? rawReply.ok !== false : true;
      const rawText = isObj ? String(rawReply.text || '') : String(rawReply || '');
      const cleaned = cleanDoctorReplyText(sanitizeDiagnosticPayload(rawText, extraSecrets), {
        channel: resolvedChannel,
      });

      if (ok && cleaned) {
        return {
          ok: true,
          usedAi: true,
          fallbackUsed: false,
          advisorId: isObj ? String(rawReply.harnessId || rawReply.advisorId || '') : '',
          advisorLabel: isObj ? String(rawReply.label || rawReply.advisorLabel || '') : '',
          advice: cleaned,
          quickActions,
          sanitizedSummary,
        };
      }
    } catch {
      // Fall back cleanly to deterministic guide below.
    }
  }

  return {
    ok: true,
    usedAi: false,
    fallbackUsed: true,
    advisorId: '',
    advisorLabel: '',
    advice: buildFallbackDiagnosisAdvice({
      userQuestion: safeQuestion,
      targetQuery: safeTarget,
      sanitizedSummary,
      channel: resolvedChannel,
      surface: resolvedChannel,
    }),
    quickActions,
    sanitizedSummary,
  };
}
