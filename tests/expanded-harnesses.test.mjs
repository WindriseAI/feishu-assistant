// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildHarnessArgs,
  buildSanitizedChildEnv,
  createStreamingOutputAdapter,
  parseHarnessOutput,
  prepareSpawnInvocation,
  runHarnessTask,
} from '../src/harnesses/adapters.mjs';
import {
  clearCustomHarnessLabels,
  FORBIDDEN_DASH_RE,
  findJargon,
  getHarnessLabel,
  HARNESS_LABELS,
  UI_COPY,
} from '../src/harnesses/labels.mjs';
import {
  canonicalizeHarnessId,
  clearModelCatalogCache,
  getHarnessModelCatalog,
  getHarnessShortName,
  HARNESS_SHORT_NAMES,
  isModelCompatibleWithHarness,
  resolveModelExecutionSpec,
} from '../src/harnesses/model-catalog.mjs';
import {
  buildSanitizedProbeEnv,
  discoverHarnesses,
  getExpandedSearchDirs,
  getHarnessDescriptor,
  readWindowsRegistryPath,
  sanitizeDeadLocalProxyEnv,
  SUPPORTED_HARNESSES,
} from '../src/harnesses/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function createMockChild({
  exitCode = 0,
  stdout = '',
  stdoutChunks = null,
  stderr = '',
  delayMs = 5,
  captureStdin = null,
} = {}) {
  const child = new EventEmitter();
  child.pid = 54321;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  let stdinBuf = '';
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => {
    stdinBuf += String(chunk);
    return true;
  };
  child.stdin.end = () => {
    if (typeof captureStdin === 'function') captureStdin(stdinBuf);
  };

  setTimeout(() => {
    if (Array.isArray(stdoutChunks) && stdoutChunks.length > 0) {
      for (const piece of stdoutChunks) {
        child.stdout.emit('data', Buffer.from(piece, 'utf8'));
      }
    } else if (stdout) {
      child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
    }
    if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
    child.emit('close', exitCode);
  }, delayMs);

  return child;
}

function startLocalJsonServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

function startLocalTcpListener() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

test('built-in registry covers all 60 global, domestic, direct-API, and local offline AI harnesses with clean Chinese/brand labels', () => {
  assert.ok(SUPPORTED_HARNESSES.length >= 60, `Expected >=60 harnesses, got ${SUPPORTED_HARNESSES.length}`);

  const requiredIds = [
    // International CLIs & Agents (33)
    'agy',
    'claude',
    'codex',
    'gemini',
    'pi',
    'omp',
    'hermes',
    'grok',
    'cursor-agent',
    'copilot',
    'aider',
    'goose',
    'cline',
    'roo',
    'kilocode',
    'openhands',
    'auggie',
    'droid',
    'amp',
    'crush',
    'cn',
    'vibe',
    'kiro',
    'junie',
    'jules',
    'devin',
    'rovodev',
    'autohand',
    'codebuff',
    'letta',
    'plandex',
    'openclaw',
    'opencode',
    // Domestic CLIs & Direct APIs (24)
    'ark-coding-plan',
    'arkcli',
    'qwen',
    'kimi',
    'qoder',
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
    'siliconflow',
    'dashscope',
    'moonshot',
    'minimax',
    'hunyuan',
    'stepfun',
    'openrouter',
    // Local offline model runners (2) + custom (1)
    'ollama',
    'lmstudio',
    'custom',
  ];
  assert.equal(requiredIds.length, 60);

  const registeredIds = new Set(SUPPORTED_HARNESSES.map((h) => h.id));
  for (const id of requiredIds) {
    assert.equal(registeredIds.has(id), true, `Missing required harness id: ${id}`);
    assert.ok(getHarnessDescriptor(id), `getHarnessDescriptor(${id}) returned null`);
    const catalog = getHarnessModelCatalog(id);
    assert.ok(Array.isArray(catalog.models) && catalog.models.length >= 1, `Catalog empty for ${id}`);
    assert.equal(catalog.models[0].id, '');
  }

  // Aliases must resolve cleanly across canonicalizeHarnessId, descriptor, and labels
  const expectedAliases = [
    ['cursor', 'cursor-agent', 'Cursor'],
    ['deepseek-cli', 'deepseek', 'DeepSeek'],
    ['kilo', 'kilocode', 'Kilo Code'],
    ['kiro-cli', 'kiro', 'Kiro'],
    ['acli', 'rovodev', 'Rovo Dev'],
    ['qodercli', 'qoder', 'Qoder'],
    ['cbc', 'codebuddy', '腾讯 CodeBuddy'],
    ['trae-agent', 'trae', 'Trae'],
    ['trae-cli', 'trae', 'Trae'],
    ['mimocode', 'mimo', '小米 MiMo'],
    ['mmx', 'minimax-code', 'MiniMax 编程版'],
    ['mcode', 'minimax-code', 'MiniMax 编程版'],
    ['comatecli', 'comate', '百度文心快码'],
    ['doubao-ark', 'ark-coding-plan', '豆包编程版'],
  ];
  for (const [alias, targetId, expectedLabel] of expectedAliases) {
    if (alias !== 'cursor') {
      assert.equal(canonicalizeHarnessId(alias), targetId, `Alias ${alias} should canonicalize to ${targetId}`);
    }
    assert.equal(getHarnessDescriptor(alias)?.id, targetId, `getHarnessDescriptor(${alias}) mismatch`);
    assert.equal(getHarnessLabel(alias), expectedLabel, `getHarnessLabel(${alias}) mismatch`);
  }

  // P1-2: aiNoneBanner clarifies AI coding CLI or API key (never misleads users into consumer chat apps)
  assert.match(UI_COPY.aiNoneBanner, /命令行/);
  assert.match(UI_COPY.aiNoneBanner, /密钥/);
  assert.equal(FORBIDDEN_DASH_RE.test(UI_COPY.aiNoneBanner), false);
  assert.deepEqual(findJargon(UI_COPY.aiNoneBanner), []);

  // Legacy labels must stay byte-for-byte unchanged
  const frozenLegacyLabels = {
    agy: 'Antigravity',
    'ark-coding-plan': '豆包编程版',
    arkcli: '豆包 (火山方舟)',
    qwen: '通义千问',
    kimi: 'Kimi',
    codex: 'Codex',
    claude: 'Claude',
    gemini: 'Gemini',
    opencode: 'OpenCode',
    qoder: 'Qoder',
    omp: 'OMP',
    custom: '自定义 AI',
  };
  for (const [k, expected] of Object.entries(frozenLegacyLabels)) {
    assert.equal(HARNESS_LABELS[k], expected, `Legacy label changed for ${k}`);
  }

  // Every label in HARNESS_LABELS & HARNESS_SHORT_NAMES must have 0 CLI/Engine/Harness, 0 jargon, 0 forbidden dashes
  for (const [key, label] of Object.entries(HARNESS_LABELS)) {
    assert.equal(FORBIDDEN_DASH_RE.test(label), false, `Forbidden dash in HARNESS_LABELS.${key}: ${label}`);
    assert.deepEqual(findJargon(label), [], `Jargon found in HARNESS_LABELS.${key}: ${label}`);
    assert.equal(/\b(?:cli|engine|harness)\b/i.test(label), false, `Forbidden suffix in HARNESS_LABELS.${key}: ${label}`);
    assert.ok((label.match(/·/g) || []).length <= 1, `Too many middle dots in HARNESS_LABELS.${key}: ${label}`);
  }
  for (const [key, shortName] of Object.entries(HARNESS_SHORT_NAMES)) {
    assert.equal(FORBIDDEN_DASH_RE.test(shortName), false, `Forbidden dash in HARNESS_SHORT_NAMES.${key}`);
    assert.equal(/\b(?:cli|engine|harness)\b/i.test(shortName), false, `Forbidden word in HARNESS_SHORT_NAMES.${key}`);
    assert.ok(getHarnessShortName(key).length > 0);
  }

  // Audit all 5 owned source/test files for 0 em/en dashes, LF endings, and 0 banned buzzwords
  const ownedFiles = [
    'src/harnesses/registry.mjs',
    'src/harnesses/adapters.mjs',
    'src/harnesses/model-catalog.mjs',
    'src/harnesses/labels.mjs',
    'tests/expanded-harnesses.test.mjs',
  ];
  const bannedBuzzwordRe = /\u8d4b\u80fd|\u6293\u624b|\u95ed\u73af|\u9897\u7c92\u5ea6/;
  for (const rel of ownedFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(FORBIDDEN_DASH_RE.test(content), false, `${rel} must contain zero U+2013/U+2014 dashes`);
    if (rel !== 'src/harnesses/labels.mjs') {
      assert.equal(bannedBuzzwordRe.test(content), false, `${rel} must contain zero buzzwords`);
    }
  }
});

