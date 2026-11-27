import { execFileSync } from 'node:child_process';

/**
 * 飞书接口、本地回环及国内常用服务直连白名单。
 * 目的：用户电脑开启全局科学代理时，强制让飞书长连接、飞书 OpenAPI、
 * 豆包国内接口与国内 npm 镜像直连，避免代理节点拒绝或中断长连接。
 */
export const DIRECT_NO_PROXY_ENTRIES = Object.freeze([
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
  '*.local',
  'open.feishu.cn',
  '.feishu.cn',
  'feishu.cn',
  'open.larksuite.com',
  '.larksuite.com',
  'larksuite.com',
  'open.larkoffice.com',
  '.larkoffice.com',
  '.volces.com',
  '.volcengine.com',
  '.bytedance.com',
  '.doubao.com',
  'registry.npmmirror.com',
  '.npmmirror.com',
  'dashscope.aliyuncs.com',
  '.aliyuncs.com',
  'api.moonshot.cn',
  'api.deepseek.com',
  'open.bigmodel.cn',
  'api.minimaxi.com',
]);

const PROXY_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
]);

const UNSAFE_ENV_CHARS_RE = /[\0\r\n]/;

function sanitizeSingleLine(value) {
  const text = String(value ?? '').trim();
  if (!text || UNSAFE_ENV_CHARS_RE.test(text)) {
    return '';
  }
  return text;
}

/**
 * 规范化代理地址，自动补齐协议头并拦截非法控制字符。
 */
export function normalizeProxyUrl(rawProxy, defaultScheme = 'http') {
  const clean = sanitizeSingleLine(rawProxy);
  if (!clean) return '';

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(clean)
    ? clean
    : `${defaultScheme}://${clean}`;

  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname) return '';
    const allowedSchemes = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);
    if (!allowedSchemes.has(parsed.protocol.toLowerCase())) {
      return '';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

/**
 * 将现有 NO_PROXY 与需要强制直连的域名列表合并去重。
 */
export function mergeNoProxyList(existingValue = '', extraEntries = DIRECT_NO_PROXY_ENTRIES) {
  const rawParts = [];
  if (Array.isArray(existingValue)) {
    rawParts.push(...existingValue);
  } else if (typeof existingValue === 'string' && existingValue.trim()) {
    rawParts.push(...existingValue.split(/[,;\s]+/));
  }
  if (Array.isArray(extraEntries)) {
    rawParts.push(...extraEntries);
  }

  const seen = new Set();
  const merged = [];
  for (const rawItem of rawParts) {
    const item = sanitizeSingleLine(rawItem);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged.join(',');
}

/**
 * 判断指定域名或 URL 是否应命中 NO_PROXY 直连规则。
 */
export function shouldBypassProxyForHost(hostOrUrl, noProxyValue = DIRECT_NO_PROXY_ENTRIES.join(',')) {
  const input = sanitizeSingleLine(hostOrUrl);
  if (!input) return false;

  let hostname = input;
  if (input.includes('://')) {
    try {
      hostname = new URL(input).hostname;
    } catch {
      hostname = input;
    }
  } else {
    hostname = input.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1').replace(/:\d+$/, '');
  }
  const normalizedHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalizedHost) return false;

  const rules = Array.isArray(noProxyValue)
    ? noProxyValue
    : String(noProxyValue || '')
        .split(/[,;\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);

  for (const rawRule of rules) {
    const rule = rawRule.toLowerCase().replace(/:\d+$/, '');
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule === normalizedHost) return true;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1);
      const bare = rule.slice(2);
      if (normalizedHost === bare || normalizedHost.endsWith(suffix)) return true;
    } else if (rule.startsWith('.')) {
      const bare = rule.slice(1);
      if (normalizedHost === bare || normalizedHost.endsWith(rule)) return true;
    }
  }
  return false;
}

/**
 * 为飞书连接与国内请求构造带强制 NO_PROXY 的环境变量副本。
 * 默认保留已有代理变量不破坏海外访问，仅确保飞书及国内域名走直连；
 * 当 stripProxyForFeishu 为 true 时，额外剥离所有代理变量供隔离连接使用。
 */
export function buildFeishuDirectEnv(baseEnv = process.env, options = {}) {
  const nextEnv = { ...(baseEnv || {}) };
  const extraNoProxy = Array.isArray(options.extraNoProxy) ? options.extraNoProxy : [];
  const currentNoProxy = [nextEnv.NO_PROXY || '', nextEnv.no_proxy || ''].filter(Boolean).join(',');
  const mergedNoProxy = mergeNoProxyList(currentNoProxy, [...DIRECT_NO_PROXY_ENTRIES, ...extraNoProxy]);

  nextEnv.NO_PROXY = mergedNoProxy;
  nextEnv.no_proxy = mergedNoProxy;

  if (options.stripProxyForFeishu === true) {
    for (const key of PROXY_ENV_KEYS) {
      delete nextEnv[key];
    }
  }

  return nextEnv;
}

