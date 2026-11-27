import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, parseEnvContent } from '../config.mjs';
import { ACCESS_MODES, normalizeAccessMode } from '../auth/owner-access.mjs';
import { registerSensitiveSecrets } from '../logger.mjs';

const DEFAULT_CONFIG_FILENAME = ['.', 'e', 'n', 'v'].join('');
const VALID_ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const VALID_HARNESS_RE = /^[a-z0-9_-]{0,64}$/i;
const FORBIDDEN_VALUE_CHARS_RE = /[\0\r\n]/;

const FIELD_TO_ENV_KEY = Object.freeze({
  appId: 'FEISHU_APP_ID',
  FEISHU_APP_ID: 'FEISHU_APP_ID',
  appSecret: 'FEISHU_APP_SECRET',
  FEISHU_APP_SECRET: 'FEISHU_APP_SECRET',
  domain: 'FEISHU_DOMAIN',
  FEISHU_DOMAIN: 'FEISHU_DOMAIN',
  defaultHarness: 'DEFAULT_HARNESS',
  DEFAULT_HARNESS: 'DEFAULT_HARNESS',
  defaultDmMode: 'DEFAULT_DM_MODE',
  DEFAULT_DM_MODE: 'DEFAULT_DM_MODE',
  targetRepo: 'TARGET_REPO',
  TARGET_REPO: 'TARGET_REPO',
  mcpPort: 'DOUBAO_MCP_PORT',
  DOUBAO_MCP_PORT: 'DOUBAO_MCP_PORT',
  mcpToken: 'DOUBAO_MCP_TOKEN',
  DOUBAO_MCP_TOKEN: 'DOUBAO_MCP_TOKEN',
  feishuWsEnabled: 'FEISHU_WS_ENABLED',
  FEISHU_WS_ENABLED: 'FEISHU_WS_ENABLED',
  doubaoMcpEnabled: 'DOUBAO_MCP_ENABLED',
  DOUBAO_MCP_ENABLED: 'DOUBAO_MCP_ENABLED',
  doubaoMcpHost: 'DOUBAO_MCP_HOST',
  DOUBAO_MCP_HOST: 'DOUBAO_MCP_HOST',
  ownerOpenId: 'OWNER_OPEN_ID',
  OWNER_OPEN_ID: 'OWNER_OPEN_ID',
  feishuAccessMode: 'FEISHU_ACCESS_MODE',
  accessMode: 'FEISHU_ACCESS_MODE',
  FEISHU_ACCESS_MODE: 'FEISHU_ACCESS_MODE',
});

export function resolveConfigFilePath({ projectRoot, configFilePath } = {}) {
  if (configFilePath && String(configFilePath).trim()) {
    return path.resolve(String(configFilePath).trim());
  }
  const baseDir = projectRoot ? path.resolve(String(projectRoot)) : PROJECT_ROOT;
  return path.join(baseDir, DEFAULT_CONFIG_FILENAME);
}

function assertSafeKey(key) {
  if (!VALID_ENV_KEY_RE.test(key)) {
    throw new Error(`非法配置键名：${String(key)}`);
  }
}

function assertSafeValue(key, rawValue) {
  const str = String(rawValue ?? '');
  if (FORBIDDEN_VALUE_CHARS_RE.test(str)) {
    throw new Error(`安全拦截：配置项 ${key} 不能包含换行符或控制字符`);
  }
  return str;
}

export function formatEnvValue(value, key = 'VALUE') {
  const str = assertSafeValue(key, value);
  if (str === '') return '';
  if (/[\s#"'`$\\]/.test(str)) {
    // 优先使用单引号字面量，避免 config.mjs 解析双引号时把 Windows 路径中的 \r/\n/\t 误当转义符
    if (!str.includes("'")) {
      return `'${str}'`;
    }
    const escaped = str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return str;
}

function parsePort(value, fallback = 18920) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const num = Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) {
    return num;
  }
  return fallback;
}

function readRawConfigFile(targetPath) {
  if (!fs.existsSync(targetPath)) {
    return { exists: false, rawText: '', parsed: {} };
  }
  const rawText = fs.readFileSync(targetPath, 'utf8');
  return {
    exists: true,
    rawText,
    parsed: parseEnvContent(rawText),
  };
}

function buildRedactedView(parsed = {}) {
  const appId = String(parsed.FEISHU_APP_ID || '').trim();
  const appSecret = String(parsed.FEISHU_APP_SECRET || '').trim();
  const domainRaw = String(parsed.FEISHU_DOMAIN || 'feishu').trim().toLowerCase();
  const domain = domainRaw === 'lark' ? 'lark' : 'feishu';
  const defaultHarness = String(parsed.DEFAULT_HARNESS || '').trim().toLowerCase();
  const dmRaw = String(parsed.DEFAULT_DM_MODE || 'chat').trim().toLowerCase();
  const defaultDmMode = dmRaw === 'bug' ? 'bug' : 'chat';
  const targetRepo = String(parsed.TARGET_REPO || '').trim();
  const mcpPort = parsePort(parsed.DOUBAO_MCP_PORT, 18920);
  const mcpToken = String(parsed.DOUBAO_MCP_TOKEN || '').trim();
  const ownerOpenId = String(parsed.OWNER_OPEN_ID || '').trim();
  const feishuAccessMode = normalizeAccessMode(parsed.FEISHU_ACCESS_MODE, 'group_collab');

  return {
    configured: Boolean(appId && appSecret),
    appId,
    hasAppSecret: Boolean(appSecret),
    domain,
    defaultHarness,
    defaultDmMode,
    targetRepo,
    mcpPort,
    hasMcpToken: Boolean(mcpToken),
    ownerOpenId,
    feishuAccessMode,
  };
}