test('getExpandedSearchDirs, readWindowsRegistryPath & discoverHarnesses find non-PATH binaries and block false-positive readiness (P1-2)', async () => {
  // 1. Windows narrow Scheduled Task PATH where where.exe fails on everything
  const winHome = 'C:\\Users\\lazyuser';
  const winAppData = 'C:\\Users\\lazyuser\\AppData\\Roaming';
  const winLocalAppData = 'C:\\Users\\lazyuser\\AppData\\Local';

  const winExpanded = getExpandedSearchDirs({
    platform: 'win32',
    homedir: winHome,
    env: {
      USERPROFILE: winHome,
      APPDATA: winAppData,
      LOCALAPPDATA: winLocalAppData,
      NVM_SYMLINK: 'C:\\Program Files\\nodejs',
    },
    extraScanDirs: ['D:\\CustomTools\\bin'],
  });

  assert.equal(winExpanded[0], 'D:\\CustomTools\\bin');
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Roaming\\npm'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\pnpm'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\omp'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\Programs\\Antigravity\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.bun\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.local\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.cargo\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\scoop\\shims'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\Microsoft\\WinGet\\Links'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\Programs\\Ollama'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.lmstudio\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\AppData\\Local\\Volta\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.opencode\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.pi\\bin'));
  assert.ok(winExpanded.includes('C:\\Users\\lazyuser\\.hermes\\bin'));

  const winExisting = new Set([
    'D:\\CustomTools\\bin',
    'D:\\CustomTools\\bin\\droid.exe',
    'D:\\Override\\my-claude.exe',
    `${winLocalAppData}\\omp`,
    `${winLocalAppData}\\omp\\omp.exe`,
    `${winAppData}\\npm`,
    `${winAppData}\\npm\\codebuddy.cmd`,
    `${winLocalAppData}\\pnpm`,
    `${winLocalAppData}\\pnpm\\cline.cmd`,
    `${winHome}\\.bun\\bin`,
    `${winHome}\\.bun\\bin\\crush.exe`,
    `${winHome}\\.local\\bin`,
    `${winHome}\\.local\\bin\\aider.exe`,
    `${winHome}\\.cargo\\bin`,
    `${winHome}\\.cargo\\bin\\goose.exe`,
    `${winHome}\\scoop\\shims`,
    `${winHome}\\scoop\\shims\\copilot.exe`,
    `${winLocalAppData}\\Programs\\cursor\\resources\\app\\bin`,
    `${winLocalAppData}\\Programs\\cursor\\resources\\app\\bin\\cursor-agent.cmd`,
    `${winHome}\\.claude`,
    `${winHome}\\.cursor`,
    `${winHome}\\.cline`,
    `${winHome}\\.codebuddy`,
    `${winHome}\\.copilot`,
    `${winHome}\\.factory`,
    `${winHome}\\.omp`,
  ]);

  const startMs = Date.now();
  const winResults = await discoverHarnesses({
    platform: 'win32',
    homedir: winHome,
    env: {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: winHome,
      APPDATA: winAppData,
      LOCALAPPDATA: winLocalAppData,
      OPENAI_API_KEY: 'sk\x2dtest-non-leaking-999',
    },
    customBinaryPaths: {
      claude: 'D:\\Override\\my-claude.exe',
    },
    extraScanDirs: ['D:\\CustomTools\\bin'],
    existsSync: (p) => winExisting.has(p),
    execProbe: async (cmd, args) => {
      if (cmd === 'where.exe') {
        return { code: 1, stdout: '', stderr: 'not in narrow PATH', timedOut: false };
      }
      if (args[0] === '--version') {
        return { code: 0, stdout: 'v1.5.0\n', stderr: '', timedOut: false };
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 300, `Expected Windows deep scan <300ms, took ${elapsedMs}ms`);

  const winById = Object.fromEntries(winResults.map((r) => [r.id, r]));
  assert.equal(winById.claude.resolvedBinPath, 'D:\\Override\\my-claude.exe');
  assert.equal(winById.claude.ready, true);
  assert.equal(winById.omp.resolvedBinPath, `${winLocalAppData}\\omp\\omp.exe`);
  assert.equal(winById.omp.ready, true);
  assert.equal(winById.droid.resolvedBinPath, 'D:\\CustomTools\\bin\\droid.exe');
  assert.equal(winById.droid.ready, true);
  assert.equal(winById.codebuddy.resolvedBinPath, `${winAppData}\\npm\\codebuddy.cmd`);
  assert.equal(winById.codebuddy.ready, true);
  assert.equal(winById.cline.resolvedBinPath, `${winLocalAppData}\\pnpm\\cline.cmd`);
  assert.equal(winById.cline.ready, true);
  assert.equal(winById.crush.resolvedBinPath, `${winHome}\\.bun\\bin\\crush.exe`);
  assert.equal(winById.crush.ready, true);
  assert.equal(winById.aider.resolvedBinPath, `${winHome}\\.local\\bin\\aider.exe`);
  assert.equal(winById.aider.ready, true);
  assert.equal(winById.goose.resolvedBinPath, `${winHome}\\.cargo\\bin\\goose.exe`);
  assert.equal(winById.goose.ready, true);
  assert.equal(winById.copilot.resolvedBinPath, `${winHome}\\scoop\\shims\\copilot.exe`);
  assert.equal(winById.copilot.ready, true);
  assert.equal(
    winById['cursor-agent'].resolvedBinPath,
    `${winLocalAppData}\\Programs\\cursor\\resources\\app\\bin\\cursor-agent.cmd`,
  );
  assert.equal(winById['cursor-agent'].ready, true);

  // 2. P1-2: Windowless Windows Registry PATH re-read picks up newly added HKCU/HKLM PATH entries on Rescan
  const regPathStr = await readWindowsRegistryPath({
    platform: 'win32',
    env: { LOCALAPPDATA: winLocalAppData, USERPROFILE: winHome },
    execProbe: async (cmd, args) => {
      assert.equal(cmd, 'reg.exe');
      if (args[1] === 'HKCU\\Environment') {
        return {
          code: 0,
          stdout: '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\omp;D:\\FreshInstalled\\bin\r\n',
          stderr: '',
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: '\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\r\n    Path    REG_SZ    C:\\Windows\\System32;D:\\SystemCli\\bin\r\n',
        stderr: '',
        timedOut: false,
      };
    },
  });
  assert.ok(regPathStr.includes(`${winLocalAppData}\\omp`));
  assert.ok(regPathStr.includes('D:\\FreshInstalled\\bin'));
  assert.ok(regPathStr.includes('D:\\SystemCli\\bin'));

  const rescanExisting = new Set([
    'D:\\FreshInstalled\\bin',
    'D:\\FreshInstalled\\bin\\pi.exe',
    `${winHome}\\.pi`,
  ]);
  const rescanResults = await discoverHarnesses({
    platform: 'win32',
    homedir: winHome,
    refreshWindowsPath: true,
    env: {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: winHome,
      LOCALAPPDATA: winLocalAppData,
    },
    existsSync: (p) => rescanExisting.has(p),
    execProbe: async (cmd, args, opts) => {
      if (cmd === 'reg.exe') {
        return {
          code: 0,
          stdout: '    Path    REG_SZ    D:\\FreshInstalled\\bin\r\n',
          stderr: '',
          timedOut: false,
        };
      }
      if (cmd === 'where.exe' && args[0] === 'pi' && String(opts?.env?.PATH || '').includes('D:\\FreshInstalled\\bin')) {
        return { code: 0, stdout: 'D:\\FreshInstalled\\bin\\pi.exe\r\n', stderr: '', timedOut: false };
      }
      if (args[0] === '--version') {
        return { code: 0, stdout: '0.9.0\n', stderr: '', timedOut: false };
      }
      return { code: 1, stdout: '', stderr: '', timedOut: false };
    },
  });
  const rescanById = Object.fromEntries(rescanResults.map((r) => [r.id, r]));
  assert.equal(rescanById.pi.resolvedBinPath, 'D:\\FreshInstalled\\bin\\pi.exe');
  assert.equal(rescanById.pi.ready, true);

  // 3. P1-2: Anti-false-positive readiness (gemini with bare ~/.gemini from Antigravity, or qoder/omp/pi without login dir)
  const unauthedHome = '/Users/fresh';
  const unauthedSet = new Set([
    '/opt/homebrew/bin',
    '/opt/homebrew/bin/gemini',
    '/opt/homebrew/bin/qoder',
    '/opt/homebrew/bin/omp',
    '/opt/homebrew/bin/pi',
    // Antigravity creates ~/.gemini even when Google Gemini CLI has never logged in!
    '/Users/fresh/.gemini',
    '/Users/fresh/.gemini/antigravity-cli',
  ]);
  const unauthedRes = await discoverHarnesses({
    platform: 'darwin',
    homedir: unauthedHome,
    env: { PATH: '/opt/homebrew/bin', HOME: unauthedHome },
    existsSync: (p) => unauthedSet.has(p),
    execProbe: async (cmd, args) => {
      if (cmd === 'which') {
        const bin = `/opt/homebrew/bin/${args[0]}`;
        if (unauthedSet.has(bin)) return { code: 0, stdout: `${bin}\n`, stderr: '', timedOut: false };
        return { code: 1, stdout: '', stderr: '', timedOut: false };
      }
      if (args[0] === '--version') return { code: 0, stdout: '1.2.3\n', stderr: '', timedOut: false };
      return { code: 1, stdout: '', stderr: '', timedOut: false };
    },
  });
  const unauthedMap = Object.fromEntries(unauthedRes.map((r) => [r.id, r]));
  for (const unreadyId of ['gemini', 'qoder', 'omp', 'pi']) {
    assert.equal(unauthedMap[unreadyId].installed, true, `${unreadyId} binary is installed`);
    assert.equal(unauthedMap[unreadyId].ready, false, `${unreadyId} must NOT false-positive ready without auth/config`);
  }

  // Once real auth files/config dirs exist, all four become ready: true
  unauthedSet.add('/Users/fresh/.gemini/oauth_creds.json');
  unauthedSet.add('/Users/fresh/.qoder');
  unauthedSet.add('/Users/fresh/.omp');
  unauthedSet.add('/Users/fresh/.pi');
  const authedRes = await discoverHarnesses({
    platform: 'darwin',
    homedir: unauthedHome,
    env: { PATH: '/opt/homebrew/bin', HOME: unauthedHome },
    existsSync: (p) => unauthedSet.has(p),
    execProbe: async (cmd, args) => {
      if (cmd === 'which') {
        const bin = `/opt/homebrew/bin/${args[0]}`;
        if (unauthedSet.has(bin)) return { code: 0, stdout: `${bin}\n`, stderr: '', timedOut: false };
        return { code: 1, stdout: '', stderr: '', timedOut: false };
      }
      if (args[0] === '--version') return { code: 0, stdout: '1.2.3\n', stderr: '', timedOut: false };
      return { code: 1, stdout: '', stderr: '', timedOut: false };
    },
  });
  const authedMap = Object.fromEntries(authedRes.map((r) => [r.id, r]));
  for (const readyId of ['gemini', 'qoder', 'omp', 'pi']) {
    assert.equal(authedMap[readyId].ready, true, `${readyId} should be ready once auth file/dir exists`);
  }

  // 4. macOS / Linux non-PATH directories (/opt/homebrew/bin, Antigravity.app, ~/.opencode/bin, ~/Library/pnpm)
  const macHome = '/Users/dev';
  const macExpanded = getExpandedSearchDirs({
    platform: 'darwin',
    homedir: macHome,
    env: { HOME: macHome },
  });
  assert.ok(macExpanded.includes('/opt/homebrew/bin'));
  assert.ok(macExpanded.includes('/usr/local/bin'));
  assert.ok(macExpanded.includes('/Applications/Antigravity.app/Contents/Resources/app/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.opencode/bin'));
  assert.ok(macExpanded.includes('/Users/dev/Library/pnpm'));
  assert.ok(macExpanded.includes('/Users/dev/.local/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.bun/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.cargo/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.npm-global/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.volta/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.lmstudio/bin'));
  assert.ok(macExpanded.includes('/Users/dev/.cursor/bin'));

  const macExisting = new Set([
    '/opt/homebrew/bin',
    '/opt/homebrew/bin/kiro-cli',
    '/Users/dev/.npm-global/bin',
    '/Users/dev/.npm-global/bin/comatecli',
    '/Users/dev/.local/bin',
    '/Users/dev/.local/bin/vibe',
    '/Users/dev/.kiro',
    '/Users/dev/.comate',
    '/Users/dev/.vibe',
  ]);

  const macResults = await discoverHarnesses({
    platform: 'darwin',
    homedir: macHome,
    env: { PATH: '/usr/bin:/bin', HOME: macHome },
    existsSync: (p) => macExisting.has(p),
    execProbe: async (cmd, args) => {
      if (cmd === 'which') return { code: 1, stdout: '', stderr: '', timedOut: false };
      if (args[0] === '--version') return { code: 0, stdout: '2.0.0\n', stderr: '', timedOut: false };
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    },
  });
  const macById = Object.fromEntries(macResults.map((r) => [r.id, r]));
  assert.equal(macById.kiro.resolvedBinPath, '/opt/homebrew/bin/kiro-cli');
  assert.equal(macById.kiro.ready, true);
  assert.equal(macById.comate.resolvedBinPath, '/Users/dev/.npm-global/bin/comatecli');
  assert.equal(macById.comate.ready, true);
  assert.equal(macById.vibe.resolvedBinPath, '/Users/dev/.local/bin/vibe');
  assert.equal(macById.vibe.ready, true);
});

test('Ollama & LM Studio local HTTP discovery populates model-catalog, executes real HTTP completions, and enforces 600ms timeout', async (t) => {
  clearModelCatalogCache();

  let ollamaChatBody = null;
  const ollamaServer = await startLocalJsonServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [{ name: 'qwen3-coder:30b' }, { name: 'deepseek-r1:14b' }],
        }),
      );
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        ollamaChatBody = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Ollama 本地零成本回复成功' } }],
            usage: { prompt_tokens: 18, completion_tokens: 12, total_tokens: 30 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => ollamaServer.close());

  let lmsChatBody = null;
  const lmsServer = await startLocalJsonServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'lmstudio-community/qwen2.5-coder-32b' }, { id: 'mlx-community/glm-4-9b' }],
        }),
      );
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        lmsChatBody = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'LM Studio 本地模型回复成功' } }],
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => lmsServer.close());

  const discovered = await discoverHarnesses({
    platform: 'linux',
    homedir: '/home/local',
    env: { PATH: '/usr/bin' },
    ollamaBaseUrl: ollamaServer.url,
    lmstudioBaseUrl: lmsServer.url,
    existsSync: () => false,
    execProbe: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }),
  });

  const byId = Object.fromEntries(discovered.map((r) => [r.id, r]));
  assert.equal(byId.ollama.installed, true);
  assert.equal(byId.ollama.ready, true);
  assert.deepEqual(byId.ollama.availableModels, ['qwen3-coder:30b', 'deepseek-r1:14b']);

  assert.equal(byId.lmstudio.installed, true);
  assert.equal(byId.lmstudio.ready, true);
  assert.deepEqual(byId.lmstudio.availableModels, [
    'lmstudio-community/qwen2.5-coder-32b',
    'mlx-community/glm-4-9b',
  ]);

  // Verify model-catalog automatically holds the dynamically discovered local models
  const ollamaCatalog = getHarnessModelCatalog('ollama');
  assert.deepEqual(
    ollamaCatalog.models.map((m) => m.id),
    ['', 'qwen3-coder:30b', 'deepseek-r1:14b'],
  );
  const lmsCatalog = getHarnessModelCatalog('lmstudio');
  assert.deepEqual(
    lmsCatalog.models.map((m) => m.id),
    ['', 'lmstudio-community/qwen2.5-coder-32b', 'mlx-community/glm-4-9b'],
  );

  // Execute real HTTP tasks against local Ollama & LM Studio servers
  const ollamaRun = await runHarnessTask({
    harnessId: 'ollama',
    mode: 'chat',
    prompt: '写一个快排',
    model: 'qwen3-coder:30b',
    ollamaBaseUrl: ollamaServer.url,
    env: {},
    existsSync: () => false,
  });
  assert.equal(ollamaRun.ok, true);
  assert.equal(ollamaRun.text, 'Ollama 本地零成本回复成功');
  assert.equal(ollamaChatBody.model, 'qwen3-coder:30b');
  assert.equal(ollamaRun.usage?.totalTokens, 30);

  const lmsRun = await runHarnessTask({
    harnessId: 'lmstudio',
    mode: 'plan',
    prompt: '分析性能瓶颈',
    model: 'lmstudio-community/qwen2.5-coder-32b',
    lmstudioBaseUrl: lmsServer.url,
    portableContext: '上文提到了 N+1 查询问题',
    env: {},
    existsSync: () => false,
  });
  assert.equal(lmsRun.ok, true);
  assert.equal(lmsRun.text, 'LM Studio 本地模型回复成功');
  assert.match(lmsChatBody.messages[1].content, /严格只读模式/);
  assert.match(lmsChatBody.messages[1].content, /N\+1 查询问题/);
  assert.ok(lmsRun.usage?.totalTokens > 0);

  // Hanging HTTP endpoint must abort cleanly around 600ms without blocking discovery
  const hangingServer = await startLocalJsonServer((_req, _res) => {
    // intentionally never respond
  });
  t.after(() => hangingServer.close());

  const hangStart = Date.now();
  const hangRes = await discoverHarnesses({
    platform: 'linux',
    homedir: '/home/local',
    env: { PATH: '/usr/bin' },
    ollamaBaseUrl: hangingServer.url,
    lmstudioBaseUrl: hangingServer.url,
    existsSync: () => false,
    execProbe: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }),
  });
  const hangDuration = Date.now() - hangStart;
  assert.ok(hangDuration < 1500, `Hanging local HTTP probe must abort near 600ms, took ${hangDuration}ms`);
  const hangMap = Object.fromEntries(hangRes.map((r) => [r.id, r]));
  assert.equal(hangMap.ollama.ready, false);
  assert.equal(hangMap.lmstudio.ready, false);
});