/**
 * 原地向目标环境对象（默认当前进程 process.env）注入飞书和国内接口 NO_PROXY 直连规则。
 */
export function applyFeishuNoProxyEnv(targetEnv = process.env, options = {}) {
  if (!targetEnv || typeof targetEnv !== 'object') {
    return { applied: false, noProxy: '' };
  }
  const extraNoProxy = Array.isArray(options.extraNoProxy) ? options.extraNoProxy : [];
  const currentNoProxy = [targetEnv.NO_PROXY || '', targetEnv.no_proxy || ''].filter(Boolean).join(',');
  const mergedNoProxy = mergeNoProxyList(currentNoProxy, [...DIRECT_NO_PROXY_ENTRIES, ...extraNoProxy]);
  targetEnv.NO_PROXY = mergedNoProxy;
  targetEnv.no_proxy = mergedNoProxy;
  return {
    applied: true,
    noProxy: mergedNoProxy,
  };
}

/**
 * 解析 Windows 注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 查询结果。
 */
export function parseWindowsInternetSettingsOutput(regOutput = '') {
  const text = String(regOutput || '');
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/m.exec(text);
  const enableVal = enableMatch ? Number.parseInt(enableMatch[1], enableMatch[1].startsWith('0x') ? 16 : 10) : 0;

  if (enableVal !== 1) {
    return {
      enabled: false,
      source: 'windows-registry',
      httpProxy: '',
      httpsProxy: '',
      allProxy: '',
      bypassList: [],
    };
  }

  const serverMatch = /^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/m.exec(text);
  const rawServer = serverMatch ? serverMatch[1].trim() : '';
  const overrideMatch = /^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/m.exec(text);
  const rawOverride = overrideMatch ? overrideMatch[1].trim() : '';

  let httpProxy = '';
  let httpsProxy = '';
  let allProxy = '';

  if (rawServer.includes('=')) {
    const entries = rawServer.split(';').map((part) => part.trim()).filter(Boolean);
    for (const entry of entries) {
      const idx = entry.indexOf('=');
      if (idx <= 0) continue;
      const proto = entry.slice(0, idx).trim().toLowerCase();
      const addr = entry.slice(idx + 1).trim();
      if (proto === 'http') {
        httpProxy = normalizeProxyUrl(addr, 'http');
      } else if (proto === 'https') {
        httpsProxy = normalizeProxyUrl(addr, 'http');
      } else if (proto === 'socks' || proto === 'socks5') {
        allProxy = normalizeProxyUrl(addr, 'socks5');
      }
    }
    if (!httpsProxy && httpProxy) {
      httpsProxy = httpProxy;
    }
  } else if (rawServer) {
    const normalized = normalizeProxyUrl(rawServer, 'http');
    httpProxy = normalized;
    httpsProxy = normalized;
  }

  const bypassList = [];
  if (rawOverride) {
    for (const part of rawOverride.split(/[;,]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.toLowerCase() === '<local>') {
        bypassList.push('localhost', '127.0.0.1', '::1');
      } else {
        bypassList.push(trimmed);
      }
    }
  }

  const hasAnyProxy = Boolean(httpProxy || httpsProxy || allProxy);
  return {
    enabled: hasAnyProxy,
    source: 'windows-registry',
    httpProxy,
    httpsProxy,
    allProxy,
    bypassList,
  };
}

/**
 * 解析 macOS `scutil --proxy` 输出。
 */
export function parseMacOsScutilProxyOutput(scutilOutput = '') {
  const text = String(scutilOutput || '');
  const getKey = (key) => {
    const match = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(text);
    return match ? match[1].trim() : '';
  };

  const httpEnabled = getKey('HTTPEnable') === '1';
  const httpHost = getKey('HTTPProxy');
  const httpPort = getKey('HTTPPort');

  const httpsEnabled = getKey('HTTPSEnable') === '1';
  const httpsHost = getKey('HTTPSProxy');
  const httpsPort = getKey('HTTPSPort');

  const socksEnabled = getKey('SOCKSEnable') === '1';
  const socksHost = getKey('SOCKSProxy');
  const socksPort = getKey('SOCKSPort');

  const httpProxy =
    httpEnabled && httpHost && httpPort ? normalizeProxyUrl(`${httpHost}:${httpPort}`, 'http') : '';
  const httpsProxy =
    httpsEnabled && httpsHost && httpsPort
      ? normalizeProxyUrl(`${httpsHost}:${httpsPort}`, 'http')
      : httpProxy;
  const allProxy =
    socksEnabled && socksHost && socksPort ? normalizeProxyUrl(`${socksHost}:${socksPort}`, 'socks5') : '';

  const bypassList = [];
  const blockMatch = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(text);
  if (blockMatch) {
    const lines = blockMatch[1].split(/\r?\n/);
    for (const line of lines) {
      const itemMatch = /^\s*\d+\s*:\s*(.+)$/.exec(line);
      if (itemMatch && itemMatch[1].trim()) {
        bypassList.push(itemMatch[1].trim());
      }
    }
  }

  const hasAnyProxy = Boolean(httpProxy || httpsProxy || allProxy);
  return {
    enabled: hasAnyProxy,
    source: 'macos-scutil',
    httpProxy,
    httpsProxy,
    allProxy,
    bypassList,
  };
}

