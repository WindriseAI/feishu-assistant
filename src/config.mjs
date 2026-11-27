import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAccessMode } from './auth/owner-access.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const DOUBLE_QUOTE_UNESCAPE_MAP = Object.freeze({
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  '\\': '\\',
});

export function parseEnvContent(content) {
  const result = {};
  const lines = String(content || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = cleaned.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = cleaned.slice(0, eqIndex).trim();
    let value = cleaned.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\([nrt"\\])/g, (_, ch) => DOUBLE_QUOTE_UNESCAPE_MAP[ch]);
      }
    } else {
      const hashIdx = value.indexOf(' #');
      if (hashIdx >= 0) {
        value = value.slice(0, hashIdx).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

export function loadEnvFile(envPath = path.join(PROJECT_ROOT, '.env')) {
  if (!fs.existsSync(envPath)) return {};
  const content = fs.readFileSync(envPath, 'utf8');
  const parsed = parseEnvContent(content);
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
  return parsed;
}

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseList(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parsePositiveNumber(value, defaultValue) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : defaultValue;
}

function parseNonNegativeInt(value, defaultValue) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : defaultValue;
}

function parsePort(value, defaultPort) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return defaultPort;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 && num <= 65535 ? num : defaultPort;
}

function normalizePositiveTimeout(raw, fallback) {
  const cleaned = String(raw || '').trim().toLowerCase();
  const match = /^(\d+)(ms|s|m|h)?$/.exec(cleaned);
  if (!match) return fallback;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return fallback;
  return `${val}${match[2] || 's'}`;
}

function resolveMaybeRelative(baseDir, inputPath, fallbackPath) {
  const chosen = inputPath && String(inputPath).trim() ? String(inputPath).trim() : fallbackPath;
  if (!chosen) return '';
  return path.isAbsolute(chosen) ? chosen : path.resolve(baseDir, chosen);
}

export function resolveDefaultWorkDir(env = process.env, explicitDataDir = '') {
  const explicit = env?.DEFAULT_WORK_DIR
    ? resolveMaybeRelative(PROJECT_ROOT, env.DEFAULT_WORK_DIR, '')
    : '';
  if (explicit && fs.existsSync(explicit) && fs.statSync(explicit).isDirectory()) {
    return explicit;
  }
  const dataDir = explicitDataDir
    ? resolveMaybeRelative(PROJECT_ROOT, explicitDataDir, path.join(PROJECT_ROOT, 'data'))
    : resolveMaybeRelative(PROJECT_ROOT, env?.DATA_DIR, path.join(PROJECT_ROOT, 'data'));
  const isolatedDir = path.join(dataDir, 'chat-workspace');
  try {
    fs.mkdirSync(isolatedDir, { recursive: true });
    if (fs.existsSync(isolatedDir) && fs.statSync(isolatedDir).isDirectory()) {
      return isolatedDir;
    }
  } catch {
    // fallback below only when dataDir is read-only
  }
  return os.tmpdir() || process.cwd();
}

export function loadConfig(options = {}) {
  const envPath = options.envPath || path.join(PROJECT_ROOT, '.env');
  if (!options.skipEnvFile) {
    loadEnvFile(envPath);
  }
  const env = options.env || process.env;

  const defaultDmModeRaw = String(env.DEFAULT_DM_MODE || 'chat').trim().toLowerCase();
  const defaultDmMode = defaultDmModeRaw === 'bug' ? 'bug' : 'chat';

  const feishuDomainRaw = String(env.FEISHU_DOMAIN || 'feishu').trim().toLowerCase();
  const feishuDomain = feishuDomainRaw === 'lark' ? 'lark' : 'feishu';

  const dataDir = resolveMaybeRelative(PROJECT_ROOT, env.DATA_DIR, path.join(PROJECT_ROOT, 'data'));
  const logDir = resolveMaybeRelative(PROJECT_ROOT, env.LOG_DIR, path.join(PROJECT_ROOT, 'logs'));
  const targetRepo = resolveMaybeRelative(PROJECT_ROOT, env.TARGET_REPO, '');
  const similarityRaw = Number(env.SIMILARITY_THRESHOLD);
  const similarityThreshold =
    Number.isFinite(similarityRaw) && similarityRaw > 0 && similarityRaw <= 1 ? similarityRaw : 0.82;

  return {
    projectRoot: PROJECT_ROOT,
    feishuAppId: String(env.FEISHU_APP_ID || '').trim(),
    feishuAppSecret: String(env.FEISHU_APP_SECRET || '').trim(),
    feishuDomain,
    feishuWsEnabled: parseBool(env.FEISHU_WS_ENABLED, true),
    defaultHarness: String(env.DEFAULT_HARNESS || '').trim().toLowerCase(),
    doubaoMcpEnabled: parseBool(env.DOUBAO_MCP_ENABLED, true),
    doubaoMcpHost: String(env.DOUBAO_MCP_HOST || '127.0.0.1').trim() || '127.0.0.1',
    doubaoMcpPort: parsePort(env.DOUBAO_MCP_PORT, 18920),
    doubaoMcpToken: String(env.DOUBAO_MCP_TOKEN || '').trim(),
    doubaoAilyJwtSecret: String(env.DOUBAO_AILY_JWT_SECRET || '').trim(),
    doubaoRequireAilyJwt: parseBool(env.DOUBAO_REQUIRE_AILY_JWT, false),
    targetRepo,
    defaultWorkDir: resolveDefaultWorkDir(env, dataDir),
    reportChatId: String(env.REPORT_CHAT_ID || '').trim(),
    reportTimes: String(env.REPORT_TIMES || '10:00,18:00').trim(),
    reportWeekdays: String(env.REPORT_WEEKDAYS || '1,2,3,4,5').trim(),
    defaultDmMode,
    chatAllowEdits: parseBool(env.CHAT_ALLOW_EDITS, false),
    agyBin: String(env.AGY_BIN || 'agy').trim(),
    agyModel: String(env.AGY_MODEL || '').trim(),
    agyEffort: String(env.AGY_EFFORT || '').trim(),
    agyPlanTimeout: normalizePositiveTimeout(env.AGY_PLAN_TIMEOUT, '180s'),
    agyFixTimeout: normalizePositiveTimeout(env.AGY_FIX_TIMEOUT, '600s'),
    agyChatTimeout: normalizePositiveTimeout(env.AGY_CHAT_TIMEOUT, '180s'),
    // Empirically verified on local agy CLI: combining --mode plan with --disable-slash-commands
    // emits "warning: --mode plan has no effect while slash command expansion is disabled."
    // Default false so --mode plan stays effective; set true only if you explicitly want slash commands disabled.
    agyDisableSlashCommands: parseBool(env.AGY_DISABLE_SLASH_COMMANDS, false),
    allowNonGitFix: parseBool(env.ALLOW_NON_GIT_FIX, false),
    allowUnmentionedGroupSlash: parseBool(env.ALLOW_UNMENTIONED_GROUP_SLASH, false),
    restrictGroupUsers: parseBool(env.RESTRICT_GROUP_USERS, false),
    dataDir,
    logDir,
    logLevel: String(env.LOG_LEVEL || 'info').trim().toLowerCase(),
    logToConsole: parseBool(env.LOG_TO_CONSOLE, true),
    allowedChatIds: parseList(env.ALLOWED_CHAT_IDS),
    allowedUserIds: parseList(env.ALLOWED_USER_IDS),
    ownerOpenId: String(env.OWNER_OPEN_ID || '').trim(),
    codeApproverUserIds: parseList(
      env.CODE_APPROVER_USER_IDS || env.ADMIN_OPEN_IDS || env.BUG_APPROVER_USER_IDS || env.APPROVER_USER_IDS,
    ),
    feishuAccessMode: normalizeAccessMode(env.FEISHU_ACCESS_MODE, 'group_collab'),
    similarityThreshold,
    maxQueueLength: Math.max(1, Math.floor(parsePositiveNumber(env.MAX_QUEUE_LENGTH, 20))),
    maxDailyRuns: parseNonNegativeInt(env.MAX_DAILY_RUNS, 0),
    feishuBitableAppToken: String(env.FEISHU_BITABLE_APP_TOKEN || '').trim(),
    feishuBitableTableId: String(env.FEISHU_BITABLE_TABLE_ID || '').trim(),
    feishuBitablePollMinutes: parsePositiveNumber(env.FEISHU_BITABLE_POLL_MINUTES, 5),
    planSchemaPath: path.join(PROJECT_ROOT, 'schemas', 'bug-plan.schema.json'),
  };
}

export function validateRuntimeConfig(config, options = {}) {
  const errors = [];
  const mcpOnly = Boolean(options.mcpOnly) || config.feishuWsEnabled === false;

  if (!mcpOnly) {
    if (!config.feishuAppId) {
      errors.push('缺少 FEISHU_APP_ID（飞书开放平台应用编号 App ID；若仅使用豆包工作 MCP，可用 npm run start:mcp 或设 FEISHU_WS_ENABLED=false）');
    }
    if (!config.feishuAppSecret) {
      errors.push('缺少 FEISHU_APP_SECRET（飞书开放平台应用密钥 App Secret；若仅使用豆包工作 MCP，可用 npm run start:mcp 或设 FEISHU_WS_ENABLED=false）');
    }
  } else if (!config.doubaoMcpEnabled && !options.mcpOnly) {
    errors.push('FEISHU_WS_ENABLED=false 且 DOUBAO_MCP_ENABLED=false，未启用任何入口服务');
  }
  return errors;
}