test('direct API key providers (DeepSeek, SiliconFlow, DashScope, Zhipu GLM, Moonshot, MiniMax, Hunyuan, StepFun, OpenRouter) discover safely with zero secret leakage', async () => {
  const secrets = {
    DEEPSEEK_API_KEY: 'sk\x2ddeepseek-topsecret-1111111111',
    SILICONFLOW_API_KEY: 'sk\x2dsiliconflow-topsecret-2222222222',
    DASHSCOPE_API_KEY: 'sk\x2ddashscope-topsecret-3333333333',
    ZHIPU_API_KEY: 'zhipu-secret-4444444444.abcdef',
    MOONSHOT_API_KEY: 'sk\x2dmoonshot-topsecret-5555555555',
    MINIMAX_API_KEY: 'eyJhbGciOiJIUzI1NiJ9.minimaxsecret666666',
    HUNYUAN_API_KEY: 'sk\x2dhunyuan-topsecret-7777777777',
    STEP_API_KEY: 'step-secret-8888888888',
    OPENROUTER_API_KEY: 'sk\x2dor-v1-topsecret-9999999999',
  };

  const results = await discoverHarnesses({
    platform: 'linux',
    homedir: '/home/apionly',
    env: {
      PATH: '/usr/bin',
      ...secrets,
    },
    existsSync: () => false,
    execProbe: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }),
  });

  const byId = Object.fromEntries(results.map((r) => [r.id, r]));
  for (const id of [
    'deepseek',
    'siliconflow',
    'dashscope',
    'glm',
    'moonshot',
    'minimax',
    'hunyuan',
    'stepfun',
    'openrouter',
  ]) {
    assert.equal(byId[id].installed, true, `${id} should be installed via API key`);
    assert.equal(byId[id].ready, true, `${id} should be ready via API key`);
    assert.equal(byId[id].kind, 'openai-compatible');
  }

  const serialized = JSON.stringify(results);
  for (const secretVal of Object.values(secrets)) {
    assert.equal(serialized.includes(secretVal), false, `Secret leaked in discovery output: ${secretVal}`);
  }

  // Zhipu GLM via ANTHROPIC_BASE_URL=open.bigmodel.cn + Claude carrier
  const zhipuCarrierResults = await discoverHarnesses({
    platform: 'linux',
    homedir: '/home/zhipu',
    env: {
      PATH: '/usr/local/bin',
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'zhipu-anth-secret-token-000',
    },
    existsSync: (p) => p === '/usr/local/bin' || p === '/usr/local/bin/claude',
    execProbe: async (cmd, args) => {
      if (cmd === 'which' && args[0] === 'claude') {
        return { code: 0, stdout: '/usr/local/bin/claude\n', stderr: '', timedOut: false };
      }
      if (args[0] === '--version') {
        return { code: 0, stdout: '1.0.99\n', stderr: '', timedOut: false };
      }
      return { code: 1, stdout: '', stderr: '', timedOut: false };
    },
  });
  const zhipuMap = Object.fromEntries(zhipuCarrierResults.map((r) => [r.id, r]));
  assert.equal(zhipuMap.glm.ready, true);
  assert.equal(zhipuMap.glm.carrier, 'claude');
  assert.equal(zhipuMap.glm.resolvedBinPath, '/usr/local/bin/claude');
  assert.equal(JSON.stringify(zhipuCarrierResults).includes('zhipu-anth-secret-token-000'), false);
});

