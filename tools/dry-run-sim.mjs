#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import readline from 'node:readline/promises';
import { buildDigestCard } from '../src/cards.mjs';
import {
  PLAN_JSON_SCHEMA,
  validatePlanJson,
  extractPlanFromAgyOutput,
  validateSummaryCardPayload,
  validateCardCallbackResponse,
  parseScheduleTimes,
  createMinuteTriggerGuard,
} from '../tests/contract-schema.test.mjs';

const DEFAULT_BUGS = [
  {
    reporter: '群成员·小王',
    text: '飞书长连接偶发断线重连后，群里同一条报错消息会被机器人连续消费两次，拉起两个规划任务。',
  },
  {
    reporter: '群成员·阿杰',
    text: 'Windows 下 agy 子进程如果卡住超时，主进程退出后任务管理器里还挂着孤儿进程，且中文日志偶尔出现乱码问号。',
  },
];

function printHelp() {
  console.log(`
feishu-assistant 本地离线全流程仿真台（无需飞书 App ID / App Secret）

用法：
  node tools/dry-run-sim.mjs [选项]

常用示例：
  1. 秒级全自动闭环验证（推荐首次运行）：
     node tools/dry-run-sim.mjs --mock-agy --auto

  2. 命令行交互式体验（手输 Bug、手点卡片「同意修改 / 暂不修改」）：
     node tools/dry-run-sim.mjs --mock-agy

  3. 真调用本机 agy（严格只读 --mode plan）诊断指定仓库并校验零改动：
     node tools/dry-run-sim.mjs --real-agy . --auto

选项说明：
  --mock-agy               使用本地内置模拟器秒级生成只读诊断方案（默认模式）
  --real-agy <repoPath>    真调用本机 agy --print --mode plan --output-format json 只读分析目标仓库
  --auto                   非交互全自动模式（无需键盘输入，自动完成上报与按钮点击）
  --bug "<描述>"           自定义模拟上报的 Bug 文本（可重复传 1～2 次）
  --decision <d1[,d2]>     在 --auto 下指定每条 Bug 的按钮选择，如 approve,defer（可选 approve | defer）
  --schedule "<HH:MM,...>" 定时汇总配置校验与触发演练（默认 "10:00,18:00"）
  --timeout-sec <秒>       --real-agy 模式下单次只读诊断超时上限（默认 180，范围 15～600）
  --dump-card              额外打印完整的飞书 Card JSON 2.0 原始报文
  -h, --help               查看本帮助说明
`);
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'mock',
    repoPath: null,
    auto: !process.stdin.isTTY,
    customBugs: [],
    decisions: ['approve', 'defer'],
    schedule: '10:00,18:00',
    timeoutSec: 180,
    dumpCard: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--mock-agy') {
      opts.mode = 'mock';
    } else if (arg === '--real-agy') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--real-agy 参数后必须跟目标仓库路径，例如 --real-agy .');
      }
      opts.mode = 'real';
      opts.repoPath = path.resolve(next);
      i += 1;
    } else if (arg === '--auto') {
      opts.auto = true;
    } else if (arg === '--bug') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--bug 参数后必须提供非空描述文本');
      }
      opts.customBugs.push(next.trim());
      i += 1;
    } else if (arg === '--decision') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--decision 参数后必须提供如 approve,defer 的决策列表');
      }
      const list = next
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      for (const item of list) {
        if (!['approve', 'defer'].includes(item)) {
          throw new Error(`--decision 仅支持 approve 或 defer，收到: "${item}"`);
        }
      }
      opts.decisions = list;
      i += 1;
    } else if (arg === '--schedule') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('--schedule 参数后必须提供时间配置，例如 "10:00,18:00"');
      }
      opts.schedule = next;
      i += 1;
    } else if (arg === '--timeout-sec') {
      const val = Number(argv[i + 1]);
      if (!Number.isInteger(val) || val < 15 || val > 600) {
        throw new Error('--timeout-sec 必须是 15～600 之间的整数秒');
      }
      opts.timeoutSec = val;
      i += 1;
    } else if (arg === '--dump-card') {
      opts.dumpCard = true;
    } else {
      throw new Error(`未知命令行参数: "${arg}"（运行 --help 查看支持的选项）`);
    }
  }

  return opts;
}

/**
 * 敏感凭据脱敏器（演练 .env 与常见 Token 绝不进日志、绝不回传飞书）
 * @param {string} text
 * @param {string[]} [customSecrets]
 */
