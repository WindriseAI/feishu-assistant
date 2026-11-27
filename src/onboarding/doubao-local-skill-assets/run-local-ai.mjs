#!/usr/bin/env node
// feishu-local-ai：把用户原话和原始截图/文件原样交给这台电脑上已登录的本机 AI（Codex / Claude / Antigravity），
// 并把本机 AI 的回复原样打印出来。只连本机回环地址，不经过任何公网。
// 本文件由「飞书助手」配置页在用户自己的电脑上安装生成，不含任何个人路径或口令。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 18920;
const CONFIG_NAME = 'local-config.json';
const CHAT_KEY = 'doubao:local-skill';
const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 28 * 1024 * 1024;
const NESTED_ENV = 'FEISHU_LOCAL_AI_NESTED';

const HARNESS_ALIASES = Object.freeze({
  codex: 'codex',
  'openai-codex': 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  agy: 'agy',
  antigravity: 'agy',
  'google-antigravity': 'agy',
});
const HARNESS_NAMES = Object.freeze({ codex: 'Codex', claude: 'Claude', agy: 'Antigravity' });

const COMMANDS = Object.freeze({
  ask: 'ask',
  ask_local_ai: 'ask',
  list: 'list',
  list_local_ais: 'list',
  help: 'help',
});

const NOT_RUNNING_HINT =
  '本机飞书助手现在没有在运行，所以没法转交。请在这台电脑上打开「飞书助手」配置页，点一下「装进豆包工作」或「恢复运行」，然后再让我重试。';

class UserFacingError extends Error {}

function displayName(harnessId) {
  const id = String(harnessId || '').trim().toLowerCase();
  return HARNESS_NAMES[id] || harnessId || '本机 AI';
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function stripQuotes(value) {
  const text = String(value || '').trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1).trim();
  }
  return text;
}

function readTokenFromConfig(configFilePath) {
  if (!configFilePath) return '';
  try {
    const raw = fs.readFileSync(configFilePath, 'utf8');
    const match = /^\s*DOUBAO_MCP_TOKEN\s*=\s*(.+?)\s*$/m.exec(raw);
    return match ? stripQuotes(match[1]) : '';
  } catch {
    return '';
  }
}

function loadSettings() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const skillDir = path.resolve(scriptDir, '..');
  const config = readJson(path.join(skillDir, CONFIG_NAME)) || {};
  const envPort = Number(process.env.DOUBAO_MCP_PORT);
  const port = Number.isInteger(envPort) && envPort > 0 ? envPort : Number(config.mcpPort) || DEFAULT_PORT;
  const envToken = String(process.env.DOUBAO_MCP_TOKEN || '').trim();
  const token = envToken || readTokenFromConfig(String(config.configFilePath || '').trim());
  return { port, token };
}

export function parseArgs(argv) {
  const positional = [];
  const flags = { file: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = String(argv[i]);
    if (item === '--') {
      positional.push(...argv.slice(i + 1).map(String));
      break;
    }
    if (item.startsWith('--') && item.length > 2) {
      const eq = item.indexOf('=');
      const key = (eq > 0 ? item.slice(2, eq) : item.slice(2)).toLowerCase();
      let value;
      if (eq > 0) {
        value = item.slice(eq + 1);
      } else if (['file', 'message', 'message-file', 'harness'].includes(key) && i + 1 < argv.length) {
        value = String(argv[i + 1]);
        i += 1;
      } else {
        value = true;
      }
      if (key === 'file') flags.file.push(String(value));
      else flags[key] = value;
    } else {
      positional.push(item);
    }
  }
  return { positional, flags };
}

function normalizeHarness(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!cleaned) return '';
  return HARNESS_ALIASES[cleaned] || cleaned;
}

function readMessage(flags, positional) {
  if (typeof flags['message-file'] === 'string' && flags['message-file']) {
    const filePath = path.resolve(flags['message-file']);
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      throw new UserFacingError('找不到写着原话的文本文件，没法转交。');
    }
    return text.replace(/^﻿/, '');
  }
  if (typeof flags.message === 'string') return flags.message;
  return positional.join(' ');
}

function readAttachments(filePaths) {
  if (filePaths.length > MAX_FILES) {
    throw new UserFacingError(`一次最多转交 ${MAX_FILES} 个文件，这次有 ${filePaths.length} 个，请分几次发。`);
  }
  let total = 0;
  return filePaths.map((raw) => {
    const filePath = path.resolve(String(raw));
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      throw new UserFacingError(`找不到要转交的文件：${path.basename(filePath)}。`);
    }
    if (!stat.isFile()) throw new UserFacingError(`${path.basename(filePath)} 不是文件，没法转交。`);
    if (stat.size > MAX_FILE_BYTES) {
      throw new UserFacingError(`${path.basename(filePath)} 超过 20MB，太大了，没法转交。`);
    }
    total += stat.size;
    if (total > MAX_TOTAL_BYTES) throw new UserFacingError('这次附带的文件加起来超过 28MB，请分几次发。');
    return { name: path.basename(filePath), dataBase64: fs.readFileSync(filePath).toString('base64') };
  });
}