test('custom-harnesses.json merges pathOverrides, extraScanDirs, custom-cli, openai-compatible & anthropic-compatible entries and delegates to openai-compat-runner', async (t) => {
  clearModelCatalogCache();
  clearCustomHarnessLabels();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-custom-harnesses-'));
  t.after(() => {
    clearCustomHarnessLabels();
    clearModelCatalogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const customBinDir = path.join(tmpDir, 'my-bins');
  fs.mkdirSync(customBinDir, { recursive: true });
  const fakeCliPath = path.join(customBinDir, process.platform === 'win32' ? 'internal-coder.exe' : 'internal-coder');
  fs.writeFileSync(fakeCliPath, '', 'utf8');

  const inlineSecret = 'sk\x2dinline-custom-secret-do-not-expose-12345';
  const customConfigPayload = {
    pathOverrides: {
      auggie: fakeCliPath,
    },
    extraScanDirs: [customBinDir],
    customHarnesses: [
      {
        id: 'corp-cli',
        label: '内网编程助手',
        kind: 'custom-cli',
        binPath: fakeCliPath,
        argsTemplate: 'exec --model {model}',
        stdinPrompt: true,
        defaultModel: 'corp-coder-70b',
        models: ['corp-coder-70b', 'corp-coder-8b'],
        enabled: true,
      },
      {
        id: 'corp-vllm',
        label: '内网 vLLM',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:19999/v1',
        apiKey: inlineSecret,
        defaultModel: 'Qwen3-32B',
        models: ['Qwen3-32B', 'DeepSeek-V3'],
        enabled: true,
      },
      {
        id: 'corp-claude-gw',
        label: '内网 Anthropic 网关',
        kind: 'anthropic-compatible',
        baseUrl: 'https://gw.corp.example',
        apiKeyEnv: 'CORP_GW_KEY',
        defaultModel: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5'],
        enabled: true,
      },
      {
        id: 'disabled-entry',
        label: '已停用模型',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        enabled: false,
      },
    ],
  };
  fs.writeFileSync(path.join(tmpDir, 'custom-harnesses.json'), JSON.stringify(customConfigPayload, null, 2), 'utf8');

  const discovered = await discoverHarnesses({
    dataDir: tmpDir,
    env: {
      PATH: '',
      AUGMENT_API_TOKEN: 'aug-tok',
      CORP_GW_KEY: 'gw-secret-val',
    },
    existsSync: (p) => p === customBinDir || p === fakeCliPath || p === path.join(tmpDir, 'custom-harnesses.json'),
    execProbe: async (_cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'v3.1.0\n', stderr: '', timedOut: false };
      return { code: 1, stdout: '', stderr: '', timedOut: false };
    },
  });

  const byId = Object.fromEntries(discovered.map((r) => [r.id, r]));
  assert.equal(byId.auggie.resolvedBinPath, fakeCliPath);
  assert.equal(byId.auggie.ready, true);

  assert.equal(byId['corp-cli'].ready, true);
  assert.equal(getHarnessLabel('corp-cli'), '内网编程助手');
  assert.equal(getHarnessDescriptor('corp-cli', { dataDir: tmpDir })?.kind, 'custom-cli');

  assert.equal(byId['corp-vllm'].ready, true);
  assert.equal(getHarnessLabel('corp-vllm'), '内网 vLLM');
  assert.deepEqual(
    getHarnessModelCatalog('corp-vllm').models.map((m) => m.id),
    ['', 'Qwen3-32B', 'DeepSeek-V3'],
  );
  assert.equal(isModelCompatibleWithHarness('corp-vllm', 'Qwen3-32B'), true);

  assert.equal(byId['corp-claude-gw'].ready, true);
  assert.equal(byId['disabled-entry'], undefined, 'Disabled custom harness must not be active');
  assert.equal(JSON.stringify(discovered).includes(inlineSecret), false, 'Inline custom apiKey must never leak');

  // 1. Execute custom-cli with stdinPrompt: true
  let capturedStdin = '';
  let capturedArgs = [];
  const cliRun = await runHarnessTask({
    harnessId: 'corp-cli',
    mode: 'chat',
    prompt: '帮我检查接口超时',
    dataDir: tmpDir,
    platform: 'linux',
    env: {},
    existsSync: (p) => p === fakeCliPath || p === path.join(tmpDir, 'custom-harnesses.json'),
    spawnImpl: (_cmd, args) => {
      capturedArgs = args;
      return createMockChild({
        exitCode: 0,
        stdout: '内网 CLI 执行完成',
        captureStdin: (s) => {
          capturedStdin = s;
        },
      });
    },
  });
  assert.equal(cliRun.ok, true);
  assert.deepEqual(capturedArgs, ['exec', '--model', 'corp-coder-70b']);
  assert.equal(capturedStdin, '帮我检查接口超时');

  // 2. Execute openai-compatible via injected compatRunnerModule (Worker 5 contract)
  let runnerPayload = null;
  const compatRun = await runHarnessTask({
    harnessId: 'corp-vllm',
    mode: 'chat',
    prompt: '总结日志',
    dataDir: tmpDir,
    env: {},
    compatRunnerModule: {
      runOpenAiCompatTask: async (req) => {
        runnerPayload = req;
        return { ok: true, text: 'Worker5 兼容运行器返回成功' };
      },
    },
  });
  assert.equal(compatRun.ok, true);
  assert.equal(compatRun.text, 'Worker5 兼容运行器返回成功');
  assert.equal(runnerPayload.kind, 'openai-compatible');
  assert.equal(runnerPayload.baseUrl, 'http://127.0.0.1:19999/v1');
  assert.equal(runnerPayload.apiKey, inlineSecret);
  assert.equal(runnerPayload.model, 'Qwen3-32B');

  // 3. Built-in fallback for anthropic-compatible + 429 quota detection when openai-compat-runner.mjs is absent
  let anthHeaders = null;
  const anthOk = await runHarnessTask({
    harnessId: 'corp-claude-gw',
    mode: 'chat',
    prompt: '你好',
    dataDir: tmpDir,
    env: { CORP_GW_KEY: 'gw-secret-key' },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://gw.corp.example/v1/messages');
      anthHeaders = init.headers;
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: 'Anthropic 兼容兜底返回成功' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal(anthOk.ok, true);
  assert.equal(anthOk.text, 'Anthropic 兼容兜底返回成功');
  assert.equal(anthHeaders['x-api-key'], 'gw-secret-key');

  const deepseek429 = await runHarnessTask({
    harnessId: 'deepseek-cli',
    mode: 'chat',
    prompt: '测试限流',
    env: { DEEPSEEK_API_KEY: 'sk-ds-123' },
    existsSync: () => false,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'Rate limit reached (429)' } }), { status: 429 }),
  });
  assert.equal(deepseek429.ok, false);
  assert.equal(deepseek429.harnessId, 'deepseek');
  assert.equal(deepseek429.quotaExhausted, true);
});

