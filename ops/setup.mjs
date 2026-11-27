#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(REPO_ROOT, '.env');
const ENV_BACKUP_PATH = path.join(REPO_ROOT, '.env.bak');

const FEISHU_TOKEN_URL =
  'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';

function printBanner() {
  console.log('');
  console.log('==============================================');
  console.log('   feishu-assistant 命令行备选配置向导 (setup:cli)');
  console.log('   推荐使用零命令行网页版：双击「双击打开飞书助手配置.vbs」或运行 npm run setup');
  console.log('==============================================');
  console.log(`仓库目录: ${REPO_ROOT}`);
  console.log('');
}

function runCommandVersion(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
    timeout: 8000,
  });

  if (result.error || result.status !== 0) {
    const reason = result.error
      ? result.error.message
      : (result.stderr || result.stdout || '').trim() || `退出码 ${result.status}`;
    return { ok: false, version: '', error: reason };
  }

  const output = (result.stdout || result.stderr || '').trim().split(/\r?\n/)[0] || '';
  return { ok: true, version: output, error: '' };
}

function parseNodeMajor(versionText) {
  const match = String(versionText || '').match(/v?(\d+)/);
  return match ? Number(match[1]) : 0;
}

function checkEnvironment() {
  console.log('【1/4】检测本机运行环境');
  const nodeCheck = runCommandVersion('node', ['-v']);
  const gitCheck = runCommandVersion('git', ['--version']);
  const agyCheck = runCommandVersion('agy', ['--version']);

  if (nodeCheck.ok) {
    const major = parseNodeMajor(nodeCheck.version);
    if (major >= 22) {
      console.log(`  [通过] Node.js: ${nodeCheck.version} (满足 >= 22)`);
    } else {
      console.log(`  [警告] Node.js: ${nodeCheck.version} (建议升级到 >= 22)`);
    }
  } else {
    console.log(`  [失败] Node.js: 未检测到 (${nodeCheck.error})`);
  }

  if (gitCheck.ok) {
    console.log(`  [通过] Git: ${gitCheck.version}`);
  } else {
    console.log(`  [警告] Git: 未检测到 (${gitCheck.error})`);
  }

  if (agyCheck.ok) {
    console.log(`  [通过] Antigravity CLI (agy): ${agyCheck.version}`);
  } else {
    console.log(`  [警告] Antigravity CLI (agy): 未检测到 (${agyCheck.error})`);
    console.log('         请确认已安装 agy 并可在命令行直接运行。');
  }
  console.log('');
}

function unquoteEnvValue(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    return inner;
  }
  return trimmed;
}