function redactSecrets(text, customSecrets = []) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  for (const secret of customSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      out = out.split(secret.trim()).join('[REDACTED_ENV]');
    }
  }
  out = out.replace(/\bcli_[a-zA-Z0-9]{8,}\b/g, '[REDACTED_FEISHU_APP_ID]');
  out = out.replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_GOOGLE_KEY]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_TOKEN]');
  return out;
}

/**
 * 构建剥离飞书敏感环境变量的干净子进程环境
 */
function buildSanitizedChildEnv() {
  const cleanEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (/^(FEISHU_|LARK_)/i.test(key)) continue;
    if (/(APP_SECRET|ENCRYPT_KEY|VERIFICATION_TOKEN)/i.test(key)) continue;
    cleanEnv[key] = val;
  }
  cleanEnv.PYTHONIOENCODING = 'utf-8';
  cleanEnv.LANG = cleanEnv.LANG || 'zh_CN.UTF-8';
  return cleanEnv;
}

/**
 * Windows / 跨平台连根终止子进程树（防止孤儿进程残留）
 * @param {number | undefined} pid
 */
function killProcessTree(pid) {
  return new Promise((resolve) => {
    if (!pid || pid <= 0) {
      resolve();
      return;
    }
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已退出
      }
    }
    resolve();
  });
}

/**
 * 安全运行子进程（Windows 隐藏窗口 + Buffer 聚合 UTF-8 解码 + 超时整树强杀）
 */
