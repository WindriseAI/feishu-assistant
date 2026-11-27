import fs from 'node:fs';
import path from 'node:path';

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_KEY_RE = /(secret|token|password|apikey|api_key|authorization|encrypt_key)/i;
const registeredSecrets = new Set();

export function registerSensitiveSecrets(secrets = []) {
  for (const raw of secrets || []) {
    if (typeof raw === 'string' && raw.trim().length >= 4) {
      registeredSecrets.add(raw.trim());
    }
  }
}

export function clearSensitiveSecrets() {
  registeredSecrets.clear();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatTimestamp(date = new Date()) {
  return `${formatDateKey(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function redactString(input, extraSecrets = []) {
  let out = String(input);
  for (const secret of registeredSecrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  for (const secret of extraSecrets || []) {
    if (typeof secret === 'string' && secret.trim().length >= 4 && out.includes(secret.trim())) {
      out = out.split(secret.trim()).join('[REDACTED]');
    }
  }
  return out
    .replace(/\bcli_[a-zA-Z0-9]{8,}\b/g, '[REDACTED]')
    .replace(/\bt-[a-zA-Z0-9._-]{12,}\b/g, '[REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\/mcp\/[^/?#\s"']+/gi, '/mcp/[REDACTED]')
    .replace(/([?&]token=)[^&#\s"',}]+/gi, '$1[REDACTED]')
    .replace(
      /((?:feishu_app_secret|app_secret|tenant_access_token|access_token|encrypt_key|verification_token)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      '$1[REDACTED]',
    );
}

export function redactSensitive(value, extraSecrets = []) {
  if (value == null) return value;
  if (typeof value === 'string') {
    return redactString(value, extraSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, extraSecrets));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = redactSensitive(v, extraSecrets);
      }
    }
    return out;
  }
  return value;
}

export class Logger {
  constructor(options = {}) {
    this.logDir = options.logDir || path.resolve(process.cwd(), 'logs');
    this.level = LEVELS[String(options.level || 'info').toLowerCase()] ?? LEVELS.info;
    this.maxBytes = options.maxBytes || 5 * 1024 * 1024;
    this.retainDays = options.retainDays || 14;
    this.silentConsole =
      options.silentConsole !== undefined
        ? Boolean(options.silentConsole)
        : String(process.env.LOG_TO_CONSOLE || '').trim().toLowerCase() === 'false';
    this.logFile = path.join(this.logDir, 'bot.log');
    this.currentDateKey = formatDateKey();

    fs.mkdirSync(this.logDir, { recursive: true });
    this._rotateIfNeeded(new Date());
  }

  _rotateIfNeeded(now) {
    try {
      const dateKey = formatDateKey(now);
      let shouldRotate = false;

      if (fs.existsSync(this.logFile)) {
        const stat = fs.statSync(this.logFile);
        const fileDateKey = formatDateKey(stat.mtime);
        if (fileDateKey !== dateKey) {
          shouldRotate = true;
          const archivePath = this._nextArchivePath(fileDateKey);
          fs.renameSync(this.logFile, archivePath);
        } else if (stat.size >= this.maxBytes) {
          shouldRotate = true;
          const archivePath = this._nextArchivePath(dateKey);
          fs.renameSync(this.logFile, archivePath);
        }
      }

      this.currentDateKey = dateKey;
      if (shouldRotate) {
        this._pruneOldLogs(now);
      }
    } catch {
      // Logging must never crash the main bot process.
    }
  }

  _nextArchivePath(dateKey) {
    const base = path.join(this.logDir, `bot-${dateKey}.log`);
    if (!fs.existsSync(base)) return base;
    for (let i = 1; i <= 99; i += 1) {
      const candidate = path.join(this.logDir, `bot-${dateKey}.${i}.log`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    return path.join(this.logDir, `bot-${dateKey}.${Date.now()}.log`);
  }

  _pruneOldLogs(now) {
    try {
      const cutoffMs = now.getTime() - this.retainDays * 24 * 60 * 60 * 1000;
      const entries = fs.readdirSync(this.logDir);
      for (const name of entries) {
        if (!/^bot-\d{4}-\d{2}-\d{2}/.test(name)) continue;
        const full = path.join(this.logDir, name);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // Ignore prune failures.
    }
  }

  _write(levelName, message, meta) {
    const num = LEVELS[levelName] ?? LEVELS.info;
    if (num < this.level) return;

    const now = new Date();
    if (formatDateKey(now) !== this.currentDateKey) {
      this._rotateIfNeeded(now);
    }

    let suffix = '';
    if (meta !== undefined) {
      try {
        suffix = ` ${JSON.stringify(redactSensitive(meta))}`;
      } catch {
        suffix = ` ${String(meta)}`;
      }
    }

    const line = `[${formatTimestamp(now)}] [${levelName.toUpperCase()}] ${redactSensitive(String(message))}${suffix}`;

    if (!this.silentConsole) {
      if (levelName === 'error') {
        console.error(line);
      } else if (levelName === 'warn') {
        console.warn(line);
      } else {
        console.log(line);
      }
    }

    try {
      fs.appendFileSync(this.logFile, `${line}\n`, 'utf8');
      const stat = fs.statSync(this.logFile);
      if (stat.size >= this.maxBytes) {
        this._rotateIfNeeded(now);
      }
    } catch {
      // Never crash on disk log error.
    }
  }

  debug(msg, meta) {
    this._write('debug', msg, meta);
  }

  info(msg, meta) {
    this._write('info', msg, meta);
  }

  warn(msg, meta) {
    this._write('warn', msg, meta);
  }

  error(msg, meta) {
    this._write('error', msg, meta);
  }
}

export function createNoopLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}