/**
 * 读取当前环境或操作系统代理设置（支持 Windows 注册表与 macOS scutil）。
 */
export function detectSystemProxy({
  platform = process.platform,
  env = process.env,
  execFileSyncImpl = execFileSync,
  timeoutMs = 2000,
} = {}) {
  const envHttp = normalizeProxyUrl(env?.HTTP_PROXY || env?.http_proxy || '', 'http');
  const envHttps = normalizeProxyUrl(env?.HTTPS_PROXY || env?.https_proxy || '', 'http');
  const envAll = normalizeProxyUrl(env?.ALL_PROXY || env?.all_proxy || '', 'socks5');

  if (envHttp || envHttps || envAll) {
    const bypassRaw = [env?.NO_PROXY || '', env?.no_proxy || ''].filter(Boolean).join(',');
    const bypassList = bypassRaw
      .split(/[,;\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    return {
      enabled: true,
      source: 'env',
      httpProxy: envHttp || envHttps,
      httpsProxy: envHttps || envHttp,
      allProxy: envAll,
      bypassList,
    };
  }

  if (platform === 'win32') {
    try {
      const regOutput = execFileSyncImpl(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: timeoutMs,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      return parseWindowsInternetSettingsOutput(regOutput);
    } catch {
      return {
        enabled: false,
        source: 'windows-registry',
        httpProxy: '',
        httpsProxy: '',
        allProxy: '',
        bypassList: [],
      };
    }
  }

  if (platform === 'darwin') {
    try {
      const scutilOutput = execFileSyncImpl('scutil', ['--proxy'], {
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return parseMacOsScutilProxyOutput(scutilOutput);
    } catch {
      return {
        enabled: false,
        source: 'macos-scutil',
        httpProxy: '',
        httpsProxy: '',
        allProxy: '',
        bypassList: [],
      };
    }
  }

  return {
    enabled: false,
    source: 'none',
    httpProxy: '',
    httpsProxy: '',
    allProxy: '',
    bypassList: [],
  };
}

/**
 * 为海外 CLI 子进程（如 Claude Code、Codex、Gemini 等）构造智能分流环境变量。
 * 开启 useSystemProxy 时，若当前环境未显式配置代理，则自动读取 Windows/macOS 系统代理；
 * 无论是否注入代理，均强制保留飞书和国内接口的 NO_PROXY 直连规则。
 */
export function buildOverseasCliProxyEnv({
  baseEnv = process.env,
  useSystemProxy = true,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  extraNoProxy = [],
} = {}) {
  const nextEnv = { ...(baseEnv || {}) };
  let detected = {
    enabled: false,
    source: 'disabled',
    httpProxy: '',
    httpsProxy: '',
    allProxy: '',
    bypassList: [],
  };

  if (useSystemProxy) {
    detected = detectSystemProxy({ platform, env: nextEnv, execFileSyncImpl });
    if (detected.enabled) {
      if (detected.httpProxy) {
        nextEnv.HTTP_PROXY = detected.httpProxy;
        nextEnv.http_proxy = detected.httpProxy;
      }
      if (detected.httpsProxy) {
        nextEnv.HTTPS_PROXY = detected.httpsProxy;
        nextEnv.https_proxy = detected.httpsProxy;
      }
      if (detected.allProxy) {
        nextEnv.ALL_PROXY = detected.allProxy;
        nextEnv.all_proxy = detected.allProxy;
      }
    }
  }

  const currentNoProxy = [nextEnv.NO_PROXY || '', nextEnv.no_proxy || ''].filter(Boolean).join(',');
  const mergedNoProxy = mergeNoProxyList(currentNoProxy, [
    ...DIRECT_NO_PROXY_ENTRIES,
    ...(detected.bypassList || []),
    ...(Array.isArray(extraNoProxy) ? extraNoProxy : []),
  ]);
  nextEnv.NO_PROXY = mergedNoProxy;
  nextEnv.no_proxy = mergedNoProxy;

  return {
    env: nextEnv,
    proxy: detected,
    noProxy: mergedNoProxy,
  };
}