function runCommandSafe(command, args, { cwd, timeoutMs = 30000, env = buildSanitizedChildEnv() } = {}) {
  return new Promise((resolve, reject) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(async () => {
      timedOut = true;
      await killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function resolveAgyExecutable() {
  if (process.platform !== 'win32') {
    return 'agy';
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const exeCandidate = path.join(dir, 'agy.exe');
    if (fs.existsSync(exeCandidate)) {
      return exeCandidate;
    }
  }
  return 'agy.exe';
}

async function captureGitStatusSnapshot(repoPath) {
  try {
    const res = await runCommandSafe('git', ['-C', repoPath, 'status', '--porcelain'], {
      cwd: repoPath,
      timeoutMs: 10000,
    });
    if (res.code !== 0) {
      return { isGitRepo: false, snapshot: null };
    }
    return { isGitRepo: true, snapshot: res.stdout };
  } catch {
    return { isGitRepo: false, snapshot: null };
  }
}

function buildMockPlan(bugId, bugText) {
  if (/重连|重复|event_id|两次/.test(bugText)) {
    return {
      summary: `拦截飞书重连与重推场景下的重复消息消费（${bugId}）`,
      rootCause:
        '长连接重连回调中重复挂载了消息处理函数，且缺少对 header.event_id 与 message_id 的持久化幂等去重校验。',
      fixPlan:
        '1. 将 EventDispatcher 固定为全局单例初始化；2. 在消息入口增加带 TTL 与本地落盘的 event_id / message_id 双键去重表；3. 补充重推回放单测。',
      files: ['src/feishu/ws-client.mjs', 'src/store/idempotency.mjs'],
      risk: 'low',
    };
  }
  if (/孤儿|超时|Windows|乱码|UTF-8/i.test(bugText)) {
    return {
      summary: `修复 Windows 下 agy 子进程超时残留与中文日志乱码（${bugId}）`,
      rootCause:
        'child.kill() 在 Windows 下仅终止顶层进程未清理子进程树，且流式 stdout 直接分片拼接字符串截断了跨包 UTF-8 汉字。',
      fixPlan:
        '1. 超时及退出信号统一调用 taskkill /PID <pid> /T /F 清理整棵进程树并加 windowsHide: true；2. stdout/stderr 改用 Buffer.concat 后统一按 utf8 解码。',
      files: ['src/agy/runner.mjs', 'src/utils/process-tree.mjs'],
      risk: 'medium',
    };
  }
  return {
    summary: `针对上报问题生成只读修复方案（${bugId}）：${bugText.slice(0, 28)}`,
    rootCause: '输入边界校验与异常分支兜底不完整，触发异常状态后缺少保护恢复路径。',
    fixPlan:
      '1. 在入口模块补充参数契约校验；2. 隔离异常状态并记录脱敏上下文日志；3. 补充回归测试覆盖边界输入。',
    files: ['src/bot/handler.mjs', 'tests/contract-schema.test.mjs'],
    risk: 'low',
  };
}

async function runRealAgyReadOnlyPlan(repoPath, bugItem, timeoutSec) {
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    throw new Error(`目标仓库路径不存在或不是文件夹: ${repoPath}`);
  }

  const beforeGit = await captureGitStatusSnapshot(repoPath);
  const agyBin = resolveAgyExecutable();
  const prompt = [
    '你现在处于严格只读诊断阶段（禁止修改、创建或删除任何文件）。',
    `请结合当前仓库代码结构，分析以下飞书群上报的 Bug（编号 ${bugItem.bugId}）：`,
    `「${bugItem.text}」`,
    '请仅输出符合给定 JSON Schema 的诊断对象，包含 summary、rootCause、fixPlan、files（仓库内相对路径数组）、risk（low/medium/high）。',
  ].join('\n');

  const schemaPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'schemas', 'bug-plan.schema.json');
  const schemaArg = fs.existsSync(schemaPath) ? schemaPath : JSON.stringify(PLAN_JSON_SCHEMA);

  const args = [
    '--print',
    prompt,
    '--mode',
    'plan',
    '--output-format',
    'json',
    '--json-schema',
    schemaArg,
    '--print-timeout',
    `${timeoutSec}s`,
  ];

  const startMs = performance.now();
  const execRes = await runCommandSafe(agyBin, args, {
    cwd: repoPath,
    timeoutMs: (timeoutSec + 15) * 1000,
  });
  const elapsedMs = performance.now() - startMs;

  const afterGit = await captureGitStatusSnapshot(repoPath);
  const readOnlyVerified =
    !beforeGit.isGitRepo || beforeGit.snapshot === afterGit.snapshot;

  if (!readOnlyVerified) {
    throw new Error(
      '严重告警：阶段一只读规划结束后检测到仓库 git status 发生变化，违反只读红线！'
    );
  }

  if (execRes.timedOut) {
    throw new Error(`本机 agy 只读规划超过 ${timeoutSec}s 上限，已触发进程树强杀保护`);
  }

  const extracted = extractPlanFromAgyOutput(execRes.stdout);
  if (!extracted.ok) {
    const safeStderr = redactSecrets(execRes.stderr).slice(0, 400);
    throw new Error(
      `本机 agy 输出未通过契约校验（exit=${execRes.code}）：${extracted.errors.join('；')}${
        safeStderr ? ` | stderr: ${safeStderr}` : ''
      }`
    );
  }

  return {
    plan: extracted.plan,
    elapsedMs,
    readOnlyVerified,
    isGitRepo: beforeGit.isGitRepo,
    meta: extracted.meta,
  };
}

/**
 * 构建符合飞书 Card JSON 2.0 规范的定时汇总卡片
 */
function buildSummaryCardV2(bugRecords, batchId, slotText) {
  const elements = [
    {
      tag: 'markdown',
      content: `批次号：\`${batchId}\` ｜ 汇总时间点：**${slotText}** ｜ 待审批：**${bugRecords.length}** 条`,
    },
    { tag: 'hr' },
  ];

  bugRecords.forEach((item, index) => {
    const idxNum = index + 1;
    const planText = Array.isArray(item.plan.fixPlan)
      ? item.plan.fixPlan.join('；')
      : item.plan.fixPlan;

    elements.push({
      tag: 'markdown',
      content: [
        `**${idxNum}. [${item.bugId}] ${item.plan.summary}**`,
        `- 上报人：${item.reporter}（原始描述：${item.text}）`,
        `- 根因分析：${item.plan.rootCause}`,
        `- 修改方案：${planText}`,
        `- 涉及文件：\`${item.plan.files.join('`, `')}\` ｜ 风险评级：**${item.plan.risk}**`,
      ].join('\n'),
    });

    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              element_id: `approve_btn_${idxNum}`,
              type: 'primary',
              text: { tag: 'plain_text', content: '同意修改' },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'approve',
                    bugId: item.bugId,
                    batchId,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              element_id: `defer_btn_${idxNum}`,
              type: 'default',
              text: { tag: 'plain_text', content: '暂不修改' },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'defer',
                    bugId: item.bugId,
                    batchId,
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    if (index < bugRecords.length - 1) {
      elements.push({ tag: 'hr' });
    }
  });

  return {
    schema: '2.0',
    config: {
      update_multi: true,
    },
    header: {
      template: 'blue',
      title: {
        tag: 'plain_text',
        content: `🛠 feishu-assistant 定时 Bug 诊断汇总（${bugRecords.length} 条待确认）`,
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements,
    },
  };
}

function renderHumanCardPreview(card, bugRecords) {
  const line = '═'.repeat(68);
  const thin = '─'.repeat(68);
  const out = [
    `╔${line}╗`,
    `║ 【飞书卡片 2.0 终端预览】 ${card.header.title.content}`,
    `╠${line}╣`,
  ];

  bugRecords.forEach((b, idx) => {
    const fixText = Array.isArray(b.plan.fixPlan) ? b.plan.fixPlan.join('；') : b.plan.fixPlan;
    out.push(`║ ${idx + 1}) ${b.bugId} ｜ 风险: ${b.plan.risk.toUpperCase()} ｜ 上报: ${b.reporter}`);
    out.push(`║    现象: ${b.text}`);
    out.push(`║    摘要: ${b.plan.summary}`);
    out.push(`║    根因: ${b.plan.rootCause}`);
    out.push(`║    方案: ${fixText}`);
    out.push(`║    文件: ${b.plan.files.join(', ')}`);
    out.push(`║    操作按钮:  [ 同意修改 (approve:${b.bugId}) ]   [ 暂不修改 (defer:${b.bugId}) ]`);
    if (idx < bugRecords.length - 1) {
      out.push(`╟${thin}╢`);
    }
  });

  out.push(`╚${line}╝`);
  return out.join('\n');
}

/**
 * 单并发串行后台任务队列（保护配额，模拟独立 git worktree 改码）
 */
class SerialWorktreeQueue {
  constructor() {
    this.pending = [];
    this.completed = [];
    this.active = false;
    this.drainResolvers = [];
  }

  enqueue(job) {
    this.pending.push(job);
    const position = this.pending.length + (this.active ? 1 : 0);
    queueMicrotask(() => this.#pump());
    return { position };
  }

  waitForIdle() {
    if (!this.active && this.pending.length === 0) {
      return Promise.resolve(this.completed);
    }
    return new Promise((resolve) => {
      this.drainResolvers.push(resolve);
    });
  }

  async #pump() {
    if (this.active) return;
    this.active = true;
    while (this.pending.length > 0) {
      const job = this.pending.shift();
      const startedAt = performance.now();
      await new Promise((r) => setTimeout(r, 35));
      const branchName = `fix/${job.bugId.toLowerCase()}`;
      const worktreeDir = path.join('worktrees', `wt-${job.bugId.toLowerCase()}`);
      this.completed.push({
        bugId: job.bugId,
        branchName,
        worktreeDir,
        files: job.plan.files,
        protectedMainUntouched: true,
        forbiddenGitBlocked: ['git push --force', 'git reset --hard'],
        durationMs: Number((performance.now() - startedAt).toFixed(2)),
      });
    }
    this.active = false;
    const resolvers = this.drainResolvers.splice(0);
    for (const r of resolvers) {
      r(this.completed);
    }
  }
}

async function collectSimulatedBugs(opts, rl) {
  if (opts.customBugs.length > 0) {
    return opts.customBugs.slice(0, 2).map((text, idx) => ({
      reporter: `命令行模拟用户${idx + 1}`,
      text,
    }));
  }

  if (opts.auto || !rl) {
    return DEFAULT_BUGS;
  }

  console.log('\n【步骤 1 · 模拟飞书群上报 Bug】');
  const first = (
    await rl.question('请输入第 1 条 Bug 描述（直接回车使用内置真实案例）：')
  ).trim();
  if (!first) {
    return DEFAULT_BUGS;
  }

  const list = [{ reporter: '本地演练用户', text: first }];
  const second = (
    await rl.question('请输入第 2 条 Bug 描述（直接回车跳过，仅测 1 条）：')
  ).trim();
  if (second) {
    list.push({ reporter: '本地演练用户', text: second });
  }
  return list;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误：${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  const rl = opts.auto
    ? null
    : readline.createInterface({ input: process.stdin, output: process.stdout });

  try {
    console.log('====================================================================');
    console.log('  feishu-assistant 本地离线全流程仿真台（零外部依赖 / 免飞书凭证）');
    console.log('====================================================================');

    // 1. 启动预检：定时配置 + 脱敏自检
    const scheduleCheck = parseScheduleTimes(opts.schedule);
    if (!scheduleCheck.ok) {
      throw new Error(`定时汇总时间配置不合法：${scheduleCheck.errors.join('；')}`);
    }

    const redactionProbe = redactSecrets(
      'app_id=cli_demoapp1234567 secret=my_super_secret_val token=Bearer abcdef1234567890',
      ['my_super_secret_val']
    );
    const redactionPassed =
      !redactionProbe.includes('cli_demoapp1234567') &&
      !redactionProbe.includes('my_super_secret_val') &&
      !redactionProbe.includes('abcdef1234567890');

    console.log(
      `\n[1/5 环境与契约预检] 模式=${
        opts.mode === 'real' ? `真调用本机 agy (${opts.repoPath})` : 'Mock 秒级模拟'
      } ｜ 交互=${opts.auto ? '全自动 (--auto)' : '终端交互'} ｜ 汇总时间=${scheduleCheck.times.join(', ')}`
    );
    console.log(
      `  - 飞书凭证状态：当前无需 App ID / App Secret，已在本地闭环模拟长连接收发`
    );
    console.log(`  - 密钥脱敏器自检：${redactionPassed ? '通过（敏感串已全部遮蔽）' : '失败'}`);

    // 2. 模拟群消息上报 + 幂等去重 + 阶段一只读规划
    const rawInputs = await collectSimulatedBugs(opts, rl);
    const seenEventIds = new Set();
    const seenMessageIds = new Set();
    let interceptedDuplicates = 0;

    function acceptIncomingMessage(packet) {
      if (seenEventIds.has(packet.eventId) || seenMessageIds.has(packet.messageId)) {
        interceptedDuplicates += 1;
        return false;
      }
      seenEventIds.add(packet.eventId);
      seenMessageIds.add(packet.messageId);
      return true;
    }

    console.log('\n[2/5 群内上报收集 & 阶段一只读诊断 (--mode plan)]');
    const bugRecords = [];

    for (let i = 0; i < rawInputs.length; i += 1) {
      const bugId = `BUG-${String(i + 1).padStart(3, '0')}`;
      const packet = {
        eventId: `evt_sim_${i + 1}`,
        messageId: `om_sim_msg_${i + 1}`,
        reporter: rawInputs[i].reporter,
        text: rawInputs[i].text,
      };

      acceptIncomingMessage(packet);
      // 模拟飞书网络抖动重推同一条消息，验证幂等拦截
      if (i === 0) {
        acceptIncomingMessage({ ...packet });
      }

      let plan;
      let planElapsedMs = 0;
      let readOnlyNote = '模拟只读（未改动任何磁盘文件）';

      if (opts.mode === 'real') {
        console.log(`  - 正在调用本机 agy (--mode plan) 只读分析 ${bugId}...`);
        const realRes = await runRealAgyReadOnlyPlan(
          opts.repoPath,
          { bugId, text: packet.text },
          opts.timeoutSec
        );
        plan = realRes.plan;
        planElapsedMs = realRes.elapsedMs;
        readOnlyNote = realRes.isGitRepo
          ? '已校验执行前后 git status 完全一致（严格零改动）'
          : '只读模式执行完成';
      } else {
        const t0 = performance.now();
        plan = buildMockPlan(bugId, packet.text);
        planElapsedMs = performance.now() - t0;
      }

      const planCheck = validatePlanJson(plan);
      if (!planCheck.ok) {
        throw new Error(`${bugId} 规划输出未通过 Schema 校验：${planCheck.errors.join('；')}`);
      }

      bugRecords.push({
        bugId,
        reporter: packet.reporter,
        text: packet.text,
        plan,
        planElapsedMs: Number(planElapsedMs.toFixed(2)),
        readOnlyNote,
      });

      console.log(
        `  - ${bugId} 规划完成（${planElapsedMs.toFixed(1)} ms）｜Schema 校验=通过 ｜ ${readOnlyNote}`
      );
    }

    console.log(
      `  - 消息幂等拦截验证：模拟飞书超时重推 1 次同 message_id 事件，成功拦截 ${interceptedDuplicates} 次重复执行`
    );

    // 3. 定时汇总触发 + 飞书 Card JSON 2.0 渲染与契约校验
    const targetSlot = scheduleCheck.times[0];
    const minuteGuard = createMinuteTriggerGuard(scheduleCheck.times, {
      timeZone: 'Asia/Shanghai',
    });
    const firstTick = minuteGuard.checkAndMark(new Date(`2026-11-25T${targetSlot}:01.000+08:00`));
    const dupTick = minuteGuard.checkAndMark(new Date(`2026-11-25T${targetSlot}:22.000+08:00`));

    const batchId = 'BATCH-20261125-AM';
    const summaryCard = buildSummaryCardV2(bugRecords, batchId, targetSlot);
    const cardValidation = validateSummaryCardPayload(summaryCard, {
      allowedActions: ['approve', 'defer'],
    });
    if (!cardValidation.ok) {
      throw new Error(`汇总卡片未通过 Card JSON 2.0 校验：${cardValidation.errors.join('；')}`);
    }

    const runtimeDigestCard = buildDigestCard(
      bugRecords.map((item) => ({
        id: item.bugId,
        status: 'reported',
        rawText: item.text,
        repoPath: opts.repoPath || '',
        plan: item.plan,
      })),
      { slotLabel: targetSlot },
    );
    const runtimeCardValidation = validateSummaryCardPayload(runtimeDigestCard, {
      allowedActions: ['approve_bug', 'reject_bug', 'approve_all'],
    });
    if (!runtimeCardValidation.ok) {
      throw new Error(
        `运行时 src/cards.mjs 汇总卡片未通过 Card JSON 2.0 校验：${runtimeCardValidation.errors.join('；')}`,
      );
    }

    console.log(`\n[3/5 定时汇总触发 & 飞书 Card JSON 2.0 校验]`);
    console.log(
      `  - 定时器触发检查：${targetSlot}:01 首次触发=${firstTick.shouldTrigger} ｜ ${targetSlot}:22 同分钟防重触发=${!dupTick.shouldTrigger} (${dupTick.reason})`
    );
    console.log(
      `  - 卡片契约校验：通过（schema="2.0"，体积 ${cardValidation.stats.cardBytes} B / 30720 B，元素数 ${cardValidation.stats.elementCount} / 200，交互按钮 ${cardValidation.stats.callbackButtonCount} 个）`
    );
    console.log(renderHumanCardPreview(summaryCard, bugRecords));

    if (opts.dumpCard) {
      console.log('\n--- 飞书 Card JSON 2.0 原始报文 ---');
      console.log(JSON.stringify(summaryCard, null, 2));
    }

    // 4. 模拟点击按钮：3 秒内快回响应 + 后台串行队列执行
    console.log('\n[4/5 模拟负责人点击卡片按钮（3 秒内同步快回 + 后台异步串行排队）]');
    const serialQueue = new SerialWorktreeQueue();
    const bugActionStates = new Map();
    const callbackRecords = [];

    function handleSimulatedCardClick(actionValue) {
      const ackStart = performance.now();
      const existing = bugActionStates.get(actionValue.bugId);

      if (existing) {
        const ackMs = Number((performance.now() - ackStart).toFixed(3));
        const dupResp = {
          toast: {
            type: 'warning',
            content: `${actionValue.bugId} 已处理过（当前状态：${existing}），无需重复点击`,
          },
        };
        const check = validateCardCallbackResponse(dupResp);
        return { ackMs, response: dupResp, valid: check.ok, duplicate: true };
      }

      const targetBug = bugRecords.find((b) => b.bugId === actionValue.bugId);
      let statusLabel = '';
      let toastType = 'info';

      if (actionValue.action === 'approve') {
        bugActionStates.set(actionValue.bugId, 'queued_for_worktree_fix');
        const { position } = serialQueue.enqueue(targetBug);
        statusLabel = `已排入后台串行改码队列（第 ${position} 位），将在独立 worktree 分支修改`;
        toastType = 'success';
      } else {
        bugActionStates.set(actionValue.bugId, 'deferred_by_owner');
        statusLabel = '已标记「暂不修改」，本次跳过代码改动';
        toastType = 'info';
      }

      const updatedStatusCard = {
        schema: '2.0',
        config: { update_multi: true },
        header: {
          template: actionValue.action === 'approve' ? 'green' : 'grey',
          title: {
            tag: 'plain_text',
            content: `📋 审批回执｜${actionValue.bugId}`,
          },
        },
        body: {
          direction: 'vertical',
          elements: [
            {
              tag: 'markdown',
              content: `**${actionValue.bugId}**：${statusLabel}`,
            },
          ],
        },
      };

      const syncResponse = {
        toast: { type: toastType, content: statusLabel },
        card: { type: 'raw', data: updatedStatusCard },
      };

      const respValidation = validateCardCallbackResponse(syncResponse);
      const ackMs = Number((performance.now() - ackStart).toFixed(3));

      return {
        ackMs,
        response: syncResponse,
        valid: respValidation.ok,
        errors: respValidation.errors,
        duplicate: false,
      };
    }

    for (let i = 0; i < bugRecords.length; i += 1) {
      const bug = bugRecords[i];
      let chosenAction = opts.decisions[i] || opts.decisions[0] || 'approve';

      if (!opts.auto && rl) {
        const ans = (
          await rl.question(
            `请为 ${bug.bugId} 选择操作 [1=同意修改 / 2=暂不修改，默认 1]：`
          )
        ).trim();
        chosenAction = ans === '2' ? 'defer' : 'approve';
      }

      const clickResult = handleSimulatedCardClick({
        action: chosenAction,
        bugId: bug.bugId,
        batchId,
      });

      if (!clickResult.valid || clickResult.ackMs >= 3000) {
        throw new Error(
          `${bug.bugId} 按钮回调未满足 3 秒响应契约（耗时 ${clickResult.ackMs} ms）`
        );
      }

      callbackRecords.push({
        bugId: bug.bugId,
        action: chosenAction,
        ackMs: clickResult.ackMs,
        toastContent: clickResult.response.toast.content,
      });

      console.log(
        `  - 点击 [${chosenAction === 'approve' ? '同意修改' : '暂不修改'}] (${bug.bugId}) -> 同步快回耗时 ${clickResult.ackMs} ms (< 3000 ms) ｜ Toast: "${clickResult.response.toast.content}"`
      );
    }

    // 模拟负责人手抖连点第二次按钮，验证回调幂等锁
    const doubleClickProbe = handleSimulatedCardClick({
      action: 'approve',
      bugId: bugRecords[0].bugId,
      batchId,
    });
    console.log(
      `  - 按钮连点防重验证：重复点击 ${bugRecords[0].bugId} -> 同步快回 ${doubleClickProbe.ackMs} ms ｜ 已拦截重复入队 (${doubleClickProbe.response.toast.content})`
    );

    const completedJobs = await serialQueue.waitForIdle();

    // 5. 输出中文演练总结报告
    console.log('\n====================================================================');
    console.log('  [5/5 中文闭环演练报告]');
    console.log('====================================================================');
    console.log(`1. 演练模式：${opts.mode === 'real' ? '本机真 agy 只读实测' : '本地离线 Mock 秒级模拟'}`);
    console.log(
      `2. 收集与规划：共处理 ${bugRecords.length} 条 Bug，拦截重复事件 ${interceptedDuplicates} 次，全部通过规划 JSON Schema 校验`
    );
    console.log(
      `3. 飞书卡片规范：Card JSON 2.0 校验通过（${cardValidation.stats.cardBytes} 字节，无旧版 action 块，全部按钮具备合法 callback behaviors）`
    );
    console.log(
      `4. 3 秒快回与防重：${callbackRecords.length} 次按钮交互同步响应均在 ${Math.max(
        ...callbackRecords.map((r) => r.ackMs)
      )} ms 内返回（远低于飞书 3000 ms 超时线），重复点击已被状态机拦截`
    );
    if (completedJobs.length > 0) {
      console.log(`5. 后台串行 Worktree 队列：共完成 ${completedJobs.length} 个隔离改码演练任务：`);
      for (const job of completedJobs) {
        console.log(
          `   - ${job.bugId} -> 独立分支 ${job.branchName}（目录 ${job.worktreeDir}），主分支零触碰，已封禁 ${job.forbiddenGitBlocked.join(' / ')}`
        );
      }
    } else {
      console.log('5. 后台串行 Worktree 队列：本轮全部选择「暂不修改」，未触发任何分支写操作');
    }
    console.log(
      '6. 下一步：填写 .env 中的 FEISHU_APP_ID / FEISHU_APP_SECRET 前，可先运行 npm test 确认本机环境正常。'
    );
  } finally {
    if (rl) {
      rl.close();
    }
  }
}

main().catch((err) => {
  console.error(`\n演练执行失败：${redactSecrets(err?.message || String(err))}`);
  process.exitCode = 1;
});