export function readRedactedSettings({ projectRoot, configFilePath } = {}) {
  const targetPath = resolveConfigFilePath({ projectRoot, configFilePath });
  const { parsed } = readRawConfigFile(targetPath);
  return buildRedactedView(parsed);
}

/**
 * 内部受控读取已保存的 App Secret，仅用于服务侧在线校验已保存凭证。
 * 调用方必须将返回值注册进敏感词脱敏表，绝不可输出到日志或 HTTP 响应。
 */
export function readStoredAppSecret({ projectRoot, configFilePath } = {}) {
  const targetPath = resolveConfigFilePath({ projectRoot, configFilePath });
  const { parsed } = readRawConfigFile(targetPath);
  return String(parsed.FEISHU_APP_SECRET || '').trim();
}

function normalizeUpdates(rawUpdates, existingParsed) {
  if (!rawUpdates || typeof rawUpdates !== 'object' || Array.isArray(rawUpdates)) {
    throw new Error('配置更新参数必须为对象');
  }

  const normalized = new Map();

  for (const [rawKey, rawVal] of Object.entries(rawUpdates)) {
    if (rawVal === undefined) continue;
    const envKey = FIELD_TO_ENV_KEY[rawKey];
    if (!envKey) {
      throw new Error(`不支持修改的配置项：${rawKey}`);
    }
    assertSafeKey(envKey);

    if (envKey === 'FEISHU_APP_SECRET') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      if (!checked) {
        // 留空且已有旧值时保留旧值
        const existingSecret = String(existingParsed.FEISHU_APP_SECRET || '').trim();
        if (existingSecret) {
          continue;
        }
      }
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'FEISHU_APP_ID') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'FEISHU_DOMAIN') {
      const checked = assertSafeValue(envKey, rawVal).trim().toLowerCase();
      if (checked !== 'feishu' && checked !== 'lark') {
        throw new Error('飞书版本仅支持 feishu 或 lark');
      }
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'DEFAULT_HARNESS') {
      const checked = assertSafeValue(envKey, rawVal).trim().toLowerCase();
      if (!VALID_HARNESS_RE.test(checked)) {
        throw new Error('默认 AI 助手标识格式无效');
      }
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'DEFAULT_DM_MODE') {
      const checked = assertSafeValue(envKey, rawVal).trim().toLowerCase();
      if (checked !== 'chat' && checked !== 'bug') {
        throw new Error('默认对话模式仅支持 chat 或 bug');
      }
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'TARGET_REPO') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'DOUBAO_MCP_PORT') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      const num = Number(checked);
      if (!Number.isInteger(num) || num < 1 || num > 65535) {
        throw new Error('豆包连接端口必须为 1 到 65535 之间的整数');
      }
      normalized.set(envKey, String(num));
      continue;
    }

    if (envKey === 'DOUBAO_MCP_TOKEN') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      if (checked) {
        normalized.set(envKey, checked);
      }
      continue;
    }

    if (envKey === 'FEISHU_WS_ENABLED' || envKey === 'DOUBAO_MCP_ENABLED') {
      const val = typeof rawVal === 'boolean' ? (rawVal ? 'true' : 'false') : assertSafeValue(envKey, rawVal).trim().toLowerCase();
      if (val !== 'true' && val !== 'false') {
        throw new Error(`配置项 ${envKey} 必须为 true 或 false`);
      }
      normalized.set(envKey, val);
      continue;
    }

    if (envKey === 'DOUBAO_MCP_HOST') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      if (checked !== '127.0.0.1') {
        throw new Error('安全拦截：本机服务地址仅允许 127.0.0.1');
      }
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'OWNER_OPEN_ID') {
      const checked = assertSafeValue(envKey, rawVal).trim();
      normalized.set(envKey, checked);
      continue;
    }

    if (envKey === 'FEISHU_ACCESS_MODE') {
      const checked = assertSafeValue(envKey, rawVal).trim().toLowerCase();
      if (!ACCESS_MODES.includes(checked)) {
        throw new Error(`使用权限模式仅支持 ${ACCESS_MODES.join(' / ')}`);
      }
      normalized.set(envKey, checked);
      continue;
    }
  }

  return normalized;
}

export function buildOnboardingEnvPatch(updates = {}, existingParsed = {}) {
  const normalized = normalizeUpdates(updates, existingParsed);
  return Object.fromEntries(normalized.entries());
}

