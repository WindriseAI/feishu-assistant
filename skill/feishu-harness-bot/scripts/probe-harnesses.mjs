#!/usr/bin/env node
/**
 * 零依赖跨平台环境与多 Coding CLI Harness 探测脚本。
 *
 * 安全红线：
 * - 严禁读取任何密钥值或凭据文件内容（全程零 readFile 调用）。
 * - 仅检测可执行文件路径、版本号、非交互只读状态、标准配置目录存在性及环境变量是否非空（布尔值）。
 * - 派生子进程前主动剥离 FEISHU_* / LARK_* 等敏感环境变量。
 *
 * 用法：
 *   node scripts/probe-harnesses.mjs             # 输出中文体检表格与建议
 *   node scripts/probe-harnesses.mjs --json      # 输出机器可读 JSON
 *   node scripts/probe-harnesses.mjs --self-test # 运行内置成功/失败路径自检
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const MIN_NODE_MAJOR = 22;

const HARNESS_CATALOG = [
  {
    id: 'agy',
    name: 'Antigravity CLI',
    region: 'international',
    command: 'agy',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: [],
    configDirCandidates: [
      ['.gemini', 'antigravity-cli'],
      ['.gemini', 'antigravity'],
    ],
    loginCommand: 'agy login（或在 Antigravity 桌面客户端登录）',
    installHint: '安装 Antigravity 官方客户端或 CLI 并加入 PATH',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    region: 'international',
    command: 'codex',
    versionArgs: ['--version'],
    statusArgs: ['login', 'status'],
    envVarHints: ['OPENAI_API_KEY'],
    configDirCandidates: [['.codex']],
    loginCommand: 'codex login',
    installHint: 'npm i -g @openai/codex',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    region: 'international',
    command: 'claude',
    versionArgs: ['--version'],
    statusArgs: ['auth', 'status'],
    envVarHints: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
    configDirCandidates: [['.claude']],
    loginCommand: 'claude login',
    installHint: 'npm i -g @anthropic-ai/claude-code',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    region: 'international',
    command: 'gemini',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'],
    configDirCandidates: [],
    configFileCandidates: [
      ['.gemini', 'oauth_creds.json'],
    ],
    loginCommand: 'gemini（按终端引导完成 Google 账号登录）',
    installHint: 'npm i -g @google/gemini-cli',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    region: 'hybrid',
    command: 'opencode',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'DEEPSEEK_API_KEY',
      'DASHSCOPE_API_KEY',
      'ARK_API_KEY',
    ],
    configDirCandidates: [
      ['.local', 'share', 'opencode'],
      ['.config', 'opencode'],
      ['.opencode'],
    ],
    loginCommand: 'opencode auth login',
    installHint: 'brew install opencode 或 npm i -g opencode-ai',
  },
  {
    id: 'arkcli',
    name: '豆包 Coding Plan',
    region: 'cn',
    command: 'arkcli',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: ['ARK_API_KEY', 'VOLCENGINE_API_KEY'],
    configDirCandidates: [
      ['.arkcli'],
      ['.ark'],
      ['.config', 'arkcli'],
    ],
    loginCommand: 'arkcli login（或本地配置 ARK_API_KEY 与 doubao-seed-evolving）',
    installHint: '通过火山方舟官方渠道安装 arkcli 并加入 PATH',
  },
  {
    id: 'qwen',
    name: '通义 Qwen Code',
    region: 'cn',
    command: 'qwen',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY'],
    configDirCandidates: [['.qwen']],
    loginCommand: 'qwen（按引导完成通义 OAuth 登录或配置 DASHSCOPE_API_KEY）',
    installHint: 'npm i -g @qwen-code/qwen-code',
  },
  {
    id: 'kimi',
    name: '月之暗面 Kimi CLI',
    region: 'cn',
    command: 'kimi',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    configDirCandidates: [
      ['.kimi'],
      ['.config', 'kimi'],
    ],
    loginCommand: 'kimi login（或配置 KIMI_API_KEY / MOONSHOT_API_KEY）',
    installHint: 'uv tool install kimi-cli',
  },
  {
    id: 'qoder',
    name: '阿里 Qoder CLI',
    region: 'cn',
    command: 'qoder',
    versionArgs: ['--version'],
    statusArgs: null,
    envVarHints: ['QODER_API_KEY'],
    configDirCandidates: [
      ['.qoder'],
      ['.config', 'qoder'],
    ],
    loginCommand: 'qoder login（或在 Qoder 客户端完成账号登录）',
    installHint: '从 Qoder 官方渠道安装 CLI 并加入 PATH',
  },
];

function buildSanitizedChildEnv(sourceEnv = process.env) {
  const cleanEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (/^(FEISHU|LARK)_/i.test(key)) continue;
    cleanEnv[key] = value;
  }
  return cleanEnv;
}

function parseNodeMajor(versionText) {
  const match = String(versionText || '').match(/v?(\d+)/);
  return match ? Number(match[1]) : 0;
}

function firstNonEmptyLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[0] || '';
}

function defaultRunCommand(command, args, options = {}) {
  const platform = options.platform || process.platform;
  const isWin = platform === 'win32';
  const env = options.env ?? buildSanitizedChildEnv();
  const timeout = options.timeoutMs ?? 5000;

  // Windows 下 .cmd/.bat 必须经由 cmd.exe 执行，但不开启 shell: true，避免 Node 24 DEP0190 弃用警告
  let execBin = command;
  let execArgs = args;
  if (isWin && /\.(cmd|bat)$/i.test(command)) {
    execBin = env.ComSpec || process.env.ComSpec || 'cmd.exe';
    execArgs = ['/d', '/c', command, ...args];
  }

  const result = spawnSync(execBin, execArgs, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });

  if (result.error) {
    return {
      ok: false,
      status: null,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      error: result.error.code || result.error.message,
    };
  }

  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.status === 0 ? '' : `exit_${result.status}`,
  };
}

function defaultResolveExecutable(command, deps) {
  const platform = deps.platform;
  const locator = platform === 'win32' ? 'where.exe' : 'which';
  const res = deps.runCommand(locator, [command], {
    platform,
    timeoutMs: 4000,
    env: buildSanitizedChildEnv(deps.env),
  });
  if (!res.ok) {
    return null;
  }
  const candidates = String(res.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (candidates.length === 0) {
    return null;
  }
  if (platform === 'win32') {
    const preferred = candidates.find((p) => /\.(exe|cmd|bat)$/i.test(p));
    return preferred || candidates[0];
  }
  return candidates[0];
}

function defaultHasNonEmptyDir(dirPath) {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    const entries = fs.readdirSync(dirPath);
    return entries.length > 0;
  } catch {
    return false;
  }
}

function defaultHasValidAuthFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (path.basename(filePath).toLowerCase() === 'oauth_creds.json') {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const hasToken = Boolean(parsed?.access_token || parsed?.refresh_token || parsed?.id_token);
      if (!hasToken) return false;
      if (typeof parsed?.expiry_date === 'number' && parsed.expiry_date > 0 && parsed.expiry_date < Date.now()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function interpretStatusCommandOutput(res) {
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.toLowerCase();
  const negativePattern =
    /(not logged in|logged out|unauthenticated|no credentials|not authenticated|login required|please login|sign in|"loggedin"\s*:\s*false|failed to authenticate|login reached its time limit)/i;
  const positivePattern =
    /(logged in|authenticated|active session|signed in|chatgpt|claude\.ai|api key|oauth|token valid|"loggedin"\s*:\s*true)/i;

  if (negativePattern.test(combined)) {
    return { decided: true, ready: false, reason: 'cli_status_not_logged_in' };
  }
  if (res.ok && positivePattern.test(combined)) {
    return { decided: true, ready: true, reason: 'cli_status_authenticated' };
  }
  if (res.ok && combined.trim().length > 0) {
    return { decided: true, ready: true, reason: 'cli_status_ok' };
  }
  return { decided: false, ready: false, reason: 'cli_status_inconclusive' };
}

function checkHarness(spec, deps) {
  const executablePath = deps.resolveExecutable(spec.command, deps);
  if (!executablePath) {
    return {
      id: spec.id,
      name: spec.name,
      region: spec.region,
      command: spec.command,
      installed: false,
      status: 'not_installed',
      executablePath: null,
      version: null,
      readinessSignal: 'not_installed',
      loginCommand: spec.loginCommand,
      installHint: spec.installHint,
    };
  }

  const versionRes = deps.runCommand(executablePath, spec.versionArgs, {
    platform: deps.platform,
    timeoutMs: 5000,
    env: buildSanitizedChildEnv(deps.env),
  });
  const versionLine =
    firstNonEmptyLine(versionRes.stdout) || firstNonEmptyLine(versionRes.stderr) || null;

  // 1) 若官方提供安全的非交互 auth status 子命令，优先检查（不读取任何密钥文件）
  if (Array.isArray(spec.statusArgs) && spec.statusArgs.length > 0) {
    const statusRes = deps.runCommand(executablePath, spec.statusArgs, {
      platform: deps.platform,
      timeoutMs: 4500,
      env: buildSanitizedChildEnv(deps.env),
    });
    const verdict = interpretStatusCommandOutput(statusRes);
    if (verdict.decided) {
      return {
        id: spec.id,
        name: spec.name,
        region: spec.region,
        command: spec.command,
        installed: true,
        status: verdict.ready ? 'ready' : 'installed_needs_login',
        executablePath,
        version: versionLine,
        readinessSignal: verdict.reason,
        loginCommand: spec.loginCommand,
        installHint: spec.installHint,
      };
    }
  }

  // 2) 检查标准 API 环境变量是否已设置（仅布尔判断，严禁读取/输出值）
  const hasConfiguredEnv = spec.envVarHints.some((varName) => {
    const val = deps.env[varName];
    return typeof val === 'string' && val.trim().length > 0;
  });
  if (hasConfiguredEnv) {
    return {
      id: spec.id,
      name: spec.name,
      region: spec.region,
      command: spec.command,
      installed: true,
      status: 'ready',
      executablePath,
      version: versionLine,
      readinessSignal: 'env_configured',
      loginCommand: spec.loginCommand,
      installHint: spec.installHint,
    };
  }

  // 3) 检查显式认证文件或标准配置目录（Gemini 严禁仅凭 ~/.gemini 目录判就绪）
  const hasValidAuthFile =
    Array.isArray(spec.configFileCandidates) &&
    spec.configFileCandidates.some((segments) => {
      const candidateFile = path.join(deps.homeDir, ...segments);
      const checker = deps.hasValidAuthFile || defaultHasValidAuthFile;
      return checker(candidateFile);
    });
  if (hasValidAuthFile) {
    return {
      id: spec.id,
      name: spec.name,
      region: spec.region,
      command: spec.command,
      installed: true,
      status: 'ready',
      executablePath,
      version: versionLine,
      readinessSignal: 'auth_file_present',
      loginCommand: spec.loginCommand,
      installHint: spec.installHint,
    };
  }

  const hasConfigDir =
    Array.isArray(spec.configDirCandidates) &&
    spec.configDirCandidates.some((segments) => {
      const candidateDir = path.join(deps.homeDir, ...segments);
      return deps.hasNonEmptyDir(candidateDir);
    });
  if (hasConfigDir) {
    return {
      id: spec.id,
      name: spec.name,
      region: spec.region,
      command: spec.command,
      installed: true,
      status: 'ready',
      executablePath,
      version: versionLine,
      readinessSignal: 'config_dir_present',
      loginCommand: spec.loginCommand,
      installHint: spec.installHint,
    };
  }

  return {
    id: spec.id,
    name: spec.name,
    region: spec.region,
    command: spec.command,
    installed: true,
    status: 'installed_needs_login',
    executablePath,
    version: versionLine,
    readinessSignal: 'needs_login',
    loginCommand: spec.loginCommand,
    installHint: spec.installHint,
  };
}

export function runProbe(customDeps = {}) {
  const deps = {
    platform: customDeps.platform ?? process.platform,
    arch: customDeps.arch ?? process.arch,
    nodeVersion: customDeps.nodeVersion ?? process.version,
    nodePath: customDeps.nodePath ?? process.execPath,
    homeDir: customDeps.homeDir ?? os.homedir(),
    env: customDeps.env ?? process.env,
    runCommand: customDeps.runCommand ?? defaultRunCommand,
    resolveExecutable: customDeps.resolveExecutable ?? defaultResolveExecutable,
    hasNonEmptyDir: customDeps.hasNonEmptyDir ?? defaultHasNonEmptyDir,
  };

  const nodeMajor = parseNodeMajor(deps.nodeVersion);
  const nodeMeets = nodeMajor >= MIN_NODE_MAJOR;

  const gitPath = deps.resolveExecutable('git', deps);
  let gitVersion = null;
  if (gitPath) {
    const gitRes = deps.runCommand(gitPath, ['--version'], {
      platform: deps.platform,
      timeoutMs: 4000,
      env: buildSanitizedChildEnv(deps.env),
    });
    gitVersion = firstNonEmptyLine(gitRes.stdout) || firstNonEmptyLine(gitRes.stderr) || null;
  }

  const harnesses = HARNESS_CATALOG.map((spec) => checkHarness(spec, deps));
  const readyHarnesses = harnesses.filter((item) => item.status === 'ready');
  const needsLoginHarnesses = harnesses.filter((item) => item.status === 'installed_needs_login');

  const warnings = [];
  if (!nodeMeets) {
    warnings.push(`当前 Node.js 版本为 ${deps.nodeVersion}，低于推荐最低版本 v${MIN_NODE_MAJOR}，请先升级 Node.js。`);
  }
  if (!gitPath) {
    warnings.push('未检测到 Git：纯飞书聊天不受影响，但启用 /bug 独立分支改码前需要先安装 Git。');
  }
  if (readyHarnesses.length === 0) {
    warnings.push('尚未检测到已就绪的 Coding CLI Harness，请至少安装并登录 1 款后再启动机器人。');
  }

  return {
    schemaVersion: 1,
    probedAt: new Date().toISOString(),
    platform: deps.platform,
    arch: deps.arch,
    runtime: {
      node: {
        installed: Boolean(deps.nodeVersion),
        version: deps.nodeVersion,
        major: nodeMajor,
        minRequiredMajor: MIN_NODE_MAJOR,
        meetsRequirement: nodeMeets,
        executablePath: deps.nodePath,
      },
      git: {
        installed: Boolean(gitPath),
        version: gitVersion,
        executablePath: gitPath,
      },
    },
    harnesses,
    summary: {
      totalChecked: harnesses.length,
      installedCount: harnesses.filter((item) => item.installed).length,
      readyCount: readyHarnesses.length,
      needsLoginCount: needsLoginHarnesses.length,
      recommendedDefault: readyHarnesses[0]?.id ?? null,
      switchPool: readyHarnesses.map((item) => item.id),
      needsLoginIds: needsLoginHarnesses.map((item) => item.id),
      customHarnessSupported: true,
    },
    warnings,
  };
}

function displayWidth(str) {
  let width = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x2e80 ? 2 : 1;
  }
  return width;
}

function padDisplay(str, targetWidth) {
  const text = String(str);
  const gap = Math.max(0, targetWidth - displayWidth(text));
  return text + ' '.repeat(gap);
}

function statusLabel(status) {
  if (status === 'ready') return '已就绪';
  if (status === 'installed_needs_login') return '已装待登录';
  return '未安装';
}

function signalLabel(signal) {
  const map = {
    cli_status_authenticated: 'CLI认证有效',
    cli_status_ok: 'CLI状态正常',
    env_configured: '环境变量已配',
    config_dir_present: '本地配置就绪',
    cli_status_not_logged_in: '未登录',
    needs_login: '未检出登录态',
    not_installed: '-',
  };
  return map[signal] || signal;
}

function formatTable(report) {
  const lines = [];
  lines.push('========================================================================');
  lines.push('  feishu-harness-bot 本机环境与多 Harness 体检报告');
  lines.push('========================================================================');
  lines.push(`运行平台: ${report.platform} (${report.arch})`);
  lines.push(
    `Node.js : ${report.runtime.node.version} [${
      report.runtime.node.meetsRequirement ? '通过 >= 22' : '需升级 >= 22'
    }] (${report.runtime.node.executablePath})`,
  );
  lines.push(
    `Git     : ${
      report.runtime.git.installed
        ? `${report.runtime.git.version || '已安装'} (${report.runtime.git.executablePath})`
        : '未安装（仅影响 /bug 分支改码，不影响直接对话）'
    }`,
  );
  lines.push('');
  lines.push(
    `${padDisplay('引擎ID', 10)} | ${padDisplay('名称', 20)} | ${padDisplay('状态', 10)} | ${padDisplay('就绪依据', 14)} | 版本号`,
  );
  lines.push('-----------+----------------------+------------+----------------+------------------------');
  for (const item of report.harnesses) {
    const idCol = padDisplay(item.id, 10);
    const nameCol = padDisplay(item.name, 20);
    const stCol = padDisplay(statusLabel(item.status), 10);
    const sigCol = padDisplay(signalLabel(item.readinessSignal), 14);
    const verCol = item.version || '-';
    lines.push(`${idCol} | ${nameCol} | ${stCol} | ${sigCol} | ${verCol}`);
    if (item.executablePath) {
      lines.push(`           | 路径: ${item.executablePath}`);
    }
  }
  lines.push('');
  lines.push(`推荐默认引擎 : ${report.summary.recommendedDefault || '暂无（请先登录至少 1 款）'}`);
  lines.push(
    `可注册切换池 : ${
      report.summary.switchPool.length > 0 ? report.summary.switchPool.join(', ') : '无'
    }`,
  );

  const needLogin = report.harnesses.filter((item) => item.status === 'installed_needs_login');
  if (needLogin.length > 0) {
    lines.push('');
    lines.push('已安装但尚未检测到登录态的引擎（请由本人在终端完成登录）：');
    for (const item of needLogin) {
      lines.push(`  - ${item.id} (${item.name}): ${item.loginCommand}`);
    }
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('注意事项：');
    for (const warning of report.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  return lines.join('\n');
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`自检断言失败: ${message}`);
  }
}

function runSelfTest() {
  // 1) 成功路径：Node 22 + Git + 4 个就绪引擎（含 arkcli 豆包 Coding Plan）+ 1 个已装未登录
  const successReport = runProbe({
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.14.0',
    nodePath: '/mock/bin/node',
    homeDir: '/mock/home',
    env: {
      PATH: '/mock/bin',
      DASHSCOPE_API_KEY: 'non-empty-placeholder',
      ARK_API_KEY: 'ark-secret-must-never-leak',
      FEISHU_APP_SECRET: 'must-never-appear-in-output',
    },
    resolveExecutable(cmd) {
      const present = {
        git: '/mock/bin/git',
        agy: '/mock/bin/agy',
        codex: '/mock/bin/codex',
        claude: '/mock/bin/claude',
        arkcli: '/mock/bin/arkcli',
        qwen: '/mock/bin/qwen',
      };
      return present[cmd] || null;
    },
    runCommand(binPath, args) {
      const base = path.basename(binPath);
      if (base === 'git' && args[0] === '--version') {
        return { ok: true, status: 0, stdout: 'git version 2.47.0\n', stderr: '', error: '' };
      }
      if (args[0] === '--version') {
        return { ok: true, status: 0, stdout: `${base} 1.2.3\n`, stderr: '', error: '' };
      }
      if (base === 'codex' && args[0] === 'login' && args[1] === 'status') {
        return { ok: true, status: 0, stdout: 'Logged in using ChatGPT\n', stderr: '', error: '' };
      }
      if (base === 'claude' && args[0] === 'auth' && args[1] === 'status') {
        return { ok: false, status: 1, stdout: '', stderr: 'Not logged in\n', error: 'exit_1' };
      }
      return { ok: false, status: 1, stdout: '', stderr: '', error: 'exit_1' };
    },
    hasNonEmptyDir(dirPath) {
      const normalized = dirPath.replace(/\\/g, '/');
      return normalized.endsWith('/.gemini/antigravity-cli');
    },
  });

  assert(successReport.runtime.node.meetsRequirement === true, '成功路径 Node >= 22 应通过');
  assert(successReport.runtime.git.installed === true, '成功路径 Git 应已安装');
  assert(successReport.summary.totalChecked === 9, '应探测全部 9 家国内外引擎（含 arkcli）');
  assert(successReport.summary.recommendedDefault === 'agy', '成功路径默认引擎应为首个就绪 agy');
  assert(
    JSON.stringify(successReport.summary.switchPool) ===
      JSON.stringify(['agy', 'codex', 'arkcli', 'qwen']),
    `成功路径切换池应为 [agy, codex, arkcli, qwen]，实际为 ${JSON.stringify(successReport.summary.switchPool)}`,
  );
  assert(
    JSON.stringify(successReport.summary.needsLoginIds) === JSON.stringify(['claude']),
    '成功路径 claude 应被识别为 installed_needs_login',
  );
  assert(successReport.warnings.length === 0, '成功路径不应产生警告');

  const serializedSuccess = JSON.stringify(successReport);
  assert(
    !serializedSuccess.includes('non-empty-placeholder') &&
      !serializedSuccess.includes('ark-secret-must-never-leak') &&
      !serializedSuccess.includes('must-never-appear-in-output'),
    '安全校验：输出中严禁包含任何环境变量密钥值',
  );

  // 2) 失败路径：Node 过低 + 无 Git + 无任何已安装 Harness
  const failureReport = runProbe({
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v18.19.0',
    nodePath: 'C:\\mock\\node.exe',
    homeDir: 'C:\\mock\\home',
    env: { PATH: 'C:\\mock' },
    resolveExecutable() {
      return null;
    },
    runCommand() {
      return { ok: false, status: null, stdout: '', stderr: '', error: 'ENOENT' };
    },
    hasNonEmptyDir() {
      return false;
    },
  });

  assert(failureReport.runtime.node.meetsRequirement === false, '失败路径低版本 Node 应被拦截');
  assert(failureReport.runtime.git.installed === false, '失败路径缺失 Git 应被识别');
  assert(failureReport.summary.readyCount === 0, '失败路径 readyCount 应为 0');
  assert(failureReport.summary.recommendedDefault === null, '失败路径默认引擎应为 null');
  assert(failureReport.warnings.length === 3, `失败路径应产生 3 条警告，实际为 ${failureReport.warnings.length}`);

  // 3) 子进程环境脱敏校验
  const cleanEnv = buildSanitizedChildEnv({
    PATH: '/usr/bin',
    FEISHU_APP_SECRET: 'dummy',
    LARK_TOKEN: 'dummy',
    SAFE_VAR: 'ok',
  });
  assert(!('FEISHU_APP_SECRET' in cleanEnv), '子进程环境必须剥离 FEISHU_*');
  assert(!('LARK_TOKEN' in cleanEnv), '子进程环境必须剥离 LARK_*');
  assert(cleanEnv.SAFE_VAR === 'ok', '子进程环境应保留普通变量');

  // 4) 文本表格渲染不抛错
  const rendered = formatTable(successReport);
  assert(rendered.includes('推荐默认引擎 : agy'), '中文表格应包含推荐默认引擎');
  assert(rendered.includes('arkcli'), '中文表格应包含火山方舟豆包 Coding Plan (arkcli)');

  console.log('SELF-TEST PASSED: 成功路径（含 arkcli）、失败路径、环境剥离与零密钥泄漏检查全部通过。');
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('用法: node scripts/probe-harnesses.mjs [--json] [--self-test]');
    process.exit(0);
  }
  if (args.has('--self-test')) {
    try {
      runSelfTest();
      process.exit(0);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }

  const report = runProbe();
  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTable(report));
  }
}

main();