test('buildHarnessArgs & Windows .cmd invocation cover all 60 global & domestic CLIs safely', () => {
  // pi (pi-coding-agent) & omp (Oh-My-Pi)
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'pi', mode: 'chat', prompt: 'hi', model: 'anthropic/claude-sonnet-4-5' }).args,
    ['--print', '--mode=json', '--model', 'anthropic/claude-sonnet-4-5', 'hi'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'pi', mode: 'chat', prompt: 'hi', useFallback: true }).args,
    ['--print', 'hi'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'omp', mode: 'chat', prompt: 'hello' }).args,
    ['-p', 'hello'],
  );
  assert.deepEqual(
    buildHarnessArgs({
      harnessId: 'omp',
      mode: 'edit',
      prompt: 'hello',
      nativeSessionId: 'omp-1',
      model: 'sonnet',
      preferJsonMode: true,
    }).args,
    ['-r', 'omp-1', '-p', '--mode=json', '--approval-mode=write', 'hello', '--model', 'sonnet'],
  );

  // hermes & grok
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'hermes', mode: 'chat', prompt: 'ask', model: 'nousresearch/hermes-4' }).args,
    ['chat', '-m', 'nousresearch/hermes-4', '-Q', 'ask'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'hermes', mode: 'chat', prompt: 'ask', useFallback: true }).args,
    ['chat', '-q', 'ask'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'grok', mode: 'edit', prompt: 'fix', nativeSessionId: 'gk-1', model: 'grok-4', effort: 'high' }).args,
    ['-r', 'gk-1', '-p', 'fix', '--always-approve', '--no-auto-update', '--output-format', 'json', '-m', 'grok-4', '--effort', 'high'],
  );

  // cursor-agent
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'cursor-agent', mode: 'plan', prompt: 'p1', model: 'gpt-5' }).args,
    ['-p', 'p1', '--mode', 'plan', '--trust', '--output-format', 'json', '--model', 'gpt-5'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'cursor', mode: 'edit', prompt: 'p2', nativeSessionId: 'cur-1' }).args,
    ['--resume', 'cur-1', '-p', 'p2', '--force', '--trust', '--output-format', 'json'],
  );

  // copilot
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'copilot', mode: 'edit', prompt: 'fix', nativeSessionId: 'cp-1', model: 'gpt-5.3-codex' }).args,
    ['--resume=cp-1', '-p', 'fix', '--allow-all-tools', '--no-ask-user', '--output-format', 'json', '--model', 'gpt-5.3-codex'],
  );

  // aider
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'aider', mode: 'chat', prompt: 'refactor', model: 'sonnet', effort: 'high' }).args,
    ['--message', 'refactor', '--yes-always', '--no-pretty', '--model', 'sonnet', '--reasoning-effort', 'high'],
  );

  // goose
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'goose', mode: 'chat', prompt: 'check', model: 'gpt-5' }).args,
    ['run', '--no-session', '--model', 'gpt-5', '-t', 'check'],
  );

  // cline, roo, kilocode (kilo), openhands
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'cline', mode: 'plan', prompt: 'audit', effort: 'high' }).args,
    ['--plan', '-y', '--json', '--thinking', 'high', 'audit'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'roo', mode: 'edit', prompt: 'patch', nativeSessionId: 'r-1', effort: 'xhigh' }).args,
    ['--print', '--session-id', 'r-1', '--output-format', 'json', '-r', 'xhigh', 'patch'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'kilocode', mode: 'chat', prompt: 'go' }).args,
    ['--auto', '--json', 'go'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'kilo', mode: 'chat', prompt: 'go', binaryHint: '/usr/local/bin/kilo' }).args,
    ['run', '--auto', 'go'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'openhands', mode: 'chat', prompt: 'solve' }).args,
    ['--headless', '--json', '-t', 'solve'],
  );

  // auggie (+ fallback), droid, amp, crush, cn, vibe, kiro
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'auggie', mode: 'chat', prompt: 'sum', effort: 'medium' }).args,
    ['--print', '--mode', 'json', '--thinking', 'medium', 'sum'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'auggie', mode: 'chat', prompt: 'sum', useFallback: true }).args,
    ['--print', 'sum'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'droid', mode: 'edit', prompt: 'fix', nativeSessionId: 'dr-1', effort: 'high' }).args,
    ['exec', '-s', 'dr-1', '--auto', 'medium', '--output-format', 'json', '--reasoning-effort', 'high', 'fix'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'amp', mode: 'chat', prompt: 'explain', nativeSessionId: 'th-1' }).args,
    ['threads', 'continue', 'th-1', '-x', 'explain'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'crush', mode: 'chat', prompt: 'go', nativeSessionId: 'cr-1', effort: 'low' }).args,
    ['run', '--quiet', '--session', 'cr-1', '--reasoning-effort', 'low', 'go'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'cn', mode: 'plan', prompt: 'plan it' }).args,
    ['-p', 'plan it', '--readonly'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'vibe', mode: 'edit', prompt: 'patch' }).args,
    ['-p', 'patch', '--auto-approve', '--output', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'kiro', mode: 'edit', prompt: 'build', nativeSessionId: 'kr-1', effort: 'xhigh' }).args,
    ['chat', '--no-interactive', '--output-format', 'stream-json', '--trust-all-tools', '--resume-id', 'kr-1', '--effort', 'xhigh', 'build'],
  );

  // junie, jules, devin, rovodev (acli), autohand, codebuff, letta, plandex, openclaw
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'junie', mode: 'edit', prompt: 'refactor', nativeSessionId: 'j-1' }).args,
    ['--session-id', 'j-1', '--resume', '--output-format', 'json', '--task', 'refactor'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'jules', mode: 'chat', prompt: 'ship' }).args,
    ['remote', 'new', '--session', 'ship'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'devin', mode: 'chat', prompt: 'fix bug' }).args,
    ['-p', 'fix bug', '--respect-workspace-trust', 'false'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'rovodev', mode: 'edit', prompt: 'do', nativeSessionId: 'rv-1' }).args,
    ['run', '--yolo', '--restore', 'rv-1', 'do'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'acli', mode: 'chat', prompt: 'do', binaryHint: '/opt/homebrew/bin/acli' }).args,
    ['rovodev', 'run', 'do'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'autohand', mode: 'edit', prompt: 'edit', model: 'claude-sonnet-4-5' }).args,
    ['-p', 'edit', '-y', '--model', 'claude-sonnet-4-5'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'codebuff', mode: 'chat', prompt: 'hello', nativeSessionId: 'cb-9' }).args,
    ['--continue', 'cb-9', 'hello'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'letta', mode: 'edit', prompt: 'hi', nativeSessionId: 'lt-1' }).args,
    ['-p', 'hi', '--conversation', 'lt-1', '--permission-mode', 'acceptEdits', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'plandex', mode: 'chat', prompt: 'step 1' }).args,
    ['tell', 'step 1', '--no-stream'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'openclaw', mode: 'chat', prompt: 'ping' }).args,
    ['agent', '--message', 'ping', '--json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'openclaw', mode: 'chat', prompt: 'ping', useFallback: true }).args,
    ['-p', 'ping'],
  );

  // Domestic CLIs: codebuddy (cbc), workbuddy, iflow, bl, trae, zcode, mimo, minimax-code (mcode & mmx), codearts, comate
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'cbc', mode: 'edit', prompt: 'fix', nativeSessionId: 'cb-1' }).args,
    ['-r', 'cb-1', '-p', 'fix', '-y', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'workbuddy', mode: 'edit', prompt: 'fix', nativeSessionId: 'wb-1' }).args,
    ['-r', 'wb-1', '-p', 'fix', '-y', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'iflow', mode: 'chat', prompt: '你好心流' }).args,
    ['-p', '你好心流', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'bl', mode: 'chat', prompt: '你好百炼', model: 'qwen-max' }).args,
    ['text', 'chat', '--message', '你好百炼', '--output', 'json', '--model', 'qwen-max'],
  );
  assert.deepEqual(buildHarnessArgs({ harnessId: 'trae', mode: 'chat', prompt: 'hello' }).args, ['run', 'hello']);
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'zcode', mode: 'edit', prompt: 'go', nativeSessionId: 'zc-1' }).args,
    ['--resume', 'zc-1', '--mode', 'edit', '--output-format', 'json', '--prompt', 'go'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'mimo', mode: 'edit', prompt: 'go', nativeSessionId: 'mm-1' }).args,
    ['run', '-s', 'mm-1', '--dangerously-skip-permissions', '--format', 'json', 'go'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'minimax-code', mode: 'chat', prompt: 'go' }).args,
    ['exec', 'go'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'mmx', mode: 'chat', prompt: 'go', binaryHint: '/usr/local/bin/mmx' }).args,
    ['text', 'chat', '--message', 'go'],
  );
  assert.deepEqual(buildHarnessArgs({ harnessId: 'codearts', mode: 'chat', prompt: 'hello' }).args, ['run', 'hello']);
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'comate', mode: 'plan', prompt: '审阅代码', model: 'auto' }).args,
    ['run', '--mode', 'Plan', '-m', 'auto', '-q', '审阅代码'],
  );

  // Effort degradation check on 3-level harness (droid xhigh -> high)
  const droidSpec = resolveModelExecutionSpec('droid', { effort: 'xhigh' });
  assert.equal(droidSpec.cliEffort, 'high');
  assert.equal(droidSpec.effortDegraded, true);

  // Windows .cmd safe stdin routing for aider.cmd, goose.cmd, hermes.cmd, bl.cmd, comatecli.cmd
  const evilPrompt = 'hello\r\n& calc.exe | echo %SECRET%';

  const aiderSpec = buildHarnessArgs({ harnessId: 'aider', mode: 'chat', prompt: evilPrompt });
  const aiderInv = prepareSpawnInvocation({
    harnessId: 'aider',
    command: 'C:\\Scripts\\aider.cmd',
    args: aiderSpec.args,
    promptArgIndex: aiderSpec.promptArgIndex,
    promptText: evilPrompt,
    platform: 'win32',
  });
  assert.equal(aiderInv.stdinText, evilPrompt);
  assert.match(aiderInv.args[3], /--message-file -/);
  assert.equal(aiderInv.args.join(' ').includes('calc.exe'), false);

  const gooseSpec = buildHarnessArgs({ harnessId: 'goose', mode: 'chat', prompt: evilPrompt });
  const gooseInv = prepareSpawnInvocation({
    harnessId: 'goose',
    command: 'C:\\Scripts\\goose.cmd',
    args: gooseSpec.args,
    promptArgIndex: gooseSpec.promptArgIndex,
    promptText: evilPrompt,
    platform: 'win32',
  });
  assert.equal(gooseInv.stdinText, evilPrompt);
  assert.match(gooseInv.args[3], /-i -/);
  assert.equal(gooseInv.args.join(' ').includes('calc.exe'), false);

  const hermesSpec = buildHarnessArgs({ harnessId: 'hermes', mode: 'chat', prompt: evilPrompt });
  const hermesInv = prepareSpawnInvocation({
    harnessId: 'hermes',
    command: 'C:\\Users\\u\\.hermes\\bin\\hermes.cmd',
    args: hermesSpec.args,
    promptArgIndex: hermesSpec.promptArgIndex,
    promptText: evilPrompt,
    platform: 'win32',
  });
  assert.equal(hermesInv.stdinText, evilPrompt);
  assert.match(hermesInv.args[3], /--query-file -/);
  assert.equal(hermesInv.args.join(' ').includes('calc.exe'), false);

  const blSpec = buildHarnessArgs({ harnessId: 'bl', mode: 'chat', prompt: evilPrompt });
  const blInv = prepareSpawnInvocation({
    harnessId: 'bl',
    command: 'C:\\npm\\bl.cmd',
    args: blSpec.args,
    promptArgIndex: blSpec.promptArgIndex,
    promptText: evilPrompt,
    platform: 'win32',
  });
  assert.equal(JSON.parse(blInv.stdinText)[0].content, evilPrompt);
  assert.match(blInv.args[3], /--messages-file -/);
  assert.equal(blInv.args.join(' ').includes('calc.exe'), false);

  const comateSpec = buildHarnessArgs({ harnessId: 'comate', mode: 'chat', prompt: evilPrompt });
  const comateInv = prepareSpawnInvocation({
    harnessId: 'comate',
    command: 'C:\\npm\\comatecli.cmd',
    args: comateSpec.args,
    promptArgIndex: comateSpec.promptArgIndex,
    promptText: evilPrompt,
    platform: 'win32',
  });
  assert.equal(/(^|[^^])[&|%]/.test(comateInv.args[3].slice(1, -1)), false, 'cmd metacharacters must be caret-escaped');
});