function buildUpdatedContent(rawText, updatesMap) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const existingLines = rawText ? rawText.split(/\r?\n/) : [];
  const remaining = new Map(updatesMap);
  const writtenKeys = new Set();
  const resultLines = [];

  for (const line of existingLines) {
    const match = line.match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=.*$/);
    if (match) {
      const prefix = match[1] || '';
      const key = match[2];
      if (remaining.has(key)) {
        const formatted = formatEnvValue(remaining.get(key), key);
        resultLines.push(`${prefix}${key}=${formatted}`);
        remaining.delete(key);
        writtenKeys.add(key);
        continue;
      }
      if (writtenKeys.has(key)) {
        // 移除同键的后续重复定义，确保新写入值生效
        continue;
      }
    }
    resultLines.push(line);
  }

  while (resultLines.length > 0 && resultLines[resultLines.length - 1].trim() === '') {
    resultLines.pop();
  }

  if (remaining.size > 0) {
    if (resultLines.length > 0) {
      resultLines.push('');
    }
    for (const [key, value] of remaining.entries()) {
      resultLines.push(`${key}=${formatEnvValue(value, key)}`);
    }
  }

  return `${resultLines.join(eol)}${eol}`;
}

export function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.onboarding-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 3) {
          // Windows 杀软或句柄短暂占用时轻量退避重试
          const waitUntil = Date.now() + 25 * (attempt + 1);
          while (Date.now() < waitUntil) {
            // brief spin wait
          }
          continue;
        }
        throw err;
      }
    }
    if (lastErr) {
      throw lastErr;
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function saveOnboardingSettings({ projectRoot, configFilePath, updates = {} } = {}) {
  const targetPath = resolveConfigFilePath({ projectRoot, configFilePath });
  const { rawText, parsed: existingParsed } = readRawConfigFile(targetPath);
  const updatesMap = normalizeUpdates(updates, existingParsed);

  const existingToken = String(existingParsed.DOUBAO_MCP_TOKEN || '').trim();
  const nextToken = updatesMap.get('DOUBAO_MCP_TOKEN');
  if (!existingToken && !nextToken) {
    updatesMap.set('DOUBAO_MCP_TOKEN', crypto.randomBytes(24).toString('hex'));
  }

  const secretToMask = updatesMap.get('FEISHU_APP_SECRET') || existingParsed.FEISHU_APP_SECRET;
  const tokenToMask = updatesMap.get('DOUBAO_MCP_TOKEN') || existingToken;
  registerSensitiveSecrets([secretToMask, tokenToMask].filter(Boolean));

  if (!existingParsed.DOUBAO_MCP_ENABLED && !updatesMap.has('DOUBAO_MCP_ENABLED')) {
    updatesMap.set('DOUBAO_MCP_ENABLED', 'true');
  }
  if (!existingParsed.DOUBAO_MCP_HOST && !updatesMap.has('DOUBAO_MCP_HOST')) {
    updatesMap.set('DOUBAO_MCP_HOST', '127.0.0.1');
  }
  if (!existingParsed.DOUBAO_MCP_PORT && !updatesMap.has('DOUBAO_MCP_PORT')) {
    updatesMap.set('DOUBAO_MCP_PORT', '18920');
  }

  const nextContent = buildUpdatedContent(rawText, updatesMap);
  atomicWriteFile(targetPath, nextContent);

  return readRedactedSettings({ configFilePath: targetPath });
}

export function readMcpToken({ projectRoot, configFilePath, ensureGenerated = true } = {}) {
  const targetPath = resolveConfigFilePath({ projectRoot, configFilePath });
  const { rawText, parsed } = readRawConfigFile(targetPath);
  const existingToken = String(parsed.DOUBAO_MCP_TOKEN || '').trim();
  const mcpPort = parsePort(parsed.DOUBAO_MCP_PORT, 18920);

  if (existingToken) {
    registerSensitiveSecrets([existingToken]);
    return {
      token: existingToken,
      generated: false,
      mcpPort,
    };
  }

  if (!ensureGenerated) {
    return {
      token: '',
      generated: false,
      mcpPort,
    };
  }

  const freshToken = crypto.randomBytes(24).toString('hex');
  registerSensitiveSecrets([freshToken]);
  const updatesMap = new Map([['DOUBAO_MCP_TOKEN', freshToken]]);
  if (!parsed.DOUBAO_MCP_ENABLED) updatesMap.set('DOUBAO_MCP_ENABLED', 'true');
  if (!parsed.DOUBAO_MCP_HOST) updatesMap.set('DOUBAO_MCP_HOST', '127.0.0.1');
  if (!parsed.DOUBAO_MCP_PORT) updatesMap.set('DOUBAO_MCP_PORT', String(mcpPort));

  const nextContent = buildUpdatedContent(rawText, updatesMap);
  atomicWriteFile(targetPath, nextContent);

  return {
    token: freshToken,
    generated: true,
    mcpPort,
  };
}