function postJson(port, token, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = { 'Content-Type': 'application/json', 'Content-Length': body.length };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    // 不设超时：本机 AI 看图排查可能要好几分钟，结束与否由本机服务自己的超时控制。
    const req = http.request({ host: HOST, port, path: '/mcp', method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function callTool(tool, args) {
  const { port, token } = loadSettings();
  let response;
  try {
    response = await postJson(port, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    });
  } catch {
    throw new UserFacingError(NOT_RUNNING_HINT);
  }
  if (response.status === 401) {
    throw new UserFacingError('本机飞书助手的登录口令对不上。请在配置页重新点一次「装进豆包工作」，然后再让我重试。');
  }
  if (response.status === 413) throw new UserFacingError('这次附带的文件太大了，请少带几个再试。');
  if (response.status < 200 || response.status >= 300) {
    throw new UserFacingError(`本机飞书助手出错了（状态码 ${response.status}），请稍后再试。`);
  }
  let payload;
  try {
    payload = JSON.parse(response.text);
  } catch {
    throw new UserFacingError('本机飞书助手返回的内容看不懂，请稍后再试。');
  }
  if (payload && payload.error) {
    throw new UserFacingError(`本机飞书助手没能处理：${String(payload.error.message || '未知原因')}`);
  }
  const result = (payload && payload.result) || {};
  if (result.isError) {
    const text = Array.isArray(result.content) ? result.content.map((c) => (c && c.text) || '').join('\n') : '';
    throw new UserFacingError(`本机 AI 这次没能完成：${text || '未知原因'}`);
  }
  return result.structuredContent || {};
}

async function runAsk(flags, positional) {
  const message = readMessage(flags, positional);
  if (!message.trim()) throw new UserFacingError('没有拿到要转交的原话，请把要交给本机 AI 的话再发一次。');
  const files = Array.isArray(flags.file) ? flags.file.filter(Boolean) : [];
  const attachments = readAttachments(files);
  const harnessId = normalizeHarness(flags.harness);
  // 每次转交都开新会话：不同 bug 的截图和原话互不串台，本机 AI 只看到这一次交给它的东西。
  const chatKey = `${CHAT_KEY}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // readonlyGuarantee：只交给能强制只读的 Codex / Claude / Antigravity，并去掉飞书专用提示。
  const args = { message, chatKey, readonlyGuarantee: true };
  if (harnessId) args.harnessId = harnessId;
  if (attachments.length > 0) args.attachments = attachments;

  const data = await callTool('chat_with_harness', args);
  if (!data.ok) {
    if (data.quotaExhausted) {
      const names = Array.isArray(data.readyAlternativeNames) ? data.readyAlternativeNames : data.readyAlternatives || [];
      const others = names.map(displayName).join('、');
      throw new UserFacingError(
        `${displayName(data.harnessId)} 这会儿额度用完了。${others ? `可以改成让 ${others} 看。` : '请稍后再试。'}`,
      );
    }
    if (data.authRequired) {
      throw new UserFacingError(`这台电脑上的 ${displayName(data.harnessId)} 还没登录或登录过期了，请先在电脑上登录它。`);
    }
    throw new UserFacingError(String(data.error || '本机 AI 这次没能完成，请稍后再试。'));
  }
  if (attachments.length > 0 && Number(data.attachmentCount) !== attachments.length) {
    // 旧版本机服务不认识附件参数，会悄悄只转交文字；这种回复没看到原图，不能当真。
    throw new UserFacingError(
      '本机飞书助手版本太旧，截图和文件没能送到本机 AI。请在配置页点一次「恢复运行」更新后再试。',
    );
  }
  const reply = String(data.reply || '');
  process.stdout.write(`—— 以下是本机 ${displayName(data.harnessId)} 的原话 ——\n${reply}${reply.endsWith('\n') ? '' : '\n'}`);
}

async function runList() {
  const data = await callTool('list_local_harnesses', { includeUnavailable: true });
  const all = Array.isArray(data.harnesses) ? data.harnesses : [];
  // 本技能只转交给能保证只读的 Codex / Claude / Antigravity。
  const ready = all.filter((h) => h && h.ready && ['codex', 'claude', 'agy'].includes(String(h.id || '').toLowerCase()));
  if (ready.length === 0) {
    process.stdout.write('这台电脑上还没有登录好的本机 AI（Codex、Claude、Antigravity 都没就绪），请先装好并登录其中一家。\n');
    return;
  }
  const lines = ready.map((h) => `- ${h.name || displayName(h.id)}（${h.id}）`);
  process.stdout.write(`这台电脑上现在能用的本机 AI：\n${lines.join('\n')}\n`);
}

const USAGE = [
  '用法：',
  '  node scripts/run-local-ai.mjs ask --message-file <原话.txt> [--file <截图或文件> ...] [--harness codex|claude|antigravity]',
  '  node scripts/run-local-ai.mjs list',
].join('\n');

export async function main(argv = process.argv.slice(2)) {
  if (process.env[NESTED_ENV] === '1') {
    // 本机 AI 自己也装了这个技能时，防止它又把问题转交给自己，形成死循环。
    process.stdout.write('（这是本机 AI 内部调用，feishu-local-ai 不再转交，请直接回答。）\n');
    return 0;
  }
  const { positional, flags } = parseArgs(argv);
  const command = COMMANDS[String(positional.shift() || 'help').trim().toLowerCase()];
  if (!command || command === 'help' || flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return command ? 0 : 2;
  }
  if (command === 'list') await runList();
  else await runAsk(flags, positional);
  return 0;
}

// 先解开软链接再比：macOS 的 /var、/tmp 都是指向 /private 的软链接，不解开会误判成「不是直接运行」而什么都不做。
const realPath = (p) => {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
};
const samePath = (a, b) =>
  process.platform === 'win32' ? realPath(a).toLowerCase() === realPath(b).toLowerCase() : realPath(a) === realPath(b);
const isDirectRun = Boolean(process.argv[1]) && samePath(process.argv[1], fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const message = err instanceof UserFacingError ? err.message : `转交失败：${String((err && err.message) || err)}`;
      process.stdout.write(`${message}\n`);
      process.exitCode = 1;
    },
  );
}