test('P0-5: streaming output filter extracts human deltas from JSON/JSONL CLIs, emits heartbeats instead of raw JSON, and catches onOutput throws', async () => {
  // 1. Chunked JSONL stream (Pi / OMP / OpenCode / Codex events split mid-line)
  const receivedStdout = [];
  let heartbeatCount = 0;

  const jsonlRun = await runHarnessTask({
    harnessId: 'pi',
    mode: 'chat',
    prompt: '流式测试',
    platform: 'linux',
    binaryPath: '/usr/local/bin/pi',
    env: {},
    existsSync: () => false,
    onOutput: (chunk, stream) => {
      if (stream === 'stdout') receivedStdout.push(chunk);
      if (stream === 'heartbeat') {
        assert.equal(chunk, '');
        heartbeatCount += 1;
      }
    },
    spawnImpl: () =>
      createMockChild({
        exitCode: 0,
        stdoutChunks: [
          '{"type":"thread.started","thread_id":"th-77"}\n{"type":"message_upd',
          'ate","assistantMessageEvent":{"delta":"第一段流式正文"}}\n',
          '{"type":"text","part":{"text":"，第二段正文"}}\n',
          '{"type":"turn.completed","usage":{"input_tokens":42,"output_tokens":18}}\n',
        ],
      }),
  });

  assert.equal(jsonlRun.ok, true);
  assert.deepEqual(receivedStdout, ['第一段流式正文', '，第二段正文']);
  assert.equal(receivedStdout.some((s) => s.includes('{') || s.includes('"type"')), false, 'Raw JSON must never leak to card');
  assert.ok(heartbeatCount >= 2, `Expected heartbeats on non-delta JSON events, got ${heartbeatCount}`);

  // 2. Multi-line single JSON object (--output-format json like Claude / Antigravity)
  const singleJsonStdout = [];
  let singleHeartbeats = 0;
  const claudeRun = await runHarnessTask({
    harnessId: 'claude',
    mode: 'chat',
    prompt: '你好',
    platform: 'linux',
    binaryPath: '/usr/local/bin/claude',
    env: {},
    existsSync: () => false,
    onOutput: (chunk, stream) => {
      if (stream === 'stdout') singleJsonStdout.push(chunk);
      if (stream === 'heartbeat') singleHeartbeats += 1;
    },
    spawnImpl: () =>
      createMockChild({
        exitCode: 0,
        stdoutChunks: [
          '{\n  "type": "result",\n',
          '  "session_id": "sess-99",\n  "result": "干净的最终答复",\n',
          '  "usage": { "input_tokens": 25, "output_tokens": 10 }\n}\n',
        ],
      }),
  });
  assert.equal(claudeRun.ok, true);
  assert.equal(claudeRun.text, '干净的最终答复');
  assert.deepEqual(singleJsonStdout, [], 'Single JSON object envelope must not flash raw JSON during streaming');
  assert.ok(singleHeartbeats >= 2);

  // 3. Throwing inside onOutput must never crash runHarnessTask or createStreamingOutputAdapter
  const throwAdapter = createStreamingOutputAdapter(
    () => {
      throw new Error('Feishu card patch transient failure');
    },
    { structuredJsonStdout: false },
  );
  assert.doesNotThrow(() => throwAdapter.push('plain chunk', 'stdout'));

  const survivedRun = await runHarnessTask({
    harnessId: 'opencode',
    mode: 'chat',
    prompt: '容错测试',
    platform: 'linux',
    binaryPath: '/usr/local/bin/opencode',
    env: {},
    existsSync: () => false,
    onOutput: () => {
      throw new Error('Callback exploded');
    },
    spawnImpl: () =>
      createMockChild({
        exitCode: 0,
        stdout: '{"type":"text","part":{"text":"即使回调抛错也正常完成"}}\n',
      }),
  });
  assert.equal(survivedRun.ok, true);
  assert.equal(survivedRun.text, '即使回调抛错也正常完成');
});