function formatEnvValue(value) {
  const str = String(value ?? '');
  if (str === '') {
    return '';
  }
  if (/[\s#"'`$\\]/.test(str)) {
    const escaped = str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    return `"${escaped}"`;
  }
  return str;
}

function parseExistingEnv(filePath) {
  if (!fs.existsSync(filePath)) {
    return { lines: [], values: new Map() };
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const values = new Map();

  for (const line of lines) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (match) {
      values.set(match[1], unquoteEnvValue(match[2]));
    }
  }
  return { lines, values };
}

function maskSecret(secret) {
  if (!secret) {
    return '(未设置)';
  }
  if (secret.length <= 8) {
    return '********';
  }
  return `${secret.slice(0, 2)}${'*'.repeat(Math.min(12, secret.length - 6))}${secret.slice(-4)} (长度 ${secret.length})`;
}

async function askText(rl, promptText, defaultValue = '') {
  const suffix = defaultValue ? ` [默认: ${defaultValue}]` : '';
  const answer = await new Promise((resolve) => {
    rl.question(`${promptText}${suffix}: `, (ans) => resolve(ans));
  });
  const trimmed = answer.trim();
  return trimmed === '' ? defaultValue : trimmed;
}

async function askYesNo(rl, promptText, defaultYes = true) {
  const hint = defaultYes ? '[Y/n]' : '[y/N]';
  while (true) {
    const answer = await new Promise((resolve) => {
      rl.question(`${promptText} ${hint}: `, (ans) => resolve(ans.trim().toLowerCase()));
    });
    if (answer === '') {
      return defaultYes;
    }
    if (answer === 'y' || answer === 'yes' || answer === '是') {
      return true;
    }
    if (answer === 'n' || answer === 'no' || answer === '否') {
      return false;
    }
    console.log('  请输入 y 或 n。');
  }
}

async function askSecret(rl, promptText, existingSecret = '') {
  const hint = existingSecret
    ? ` [已配置 ${maskSecret(existingSecret)}，直接回车保持不变]`
    : '';
  const label = `${promptText}${hint}: `;

  if (!process.stdin.isTTY) {
    const answer = await new Promise((resolve) => {
      rl.question(label, (ans) => resolve(ans));
    });
    const trimmed = answer.trim();
    return trimmed === '' ? existingSecret : trimmed;
  }

  rl.pause();
  process.stdout.write(label);

  return await new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    let buffer = '';

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (stdin.isTTY) {
        stdin.setRawMode(Boolean(prevRaw));
      }
      rl.resume();
    };

    const onData = (chunk) => {
      let text = chunk.toString('utf8');
      // Strip bracketed paste sequences from modern terminals
      text = text.replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '');

      for (const ch of text) {
        if (ch === '\u0003') {
          process.stdout.write('\n');
          cleanup();
          reject(new Error('用户已取消输入'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          process.stdout.write('\n');
          cleanup();
          const trimmed = buffer.trim();
          resolve(trimmed === '' ? existingSecret : trimmed);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          buffer += ch;
          process.stdout.write('*');
        }
      }
    };

    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

function isGitRepository(dirPath) {
  if (fs.existsSync(path.join(dirPath, '.git'))) {
    return true;
  }
  const check = spawnSync('git', ['-C', dirPath, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  return check.status === 0 && (check.stdout || '').trim() === 'true';
}

function validateReportTimes(value) {
  const parts = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return false;
  }
  return parts.every((part) => /^([01]\d|2[0-3]):[0-5]\d$/.test(part));
}

async function verifyFeishuCredentials(appId, appSecret) {
  console.log('');
  console.log('【3/4】校验飞书应用凭证');
  console.log(`  正在请求飞书官方接口验证 App ID (${appId}) ...`);

  try {
    const response = await fetch(FEISHU_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        app_id: appId,
        app_secret: appSecret,
      }),
      signal: AbortSignal.timeout(10000),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      console.log(`  [失败] HTTP 状态异常: ${response.status} ${response.statusText}`);
      return false;
    }

    if (data.code === 0 && typeof data.tenant_access_token === 'string' && data.tenant_access_token.length > 0) {
      console.log('  [通过] 飞书凭证有效，已成功获取访问令牌（令牌内容已隐去，不作输出）。');
      return true;
    }

    console.log(`  [失败] 飞书返回错误: code=${data.code ?? '未知'}, msg=${data.msg || '无详细信息'}`);
    return false;
  } catch (err) {
    console.log(`  [失败] 请求飞书接口出错: ${err.message}`);
    return false;
  }
}

function buildUpdatedEnvContent(existingLines, updates) {
  const remaining = new Map(Object.entries(updates));
  const resultLines = [];

  for (const line of existingLines) {
    const match = line.match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=.*$/);
    if (match && remaining.has(match[2])) {
      const prefix = match[1] || '';
      const key = match[2];
      const nextVal = remaining.get(key);
      resultLines.push(`${prefix}${key}=${formatEnvValue(nextVal)}`);
      remaining.delete(key);
    } else {
      resultLines.push(line);
    }
  }

  // Trim trailing blank lines before appending new keys
  while (resultLines.length > 0 && resultLines[resultLines.length - 1].trim() === '') {
    resultLines.pop();
  }

  if (remaining.size > 0) {
    if (resultLines.length > 0) {
      resultLines.push('');
    }
    for (const [key, value] of remaining.entries()) {
      resultLines.push(`${key}=${formatEnvValue(value)}`);
    }
  }

  return `${resultLines.join('\n')}\n`;
}