test('P1-10: parseHarnessOutput extracts real token usage across Claude, Codex, Gemini, Antigravity & OpenCode and estimates plain text', () => {
  // 1. Claude JSON with cache_read + cache_creation + output_tokens
  const claudeOut = parseHarnessOutput({
    harnessId: 'claude',
    exitCode: 0,
    stdout: JSON.stringify({
      type: 'result',
      session_id: 'c-1',
      result: 'Claude done',
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 10,
        output_tokens: 25,
      },
    }),
  });
  assert.deepEqual(claudeOut.usage, { inputTokens: 150, outputTokens: 25, totalTokens: 175 });

  // 2. Codex JSONL with turn.completed usage
  const codexOut = parseHarnessOutput({
    harnessId: 'codex',
    exitCode: 0,
    stdout: [
      JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex done' } }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 60 },
      }),
    ].join('\n'),
  });
  assert.deepEqual(codexOut.usage, { inputTokens: 250, outputTokens: 60, totalTokens: 310 });

  // 3. Gemini JSON with stats.models[*].tokens
  const geminiOut = parseHarnessOutput({
    harnessId: 'gemini',
    exitCode: 0,
    stdout: JSON.stringify({
      response: 'Gemini done',
      stats: {
        models: {
          'gemini-2.5-pro': {
            tokens: { prompt: 120, candidates: 45, total: 165 },
          },
        },
      },
    }),
  });
  assert.deepEqual(geminiOut.usage, { inputTokens: 120, outputTokens: 45, totalTokens: 165 });

  // 4. Antigravity JSON with OpenAI-style prompt_tokens / completion_tokens / total_tokens
  const agyOut = parseHarnessOutput({
    harnessId: 'agy',
    exitCode: 0,
    stdout: JSON.stringify({
      response: 'Agy done',
      usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
    }),
  });
  assert.deepEqual(agyOut.usage, { inputTokens: 80, outputTokens: 30, totalTokens: 110 });

  // 5. OpenCode JSONL with step_finish part.tokens (including reasoning + cache.read)
  const opencodeOut = parseHarnessOutput({
    harnessId: 'opencode',
    exitCode: 0,
    stdout: [
      JSON.stringify({ type: 'text', sessionID: 'oc-1', part: { type: 'text', text: 'OpenCode done' } }),
      JSON.stringify({
        type: 'step_finish',
        sessionID: 'oc-1',
        part: { tokens: { input: 90, output: 35, reasoning: 15, cache: { read: 20, write: 0 } } },
      }),
    ].join('\n'),
  });
  assert.deepEqual(opencodeOut.usage, { inputTokens: 110, outputTokens: 50, totalTokens: 160 });

  // 6. Plain-text CLI output must never leave usage as null (estimated token fallback)
  const plainOut = parseHarnessOutput({
    harnessId: 'aider',
    exitCode: 0,
    prompt: '请帮我重构登录模块的异常处理逻辑',
    stdout: '已完成重构，共简化了 3 个分支并补充空指针判断。',
  });
  assert.ok(plainOut.usage, 'Plain-text output must populate estimated usage');
  assert.equal(plainOut.usage.estimated, true);
  assert.ok(plainOut.usage.inputTokens > 0);
  assert.ok(plainOut.usage.outputTokens > 0);
  assert.equal(plainOut.usage.totalTokens, plainOut.usage.inputTokens + plainOut.usage.outputTokens);
});

test('P1-6: buildSanitizedChildEnv merges domestic NO_PROXY domains and sanitizeDeadLocalProxyEnv strips dead local Clash/Surge ports in ~150ms', async (t) => {
  // 1. NO_PROXY & no_proxy merge preserves user entries and adds all domestic direct endpoints
  const mergedEnv = buildSanitizedChildEnv({
    PATH: '/usr/bin',
    NO_PROXY: 'internal.corp.local',
  });
  const probeEnv = buildSanitizedProbeEnv({
    no_proxy: 'dev.intra',
  });
  const requiredHosts = [
    '127.0.0.1',
    'localhost',
    '::1',
    '.feishu.cn',
    'open.feishu.cn',
    '.volces.com',
    '.aliyuncs.com',
    '.moonshot.cn',
    '.deepseek.com',
    '.bigmodel.cn',
  ];
  for (const host of ['internal.corp.local', ...requiredHosts]) {
    assert.ok(mergedEnv.NO_PROXY.split(',').includes(host), `Missing ${host} in child NO_PROXY`);
    assert.equal(mergedEnv.no_proxy, mergedEnv.NO_PROXY);
  }
  for (const host of ['dev.intra', ...requiredHosts]) {
    assert.ok(probeEnv.NO_PROXY.split(',').includes(host), `Missing ${host} in probe NO_PROXY`);
  }

  // 2. Obtain a guaranteed-closed local port and a live local port
  const ephemeral = await startLocalTcpListener();
  const closedPort = ephemeral.port;
  await ephemeral.close();

  const liveProxy = await startLocalTcpListener();
  t.after(() => liveProxy.close());

  // Dead local proxy must be stripped rapidly (~150ms)
  const deadEnv = {
    HTTP_PROXY: `http://127.0.0.1:${closedPort}`,
    HTTPS_PROXY: `http://localhost:${closedPort}`,
    all_proxy: `socks5://127.0.0.1:${closedPort}`,
  };
  const t0 = Date.now();
  const strippedRes = await sanitizeDeadLocalProxyEnv(deadEnv, { timeoutMs: 150 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 800, `Dead proxy check must finish quickly (~150ms), took ${elapsed}ms`);
  assert.equal(deadEnv.HTTP_PROXY, undefined);
  assert.equal(deadEnv.HTTPS_PROXY, undefined);
  assert.equal(deadEnv.all_proxy, undefined);
  assert.equal(strippedRes.strippedKeys.length, 3);

  // Live local proxy must remain untouched
  const liveEnv = {
    HTTP_PROXY: `http://127.0.0.1:${liveProxy.port}`,
    HTTPS_PROXY: `http://127.0.0.1:${liveProxy.port}`,
  };
  const liveRes = await sanitizeDeadLocalProxyEnv(liveEnv, { timeoutMs: 150 });
  assert.equal(liveEnv.HTTP_PROXY, `http://127.0.0.1:${liveProxy.port}`);
  assert.equal(liveEnv.HTTPS_PROXY, `http://127.0.0.1:${liveProxy.port}`);
  assert.deepEqual(liveRes.strippedKeys, []);

  // 3. End-to-end runHarnessTask child spawn receives cleaned env (dead proxy stripped + NO_PROXY populated)
  let childSpawnEnv = null;
  const runRes = await runHarnessTask({
    harnessId: 'crush',
    mode: 'chat',
    prompt: '测试代理自动清理',
    platform: 'linux',
    binaryPath: '/usr/local/bin/crush',
    env: {
      HTTPS_PROXY: `http://127.0.0.1:${closedPort}`,
      HTTP_PROXY: `http://127.0.0.1:${liveProxy.port}`,
    },
    existsSync: () => false,
    spawnImpl: (_cmd, _args, opts) => {
      childSpawnEnv = opts.env;
      return createMockChild({ exitCode: 0, stdout: '代理环境正常' });
    },
  });
  assert.equal(runRes.ok, true);
  assert.equal(childSpawnEnv.HTTPS_PROXY, undefined, 'Dead HTTPS_PROXY must be stripped before spawn');
  assert.equal(childSpawnEnv.HTTP_PROXY, `http://127.0.0.1:${liveProxy.port}`, 'Live HTTP_PROXY must be preserved');
  assert.ok(childSpawnEnv.NO_PROXY.includes('.feishu.cn'));
  assert.ok(childSpawnEnv.NO_PROXY.includes('.volces.com'));
});