async function main() {
  printBanner();
  checkEnvironment();

  const existing = parseExistingEnv(ENV_PATH);
  if (fs.existsSync(ENV_PATH)) {
    console.log(`检测到已有配置文件 ${ENV_PATH}，未修改的字段将保留原值。`);
    console.log('');
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    console.log('【2/4】填写机器人配置参数（只需填 App ID 和 App Secret，其余均可直接回车跳过）');

    const appIdDefault = existing.values.get('FEISHU_APP_ID') || '';
    const appId = await askText(rl, '1) 飞书 App ID (必填，例如 cli_xxxxxxxx)', appIdDefault);
    if (appId && !appId.startsWith('cli_')) {
      console.log('   提示: 飞书自建应用的 App ID 通常以 cli_ 开头，请确认未填错。');
    }

    const appSecretDefault = existing.values.get('FEISHU_APP_SECRET') || '';
    const appSecret = await askSecret(rl, '2) 飞书 App Secret (必填，输入时自动掩码隐藏)', appSecretDefault);

    const defaultRepo = existing.values.get('TARGET_REPO') || '';
    let targetRepo = '';
    while (true) {
      const rawRepo = await askText(
        rl,
        '3) 目标代码仓库路径 TARGET_REPO (可选，直接回车跳过；仅自动改 Bug 时需要)',
        defaultRepo,
      );
      if (!rawRepo) {
        targetRepo = '';
        break;
      }
      const resolvedRepo = path.resolve(rawRepo);
      if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
        console.log(`   [警告] 目录不存在: ${resolvedRepo}`);
        const useAnyway = await askYesNo(rl, '   是否仍使用该路径？(选 n 可重新输入)', false);
        if (!useAnyway) {
          continue;
        }
      } else if (isGitRepository(resolvedRepo)) {
        console.log(`   [确认] 已识别为 Git 仓库: ${resolvedRepo}`);
      } else {
        console.log(`   [提示] 该目录存在，但未检测到 Git 仓库 (.git): ${resolvedRepo}`);
      }
      targetRepo = resolvedRepo;
      break;
    }

    const reportTimesDefault = existing.values.get('REPORT_TIMES') || '10:00,18:00';
    let reportTimes = reportTimesDefault;
    while (true) {
      const inputTimes = await askText(
        rl,
        '4) 定时汇总推送时间 REPORT_TIMES (可选，直接回车跳过)',
        reportTimesDefault
      );
      if (validateReportTimes(inputTimes)) {
        reportTimes = inputTimes
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
          .join(',');
        break;
      }
      console.log('   [格式错误] 请按 HH:MM 格式填写，例如 10:00,18:00');
    }

    const reportChatDefault = existing.values.get('REPORT_CHAT_ID') || '';
    console.log('   提示: REPORT_CHAT_ID 可直接回车跳过，启动后在飞书群聊/私聊发送 /bind 即可自动绑定。');
    const reportChatId = await askText(
      rl,
      '5) 汇报目标会话 ID REPORT_CHAT_ID (可选，直接回车跳过)',
      reportChatDefault,
    );

    const agyModelDefault = existing.values.get('AGY_MODEL') || '';
    const agyModel = await askText(
      rl,
      '6) 指定模型 AGY_MODEL (可选，直接回车跳过)',
      agyModelDefault,
    );

    const dmModeDefault = existing.values.get('DEFAULT_DM_MODE') || 'chat';
    let defaultDmMode = dmModeDefault;
    while (true) {
      const inputMode = (
        await askText(
          rl,
          '7) 默认对话模式 DEFAULT_DM_MODE (可选，直接回车跳过；chat=直接聊 / bug=记Bug)',
          dmModeDefault,
        )
      ).toLowerCase();
      if (inputMode === 'bug' || inputMode === 'chat') {
        defaultDmMode = inputMode;
        break;
      }
      console.log('   [格式错误] 只能填写 chat 或 bug。');
    }

    const existingBitableToken = existing.values.get('FEISHU_BITABLE_APP_TOKEN') || '';
    const existingBitableTable = existing.values.get('FEISHU_BITABLE_TABLE_ID') || '';
    const existingBitablePoll = existing.values.get('FEISHU_BITABLE_POLL_MINUTES') || '5';
    const hasExistingBitable = Boolean(existingBitableToken || existingBitableTable);
    const configBitable = await askYesNo(
      rl,
      '8) 是否配置飞书多维表格同步参数 (可选，直接回车跳过)？',
      hasExistingBitable
    );

    let bitableAppToken = existingBitableToken;
    let bitableTableId = existingBitableTable;
    let bitablePollMinutes = existingBitablePoll;
    if (configBitable) {
      bitableAppToken = await askText(
        rl,
        '   多维表格 App Token (FEISHU_BITABLE_APP_TOKEN)',
        existingBitableToken
      );
      bitableTableId = await askText(
        rl,
        '   多维表格数据表 ID (FEISHU_BITABLE_TABLE_ID)',
        existingBitableTable
      );
      while (true) {
        const rawPoll = await askText(
          rl,
          '   拉取「待分析」记录的轮询间隔分钟数 (FEISHU_BITABLE_POLL_MINUTES)',
          existingBitablePoll
        );
        const pollNum = Number(rawPoll);
        if (Number.isFinite(pollNum) && pollNum > 0) {
          bitablePollMinutes = String(pollNum);
          break;
        }
        console.log('   [格式错误] 请输入大于 0 的数字（例如 5）。');
      }
    }

    if (appId && appSecret) {
      const shouldVerify = await askYesNo(rl, '\n是否立即联网校验飞书 App ID / App Secret 有效性？', true);
      if (shouldVerify) {
        await verifyFeishuCredentials(appId, appSecret);
      } else {
        console.log('\n【3/4】已跳过飞书凭证在线校验。');
      }
    } else {
      console.log('\n【3/4】未同时填写 App ID 和 App Secret，跳过飞书凭证在线校验。');
    }

    console.log('');
    console.log('【4/4】写入配置文件 .env');

    const existingDoubaoToken = existing.values.get('DOUBAO_MCP_TOKEN') || '';
    const generatedDoubaoToken = existingDoubaoToken ? '' : crypto.randomBytes(24).toString('hex');
    const finalDoubaoToken = existingDoubaoToken || generatedDoubaoToken;

    const updates = {
      FEISHU_APP_ID: appId,
      FEISHU_APP_SECRET: appSecret,
      TARGET_REPO: targetRepo,
      REPORT_TIMES: reportTimes,
      REPORT_CHAT_ID: reportChatId,
      AGY_MODEL: agyModel,
      DEFAULT_DM_MODE: defaultDmMode,
      DOUBAO_MCP_ENABLED: existing.values.get('DOUBAO_MCP_ENABLED') || 'true',
      DOUBAO_MCP_HOST: existing.values.get('DOUBAO_MCP_HOST') || '127.0.0.1',
      DOUBAO_MCP_PORT: existing.values.get('DOUBAO_MCP_PORT') || '18920',
      DOUBAO_MCP_TOKEN: finalDoubaoToken,
    };

    if (configBitable || hasExistingBitable) {
      updates.FEISHU_BITABLE_APP_TOKEN = bitableAppToken;
      updates.FEISHU_BITABLE_TABLE_ID = bitableTableId;
      updates.FEISHU_BITABLE_POLL_MINUTES = bitablePollMinutes;
    }

    if (fs.existsSync(ENV_PATH)) {
      fs.copyFileSync(ENV_PATH, ENV_BACKUP_PATH);
      console.log(`  已备份旧配置到: ${ENV_BACKUP_PATH}`);
    }

    const nextContent = buildUpdatedEnvContent(existing.lines, updates);
    fs.writeFileSync(ENV_PATH, nextContent, 'utf8');

    console.log(`  已保存配置到: ${ENV_PATH}`);
    console.log('');
    console.log('配置摘要 (敏感密钥已脱敏):');
    console.log(`  FEISHU_APP_ID      = ${appId || '(未设置)'}`);
    console.log(`  FEISHU_APP_SECRET  = ${maskSecret(appSecret)}`);
    console.log(`  TARGET_REPO        = ${targetRepo || '(留空，直接对话可用；如需自动改 Bug 可发 /repo 设置)'}`);
    console.log(`  REPORT_TIMES       = ${reportTimes}`);
    console.log(`  REPORT_CHAT_ID     = ${reportChatId || '(留空，待 /bind 绑定)'}`);
    console.log(`  AGY_MODEL          = ${agyModel || '(默认)'}`);
    console.log(`  DEFAULT_DM_MODE    = ${defaultDmMode}`);
    console.log(
      `  DOUBAO_MCP_TOKEN   = ${maskSecret(finalDoubaoToken)}${generatedDoubaoToken ? ' (已自动生成并写入 .env，配置飞书豆包连接器时请从 .env 复制)' : ''}`,
    );
    if (configBitable || hasExistingBitable) {
      console.log(`  FEISHU_BITABLE_APP_TOKEN    = ${bitableAppToken || '(未设置)'}`);
      console.log(`  FEISHU_BITABLE_TABLE_ID     = ${bitableTableId || '(未设置)'}`);
      console.log(`  FEISHU_BITABLE_POLL_MINUTES = ${bitablePollMinutes}`);
    }
    console.log('');
    console.log('下一步建议:');
    console.log('  1. 可视化配置与状态面板: npm run setup 或双击「双击打开飞书助手配置.vbs」');
    console.log('  2. 免凭证离线演练: npm run sim');
    console.log('  3. 前台试跑: npm start');
    console.log('  4. 后台静默运行: 双击 ops\\start-hidden.vbs');
    console.log('  5. 新手零命令行教程: docs\\BEGINNER-SETUP.md');
    console.log('');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n[向导中止] ${err.message}`);
  process.exitCode = 1;
});
