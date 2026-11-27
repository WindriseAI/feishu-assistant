import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FEISHU_ERROR_CODES,
  buildFeishuConsoleLinks,
  createCapabilityGuard,
  extractPlainTextFromCard,
  isPermissionDeniedError,
  runPostConnectSelfCheck,
} from '../src/feishu/capability-guard.mjs';
import {
  DIRECT_NO_PROXY_ENTRIES,
  applyFeishuNoProxyEnv,
  buildFeishuDirectEnv,
  buildOverseasCliProxyEnv,
  mergeNoProxyList,
  parseMacOsScutilProxyOutput,
  parseWindowsInternetSettingsOutput,
  shouldBypassProxyForHost,
} from '../src/onboarding/network-proxy-guard.mjs';
import {
  MIRROR_NPM_REGISTRY,
  OFFICIAL_NPM_REGISTRY,
  allocateAssistantPorts,
  checkRuntimeDependencies,
  createBootstrapProgressServer,
  findAvailableLoopbackPort,
  getSafeDefaultChatDir,
  installDependenciesWithMirrorFallback,
  isUnsafeHomeOrRootDir,
  readRuntimePortsState,
  resolveNpmCliSpec,
  resolveServicePortWithState,
  runUnboxBootstrap,
} from '../src/onboarding/unbox-bootstrap.mjs';
import {
  DEFAULT_RELEASE_PROGRAM_DIR,
  DEFAULT_RELEASE_ROOT_NAME,
  extractZipBufferToDir,
  inspectReleaseZip,
  packRelease,
} from '../ops/pack-release.mjs';
import {
  computeInstanceRootHash as computeMcpRootHash,
  createDoubaoMcpServer,
} from '../src/doubao-mcp.mjs';
import {
  WINDOWS_SCHEDULED_TASKS,
  buildLinuxSystemdUnit,
  buildMacOsLaunchAgentPlist,
  computeInstanceRootHash,
  createServiceController,
  getOrCreatePersistentSetupToken,
  resolveWindowsNodeExecutable,
} from '../src/onboarding/service-controller.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listenOnEphemeralPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('1A. 零依赖与零破折号约束：新增模块仅使用 Node 内置模块且全部改动文件不含破折号', () => {
  const zeroDepFiles = [
    'src/onboarding/unbox-bootstrap.mjs',
    'src/onboarding/network-proxy-guard.mjs',
    'src/feishu/capability-guard.mjs',
  ];

  for (const relPath of zeroDepFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const importMatches = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)];
    for (const m of importMatches) {
      const specifier = m[1];
      const allowed = specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../');
      assert.equal(allowed, true, `${relPath} 不得引入第三方依赖：${specifier}`);
    }
  }

  const allTouchedFiles = [
    ...zeroDepFiles,
    'permissions/feishu-app-manifest.json',
    '双击打开飞书助手配置.vbs',
    '启动飞书助手.cmd',
    '启动飞书助手.command',
    '停止并卸载飞书助手.cmd',
    '停止并卸载飞书助手.command',
    'ops/uninstall-all.mjs',
    'bin/feishu-harness-bot.mjs',
    'ops/start-setup-web-hidden.vbs',
    'ops/start-hidden.vbs',
    'ops/run-bot.ps1',
    'ops/stop-bot.ps1',
    'ops/install-task.ps1',
    'ops/uninstall-task.ps1',
    'ops/pack-release.mjs',
    'ops/feishu-permissions.json',
    'src/onboarding/service-controller.mjs',
    'src/doubao-mcp.mjs',
    'docs/SETUP-GUIDE.md',
    'README.md',
    'AGENTS.md',
  ];

  for (const relPath of allTouchedFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.equal(content.includes('\u2014'), false, `${relPath} 不得包含长破折号 U+2014`);
    assert.equal(content.includes('\u2013'), false, `${relPath} 不得包含短破折号 U+2013`);
  }
});

test('1B. 缺 node_modules 时 0.5 秒内拉起本地进度页、官方源超时自动切换 npmmirror 并无缝切入正式控制页', async () => {
  const parentTemp = makeTempDir('feishu-unbox-parent-');
  // 故意使用含空格、中文与中文括号的典型新手解压目录路径
  const trickyRoot = path.join(parentTemp, '飞书助手（首次解压测试 1） (copy)');
  fs.mkdirSync(trickyRoot, { recursive: true });
  fs.writeFileSync(
    path.join(trickyRoot, 'package.json'),
    JSON.stringify({
      name: 'demo-unbox',
      version: '1.0.0',
      dependencies: { '@larksuiteoapi/node-sdk': '^1.50.0' },
    }),
    'utf8',
  );

  try {
    assert.equal(checkRuntimeDependencies(trickyRoot).ready, false);

    const openedUrls = [];
    const seenRegistries = [];
    let progressSnapshot = null;
    let progressHtmlStatus = 0;

    const result = await runUnboxBootstrap({
      projectRoot: trickyRoot,
      preferredPort: 28921,
      preferredMcpPort: 28920,
      openBrowser: true,
      handoffGraceMs: 40,
      openBrowserImpl: (url) => {
        openedUrls.push(url);
        return true;
      },
      installImpl: async (opts) => {
        // 在后台安装执行期间真实请求本地进度页与状态接口
        const bootstrapUrl = openedUrls[0];
        assert.ok(bootstrapUrl, '应在安装前先打开本地进度页');
        const htmlResp = await fetch(bootstrapUrl);
        progressHtmlStatus = htmlResp.status;
        const htmlBody = await htmlResp.text();
        assert.match(htmlBody, /首次启动/);
        const statusResp = await fetch(`${bootstrapUrl}api/status`);
        progressSnapshot = await statusResp.json();

        return installDependenciesWithMirrorFallback({
          ...opts,
          officialTimeoutMs: 100,
          runAttemptImpl: async ({ projectRoot, registry }) => {
            seenRegistries.push(registry);
            if (registry === OFFICIAL_NPM_REGISTRY) {
              return { ok: false, timedOut: true, code: -1, stderr: 'ETIMEDOUT' };
            }
            const sdkPkg = path.join(projectRoot, 'node_modules', '@larksuiteoapi', 'node-sdk', 'package.json');
            fs.mkdirSync(path.dirname(sdkPkg), { recursive: true });
            fs.writeFileSync(sdkPkg, '{"name":"@larksuiteoapi/node-sdk"}\n', 'utf8');
            return { ok: true, timedOut: false, code: 0, stdout: 'added 1 package' };
          },
        });
      },
      launchControlCenterImpl: async ({ port }) => ({
        port,
        setupUrl: `http://127.0.0.1:${port}/setup?token=demo_token_123`,
      }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.installed, true);
    assert.equal(result.usedMirror, true);
    assert.equal(result.bootReadyMs < 500, true, `进度页启动耗时应小于 500ms，实际 ${result.bootReadyMs}ms`);
    assert.equal(progressHtmlStatus, 200);
    assert.equal(progressSnapshot?.phase, 'installing');
    assert.deepEqual(seenRegistries, [OFFICIAL_NPM_REGISTRY, MIRROR_NPM_REGISTRY]);
    assert.match(result.setupUrl, /\/setup\?token=demo_token_123$/);
    assert.equal(checkRuntimeDependencies(trickyRoot).ready, true);
    assert.equal(fs.existsSync(result.safeChatDir), true);
    assert.equal(path.basename(result.safeChatDir), 'chat-workspace');

    // 验证 npm CLI 解析在 Windows 下优先直接通过 node 调 npm-cli.js（避免 cmd 引号翻车）
    const winSpec = resolveNpmCliSpec({
      execPath: 'C:\\Program Files (x86)\\nodejs\\node.exe',
      platform: 'win32',
      env: {},
      existsSyncImpl: (p) => String(p).endsWith('npm-cli.js'),
      registry: MIRROR_NPM_REGISTRY,
    });
    assert.equal(winSpec.directNode, true);
    assert.equal(winSpec.command, 'C:\\Program Files (x86)\\nodejs\\node.exe');
    assert.equal(winSpec.args.includes(`--registry=${MIRROR_NPM_REGISTRY}`), true);
  } finally {
    fs.rmSync(parentTemp, { recursive: true, force: true });
  }
});

test('1C. 跨平台双击入口路径兼容、macOS 去隔离属性与干净发布包集成验证', () => {
  const rootVbs = fs.readFileSync(path.join(REPO_ROOT, '双击打开飞书助手配置.vbs'));
  const opsVbs = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'open-control-center.vbs'));
  const winCmd = fs.readFileSync(path.join(REPO_ROOT, '启动飞书助手.cmd'));
  const winUninstallCmd = fs.readFileSync(path.join(REPO_ROOT, '停止并卸载飞书助手.cmd'));
  const macCmd = fs.readFileSync(path.join(REPO_ROOT, '启动飞书助手.command'), 'utf8');
  const macUninstall = fs.readFileSync(path.join(REPO_ROOT, '停止并卸载飞书助手.command'), 'utf8');

  // Windows 脚本必须纯 ASCII（规避中文系统代码页乱码）
  for (const [label, buf] of [
    ['双击打开飞书助手配置.vbs', rootVbs],
    ['ops/open-control-center.vbs', opsVbs],
    ['启动飞书助手.cmd', winCmd],
    ['停止并卸载飞书助手.cmd', winUninstallCmd],
  ]) {
    for (let i = 0; i < buf.length; i += 1) {
      assert.equal(buf[i] <= 0x7f, true, `${label} 第 ${i} 字节不得包含非 ASCII 字符`);
    }
  }

  const rootVbsText = rootVbs.toString('ascii');
  const opsVbsText = opsVbs.toString('ascii');
  const winCmdText = winCmd.toString('ascii');

  for (const vbsText of [rootVbsText, opsVbsText]) {
    assert.match(vbsText, /src\\onboarding\\unbox-bootstrap\.mjs/);
    assert.match(vbsText, /process\.versions\.node/);
    assert.match(vbsText, /https:\/\/nodejs\.org\/zh-cn\/download/);
    assert.doesNotMatch(vbsText, /cmd\.exe \/d \/c/i, '不得通过 cmd.exe 二次拼接路径导致括号或空格路径失败');
  }

  assert.match(winCmdText, /src\\onboarding\\unbox-bootstrap\.mjs/);
  assert.match(winCmdText, /bin\\feishu-harness-bot\.mjs/);
  assert.doesNotMatch(winCmdText, /cmd\.exe \/d \/c/i, '生成 VBS 中不得经 cmd.exe 二次转义含空格或括号的路径');

  // macOS .command 必须含去隔离属性、路径安全双引号与零依赖引导入口
  assert.match(macCmd, /^#!\/usr\/bin\/env bash\r?\n/);
  assert.match(macCmd, /xattr -dr com\.apple\.quarantine "\$SCRIPT_DIR"/);
  assert.match(macCmd, /cd -- "\$\(dirname --/);
  assert.match(macCmd, /src\/onboarding\/unbox-bootstrap\.mjs/);
  assert.match(macCmd, /bin\/feishu-harness-bot\.mjs/);

  // .cmd 用 echo 现场写出 VBS：echo 行里的 & | < > 必须用 ^ 转义，否则会被 cmd 当成下一条命令，写出的 VBS 直接语法错误
  for (const [label, text] of [['启动飞书助手.cmd', winCmdText], ['停止并卸载飞书助手.cmd', winUninstallCmd.toString('ascii')]]) {
    text.split(/\r?\n/).forEach((line, idx) => {
      if (!/^\s*echo\b/i.test(line)) return;
      assert.doesNotMatch(line, /(?<!\^)[&|<>]/, `${label} 第 ${idx + 1} 行 echo 里有没转义的特殊字符`);
    });
  }

  // 发布包把程序文件收进子文件夹：Windows 和 macOS 的启动、卸载入口都要能自己找到它
  for (const text of [winCmdText, winUninstallCmd.toString('ascii')]) {
    assert.match(text, /for \/d %%D in \("%REPO_DIR%\\\*"\) do if exist "%%~fD\\bin\\feishu-harness-bot\.mjs" set "REPO_DIR=%%~fD"/);
  }
  for (const text of [macCmd, macUninstall]) {
    assert.match(text, /for d in "\$SCRIPT_DIR"\/\*\/; do/);
    assert.match(text, /bin\/feishu-harness-bot\.mjs/);
  }
  // macOS 卸载入口：先确认、只清本文件夹的开机自启和技能、支持 --yes 给命令行代跑
  assert.match(macUninstall, /^#!\/usr\/bin\/env bash\r?\n/);
  assert.match(macUninstall, /ops\/uninstall-all\.mjs/);
  assert.match(macUninstall, /--yes/);
  assert.match(macUninstall, /grep -qF "<string>\$APP_DIR<\/string>" "\$PLIST"/);

  if (process.platform !== 'win32') {
    execFileSync('bash', ['-n', path.join(REPO_ROOT, '启动飞书助手.command')], { stdio: 'pipe' });
    execFileSync('bash', ['-n', path.join(REPO_ROOT, '停止并卸载飞书助手.command')], { stdio: 'pipe' });
  }

  // 验证 ops/pack-release.mjs 打出的真实发布包包含全部 4 个根目录入口并排除废弃的 ops/open-control-center.vbs
  const tempWork = makeTempDir('feishu-pack-verify-');
  try {
    const zipPath = path.join(tempWork, 'feishu-assistant-release.zip');
    packRelease({ sourceDir: REPO_ROOT, outputPath: zipPath });
    const entries = inspectReleaseZip(fs.readFileSync(zipPath));
    const names = new Set(entries.map((e) => e.name));

    const R = DEFAULT_RELEASE_ROOT_NAME;
    const P = `${DEFAULT_RELEASE_ROOT_NAME}/${DEFAULT_RELEASE_PROGRAM_DIR}`;
    assert.equal(names.has(`${R}/启动飞书助手.cmd`), true);
    assert.equal(names.has(`${R}/启动飞书助手.command`), true);
    assert.equal(names.has(`${R}/停止并卸载飞书助手.cmd`), true);
    assert.equal(names.has(`${R}/停止并卸载飞书助手.command`), true);
    assert.equal(names.has(`${R}/使用说明.html`), true);
    assert.equal(names.has(`${P}/双击打开飞书助手配置.vbs`), true);
    assert.equal(names.has(`${P}/ops/open-control-center.vbs`), false);
    assert.equal(names.has(`${P}/ops/uninstall-all.mjs`), true);
    assert.equal(names.has(`${P}/permissions/feishu-app-manifest.json`), true);
    assert.equal(names.has(`${P}/src/onboarding/unbox-bootstrap.mjs`), true);
    assert.equal(names.has(`${P}/src/onboarding/network-proxy-guard.mjs`), true);
    assert.equal(names.has(`${P}/src/feishu/capability-guard.mjs`), true);
    const byName = new Map(entries.map((e) => [e.name, e]));
    assert.equal(byName.get(`${R}/停止并卸载飞书助手.command`).unixMode, 0o100755);

    const extractDir = path.join(tempWork, '飞书测试解压（含空格 与括号）');
    extractZipBufferToDir(fs.readFileSync(zipPath), extractDir);
    const extractedVbs = fs.readFileSync(
      path.join(extractDir, DEFAULT_RELEASE_ROOT_NAME, DEFAULT_RELEASE_PROGRAM_DIR, '双击打开飞书助手配置.vbs'),
      'utf8',
    );
    assert.equal(extractedVbs.includes('\r\n'), true, '发布包内 .vbs 应为 CRLF');
  } finally {
    fs.rmSync(tempWork, { recursive: true, force: true });
  }
});

test('2. 端口占用自动顺延探活：18921 与 18920 被占用时自动顺延空闲回环端口并持久化状态文件', async () => {
  const tempDir = makeTempDir('feishu-port-shift-');
  const stateFilePath = path.join(tempDir, 'data', 'runtime-ports.json');
  const occupied = await listenOnEphemeralPort();

  try {
    // 2A. 真实占用一个回环端口，验证 findAvailableLoopbackPort 自动顺延到下一个空闲端口
    const realShift = await findAvailableLoopbackPort({
      preferredPort: occupied.port,
      maxAttempts: 10,
    });
    assert.notEqual(realShift.port, occupied.port);
    assert.equal(realShift.shifted, true);
    assert.equal(realShift.port > occupied.port || realShift.fallbackEphemeral, true);

    // 2B. 模拟 18921 与 18920 同时被其他软件占用，验证两者互不碰撞自动顺延并更新状态文件
    const busyPorts = new Set([18920, 18921]);
    const alloc = await allocateAssistantPorts({
      projectRoot: tempDir,
      stateFilePath,
      preferredWebPort: 18921,
      preferredMcpPort: 18920,
      reuseIfHealthy: false,
      probePortImpl: async (port) => !busyPorts.has(port),
    });

    assert.equal(alloc.web.port, 18922);
    assert.equal(alloc.web.shifted, true);
    assert.equal(alloc.mcp.port, 18923);
    assert.equal(alloc.mcp.shifted, true);
    assert.notEqual(alloc.web.port, alloc.mcp.port);

    const persisted = readRuntimePortsState(stateFilePath);
    assert.equal(persisted.services['onboarding-web'].port, 18922);
    assert.equal(persisted.services['onboarding-web'].preferredPort, 18921);
    assert.equal(persisted.services['doubao-mcp'].port, 18923);
    assert.equal(persisted.services['doubao-mcp'].preferredPort, 18920);

    // 2C. 验证已有健康服务时直接复用原端口
    const progressSrv = await createBootstrapProgressServer({ preferredPort: occupied.port });
    try {
      const reused = await resolveServicePortWithState({
        serviceName: 'bootstrap-demo',
        expectedHealthService: 'feishu-unbox-bootstrap',
        preferredPort: progressSrv.port,
        stateFilePath,
        reuseIfHealthy: true,
      });
      assert.equal(reused.reused, true);
      assert.equal(reused.port, progressSrv.port);
    } finally {
      await progressSrv.close();
    }
  } finally {
    await closeServer(occupied.server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('3. 代理智能分流：强制飞书与国内接口 NO_PROXY 直连，并可选读取 Windows/macOS 系统代理供海外 CLI 使用', () => {
  const pollutedEnv = {
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'corp.internal',
  };

  const directEnv = buildFeishuDirectEnv(pollutedEnv);
  assert.equal(directEnv.NO_PROXY, directEnv.no_proxy);
  assert.equal(shouldBypassProxyForHost('https://open.feishu.cn/open-apis/bot/v3/info', directEnv.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('https://msg-frontier.feishu.cn/ws/v2', directEnv.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('https://open.larksuite.com/open-apis/auth/v3', directEnv.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('https://registry.npmmirror.com/marked', directEnv.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('https://dashscope.aliyuncs.com/compatible-mode', directEnv.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('corp.internal', directEnv.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('https://api.anthropic.com/v1/messages', directEnv.NO_PROXY), false);
  assert.equal(shouldBypassProxyForHost('https://api.openai.com/v1/responses', directEnv.NO_PROXY), false);

  // 原地注入测试
  const mutableEnv = { NO_PROXY: 'localhost' };
  const applied = applyFeishuNoProxyEnv(mutableEnv);
  assert.equal(applied.applied, true);
  assert.equal(mutableEnv.NO_PROXY, mutableEnv.no_proxy);
  assert.equal(shouldBypassProxyForHost('open.feishu.cn', mutableEnv.NO_PROXY), true);

  // 去重合并测试
  const merged = mergeNoProxyList('localhost,open.feishu.cn, custom.lan', DIRECT_NO_PROXY_ENTRIES);
  assert.equal(merged.split(',').filter((x) => x.toLowerCase() === 'open.feishu.cn').length, 1);

  // Windows 注册表代理（单地址 + 分协议 + 关闭状态）解析测试
  const winSingle = parseWindowsInternetSettingsOutput(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    *.local;10.*;<local>
`);
  assert.equal(winSingle.enabled, true);
  assert.equal(winSingle.httpProxy, 'http://127.0.0.1:7897');
  assert.equal(winSingle.httpsProxy, 'http://127.0.0.1:7897');
  assert.equal(winSingle.bypassList.includes('127.0.0.1'), true);

  const winSplit = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`);
  assert.equal(winSplit.httpProxy, 'http://127.0.0.1:7890');
  assert.equal(winSplit.httpsProxy, 'http://127.0.0.1:7891');
  assert.equal(winSplit.allProxy, 'socks5://127.0.0.1:7892');

  const winDisabled = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`);
  assert.equal(winDisabled.enabled, false);

  // macOS scutil --proxy 解析测试
  const macProxy = parseMacOsScutilProxyOutput(`
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
`);
  assert.equal(macProxy.enabled, true);
  assert.equal(macProxy.httpProxy, 'http://127.0.0.1:7890');
  assert.equal(macProxy.httpsProxy, 'http://127.0.0.1:7890');
  assert.equal(macProxy.allProxy, 'socks5://127.0.0.1:7891');
  assert.deepEqual(macProxy.bypassList, ['*.local', '169.254/16']);

  // 海外 CLI 子进程环境变量注入测试（读取模拟系统代理 + 飞书仍直连）
  const cliEnvRes = buildOverseasCliProxyEnv({
    baseEnv: {},
    useSystemProxy: true,
    platform: 'win32',
    execFileSyncImpl: () => `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    <local>
`,
  });
  assert.equal(cliEnvRes.proxy.enabled, true);
  assert.equal(cliEnvRes.env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(shouldBypassProxyForHost('open.feishu.cn', cliEnvRes.env.NO_PROXY), true);
  assert.equal(shouldBypassProxyForHost('api.openai.com', cliEnvRes.env.NO_PROXY), false);
});

test('4. 飞书连接后自检与 99991672 权限自动降级护栏 + 权限清单完整性', async () => {
  // 4A. 验证 permissions/feishu-app-manifest.json 格式与完整权限
  const manifestPath = path.join(REPO_ROOT, 'permissions', 'feishu-app-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(Array.isArray(manifest.scopes?.tenant), true);
  assert.equal(manifest.scopes.tenant.includes('im:message'), true);
  assert.equal(manifest.scopes.tenant.includes('im:message.reactions:write_only'), true);
  assert.equal(manifest.scopes.tenant.includes('cardkit:card:read'), true);
  assert.equal(manifest.scopes.tenant.includes('cardkit:card:write'), true);
  assert.equal(manifest.capabilities?.bot, true);
  assert.equal(manifest.capabilities?.longConnection, true);

  // 4B. 直达链接构造（飞书 + Lark）
  const feishuLinks = buildFeishuConsoleLinks({ appId: 'cli_demo123456', domain: 'feishu' });
  assert.equal(feishuLinks.botCapability, 'https://open.feishu.cn/app/cli_demo123456/bot');
  assert.equal(feishuLinks.versionRelease, 'https://open.feishu.cn/app/cli_demo123456/version');
  assert.equal(feishuLinks.permissions, 'https://open.feishu.cn/app/cli_demo123456/auth');

  const larkLinks = buildFeishuConsoleLinks({ appId: 'cli_demo123456', domain: 'lark' });
  assert.equal(larkLinks.botCapability, 'https://open.larksuite.com/app/cli_demo123456/bot');

  // 4C. 自检：未开启机器人能力 -> 返回直达 bot 页面链接
  const noBotReport = await runPostConnectSelfCheck({
    appId: 'cli_demo123456',
    client: {
      request: async () => {
        const err = new Error('bot does not exist');
        err.code = FEISHU_ERROR_CODES.BOT_NOT_FOUND_OR_DISABLED;
        throw err;
      },
    },
  });
  assert.equal(noBotReport.ok, false);
  assert.equal(noBotReport.botEnabled, false);
  assert.equal(noBotReport.issues.some((i) => i.actionUrl === feishuLinks.botCapability), true);

  // 4D. 自检：已开机器人但未发布版本（activate_status = 0）-> 返回直达 version 页面链接
  const unpublishedReport = await runPostConnectSelfCheck({
    appId: 'cli_demo123456',
    client: {
      request: async ({ url }) => {
        if (url === '/open-apis/bot/v3/info') {
          return {
            code: 0,
            bot: {
              open_id: 'ou_bot_1',
              app_name: '测试助手',
              activate_status: 0,
            },
          };
        }
        return { code: 0 };
      },
    },
  });
  assert.equal(unpublishedReport.ok, false);
  assert.equal(unpublishedReport.botEnabled, true);
  assert.equal(unpublishedReport.published, false);
  assert.equal(unpublishedReport.issues.some((i) => i.actionUrl === feishuLinks.versionRelease), true);

  // 4E. 自检：全部就绪
  const healthyReport = await runPostConnectSelfCheck({
    appId: 'cli_demo123456',
    client: {
      request: async ({ url }) => {
        if (url === '/open-apis/bot/v3/info') {
          return {
            code: 0,
            bot: { open_id: 'ou_bot_ok', app_name: '飞书小助手', activate_status: 2 },
          };
        }
        const err = new Error('no scope application:application:self_manage');
        err.code = 99991672;
        throw err;
      },
    },
  });
  assert.equal(healthyReport.ok, true);
  assert.equal(healthyReport.botEnabled, true);
  assert.equal(healthyReport.published, true);

  // 4F. 99991672 权限缺失自动降级：CardKit -> 普通卡片 -> 纯文本；Reaction 静默熔断
  const degradedNotices = [];
  const guard = createCapabilityGuard({
    appId: 'cli_demo123456',
    onDegraded: (n) => degradedNotices.push(n),
  });

  assert.equal(isPermissionDeniedError({ response: { data: { code: 99991672, msg: 'no cardkit:card:write' } } }), true);

  let cardkitCalls = 0;
  let cardFallbackCalls = 0;
  const firstReply = await guard.executeCardKitWithFallback({
    createCardKit: async () => {
      cardkitCalls += 1;
      const err = new Error('Access denied, lack cardkit:card:write');
      err.code = 99991672;
      throw err;
    },
    fallbackCard: async () => {
      cardFallbackCalls += 1;
      return { message_id: 'om_card_1' };
    },
    fallbackText: async () => ({ message_id: 'om_text_1' }),
  });
  assert.equal(firstReply.mode, 'card');
  assert.equal(firstReply.degraded, true);
  assert.equal(firstReply.result.message_id, 'om_card_1');
  assert.equal(cardkitCalls, 1);
  assert.equal(cardFallbackCalls, 1);

  // 第二次调用已熔断，不再重复打 CardKit 接口，若普通卡片也报 99991672 则自动降级到纯文本绝不丢消息
  const secondReply = await guard.executeCardKitWithFallback({
    createCardKit: async () => {
      cardkitCalls += 1;
      return { card_id: 'should_not_run' };
    },
    fallbackCard: async () => ({ code: 99991672, msg: 'card disabled' }),
    fallbackText: async () => ({ message_id: 'om_text_fallback' }),
  });
  assert.equal(cardkitCalls, 1, 'CardKit 熔断后不应重复请求报错接口');
  assert.equal(secondReply.mode, 'text');
  assert.equal(secondReply.result.message_id, 'om_text_fallback');

  // Reaction 返回 99991672 后自动熔断跳过，绝不抛错阻断主消息
  let reactionCalls = 0;
  const react1 = await guard.executeReactionWithFallback({
    addReaction: async () => {
      reactionCalls += 1;
      const err = new Error('lack im:message.reactions:write_only');
      err.code = 99991672;
      throw err;
    },
  });
  assert.equal(react1.degraded, true);
  assert.equal(react1.ok, false);

  const react2 = await guard.executeReactionWithFallback({
    addReaction: async () => {
      reactionCalls += 1;
      return 'react_should_skip';
    },
  });
  assert.equal(react2.skipped, true);
  assert.equal(reactionCalls, 1);
  assert.equal(degradedNotices.length, 2);

  // wrapFeishuBridge 自动将 99991672 失败的 replyCard 降级为 replyText
  const sentTexts = [];
  const wrapped = guard.wrapFeishuBridge({
    async addMessageReaction() {
      return '';
    },
    async replyCard() {
      const err = new Error('no permission');
      err.code = 99991672;
      throw err;
    },
    async replyText(msgId, text) {
      sentTexts.push({ msgId, text });
      return { message_id: 'om_reply_text' };
    },
    async sendCard() {
      return null;
    },
    async sendText() {
      return null;
    },
  });
  const cardObj = {
    header: { title: { content: '诊断结果' } },
    elements: [{ tag: 'markdown', content: '修复已完成，全部检查通过。' }],
  };
  assert.match(extractPlainTextFromCard(cardObj), /诊断结果/);
  await wrapped.replyCard('om_user_1', cardObj);
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0].text, /修复已完成/);
});

test('5. 默认安全聊天目录 getSafeDefaultChatDir：自动创建 data/chat-workspace 且拒绝默认落入系统主目录', () => {
  const tempRoot = makeTempDir('feishu-safe-chat-dir-');
  const fakeHome = path.join(tempRoot, 'fake-home');
  const fakeDesktop = path.join(fakeHome, 'Desktop');
  const customRepo = path.join(tempRoot, 'my-code-project');
  fs.mkdirSync(fakeDesktop, { recursive: true });
  fs.mkdirSync(customRepo, { recursive: true });

  try {
    // 5A. 未配置 DEFAULT_WORK_DIR 时，自动在 data/chat-workspace 创建干净目录
    const defaultDir = getSafeDefaultChatDir({
      projectRoot: tempRoot,
      env: {},
      homeDir: fakeHome,
      platform: 'darwin',
    });
    assert.equal(defaultDir, path.join(tempRoot, 'data', 'chat-workspace'));
    assert.equal(fs.existsSync(defaultDir), true);
    assert.deepEqual(fs.readdirSync(defaultDir), [], '默认聊天目录应保持干净无冗余文件');

    // 5B. DEFAULT_WORK_DIR 误指系统主目录或 macOS 隐私目录（Desktop）时强制回退到 data/chat-workspace
    assert.equal(isUnsafeHomeOrRootDir(fakeHome, { homeDir: fakeHome, platform: 'darwin' }), true);
    assert.equal(isUnsafeHomeOrRootDir(fakeDesktop, { homeDir: fakeHome, platform: 'darwin' }), true);

    const guardedFromHome = getSafeDefaultChatDir({
      projectRoot: tempRoot,
      env: { DEFAULT_WORK_DIR: fakeHome },
      homeDir: fakeHome,
      platform: 'darwin',
    });
    assert.equal(guardedFromHome, path.join(tempRoot, 'data', 'chat-workspace'));

    const guardedFromDesktop = getSafeDefaultChatDir({
      projectRoot: tempRoot,
      env: { DEFAULT_WORK_DIR: fakeDesktop },
      homeDir: fakeHome,
      platform: 'darwin',
    });
    assert.equal(guardedFromDesktop, path.join(tempRoot, 'data', 'chat-workspace'));

    // 5C. 显式配置合法的独立项目目录时正常使用
    const explicitRepoDir = getSafeDefaultChatDir({
      projectRoot: tempRoot,
      env: { DEFAULT_WORK_DIR: customRepo },
      homeDir: fakeHome,
      platform: 'darwin',
    });
    assert.equal(explicitRepoDir, customRepo);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function decodeChrW(text) {
  return String(text || '').replace(/ChrW\^?\((?:\^)?&H([0-9A-Fa-f]+)\^?\)/g, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function makeFakeChild(pid = 90001) {
  const listeners = new Map();
  return {
    pid,
    unref() {},
    kill() {},
    once(ev, fn) {
      listeners.set(ev, fn);
      return this;
    },
    emit(ev, ...args) {
      const fn = listeners.get(ev);
      if (fn) fn(...args);
    },
  };
}

test('6. P0-1 & P0-2：Windows PATH 注入、兜底探测 node.exe 与未解压压缩包预览窗拦截', () => {
  const winCmd = fs.readFileSync(path.join(REPO_ROOT, '启动飞书助手.cmd'), 'ascii');
  const rootVbs = fs.readFileSync(path.join(REPO_ROOT, '双击打开飞书助手配置.vbs'), 'ascii');
  const setupWebVbs = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'start-setup-web-hidden.vbs'), 'ascii');
  const startHiddenVbs = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'start-hidden.vbs'), 'ascii');
  const runBotPs1 = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'run-bot.ps1'), 'utf8');
  const installTaskPs1 = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'install-task.ps1'), 'utf8');

  // P0-1: PATH 注入与兜底探测 node.exe
  assert.match(winCmd, /for %%I in \("%NODE_EXE%"\) do set "PATH=%%~dpI;%APPDATA%\\npm;%PATH%"/);
  assert.match(setupWebVbs, /--node-exe/);
  assert.match(setupWebVbs, /%ProgramFiles%\\nodejs\\node\.exe/);
  assert.match(setupWebVbs, /%LOCALAPPDATA%\\Programs\\nodejs\\node\.exe/);
  assert.match(startHiddenVbs, /--node-exe/);
  assert.match(startHiddenVbs, /-NodeExe/);
  assert.match(runBotPs1, /\[string\]\$NodeExe = ""/);
  assert.match(runBotPs1, /Resolve-NodeExecutable/);
  assert.match(runBotPs1, /Programs\\nodejs\\node\.exe/);
  assert.match(installTaskPs1, /\[string\]\$NodeExe = ""/);

  // resolveWindowsNodeExecutable 单元测试
  const resolvedFallback = resolveWindowsNodeExecutable({
    execPath: '',
    env: {
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    },
    existsSyncImpl: (p) => String(p).endsWith('Programs\\nodejs\\node.exe'),
  });
  assert.match(resolvedFallback, /Programs[\\/]nodejs[\\/]node\.exe$/);

  // P0-2: 未解压压缩包预览窗拦截提示
  assert.match(winCmd, /if not exist "%REPO_DIR%\\bin\\feishu-harness-bot\.mjs" goto :not_extracted/);
  assert.match(winCmd, /if not exist "%REPO_DIR%\\package\.json" goto :not_extracted/);
  const decodedCmd = decodeChrW(winCmd).replace(/"\s*\^?&\s*"/g, '');
  assert.match(decodedCmd, /全.*部.*解.*压.*缩/);

  assert.match(rootVbs, /If Not fso\.FileExists\(pkgJson\) Or Not fso\.FileExists\(binScript\)/);
  const decodedVbs = decodeChrW(rootVbs).replace(/"\s*&\s*"/g, '');
  assert.match(decodedVbs, /全.*部.*解.*压.*缩/);
  assert.equal(rootVbs.includes('""" & entryScript & """'), true);
});

test('7. P0-3 & P2-1：macOS/Linux 写入 bot.pid、真停止、LaunchAgent/systemd 自启与真实 autostartEnabled', async () => {
  const tempRoot = makeTempDir('feishu-mac-ctrl-');
  const fakeHome = path.join(tempRoot, 'home');
  const projectDir = path.join(tempRoot, 'app');
  fs.mkdirSync(path.join(projectDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'logs'), { recursive: true });

  try {
    // 7A. macOS 场景：autoStartOnBoot=true 由 launchctl bootstrap 单次拉起（绝不重复直启碰撞 18920），stop 先 bootout 防复活
    const macSpawns = [];
    const killedSignals = [];
    let alivePid = 0;
    let mcpUp = false;

    const macCtrl = createServiceController({
      projectRoot: projectDir,
      platform: 'darwin',
      homeDir: fakeHome,
      execPath: '/opt/homebrew/bin/node',
      getUidImpl: () => 502,
      stopPollIntervalMs: 10,
      stopPollTimeoutMs: 500,
      portReleaseTimeoutMs: 200,
      isPidAliveImpl: (pid) => pid > 0 && pid === alivePid,
      killPidImpl: (pid, signal) => {
        killedSignals.push({ pid, signal });
        if (pid === alivePid) {
          alivePid = 0;
          mcpUp = false;
        }
      },
      fetchImpl: async () => {
        if (!mcpUp) throw new Error('ECONNREFUSED');
        return {
          ok: true,
          async json() {
            return { ok: true, instanceRootHash: computeInstanceRootHash(projectDir), pid: alivePid };
          },
        };
      },
      spawnImpl: (cmd, args) => {
        macSpawns.push({ cmd, args });
        const child = makeFakeChild(cmd === 'launchctl' ? 81234 : 81235);
        if (cmd === 'launchctl') {
          if (args[0] === 'bootstrap') {
            alivePid = 81234;
            mcpUp = true;
            fs.writeFileSync(path.join(projectDir, 'data', 'bot.pid'), '81234\n', 'utf8');
          }
          queueMicrotask(() => child.emit('exit', 0, null));
        } else {
          alivePid = 81235;
          mcpUp = true;
        }
        return child;
      },
    });

    const plistPath = path.join(fakeHome, 'Library', 'LaunchAgents', 'com.feishu-harness-bot.plist');
    const started = await macCtrl.startBackground({ autoStartOnBoot: true });
    assert.equal(started.running, true);
    assert.equal(started.startedViaTask, true);
    assert.equal(started.pid, 81234);
    assert.equal(started.autostartEnabled, true);
    assert.equal(fs.existsSync(plistPath), true, 'macOS 应写入真实 LaunchAgent plist');
    assert.equal(fs.readFileSync(path.join(projectDir, 'data', 'bot.pid'), 'utf8').trim(), '81234');
    assert.equal(
      macSpawns.some((c) => c.cmd === 'launchctl' && c.args[0] === 'bootstrap' && c.args[1] === 'gui/502'),
      true,
    );
    assert.equal(
      macSpawns.some((c) => c.cmd !== 'launchctl'),
      false,
      'launchctl bootstrap 成功后绝不得重复直启 node 导致端口碰撞',
    );

    const statusOn = await macCtrl.getStatus();
    assert.equal(statusOn.running, true);
    assert.equal(statusOn.pid, 81234);
    assert.equal(statusOn.autostartEnabled, true);
    assert.equal(statusOn.autostartSupported, true);

    const spawnsBeforeStop = macSpawns.length;
    const stopped = await macCtrl.stop();
    assert.equal(stopped.running, false);
    assert.equal(
      macSpawns.slice(spawnsBeforeStop).some((c) => c.cmd === 'launchctl' && c.args[0] === 'bootout'),
      true,
      'stop() 应先 launchctl bootout 防止 KeepAlive 瞬间复活进程',
    );
    assert.equal(killedSignals.some((k) => k.pid === 81234 && k.signal === 'SIGTERM'), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'data', 'bot.pid')), false);
    assert.equal(fs.existsSync(plistPath), true, '仅暂停服务时应保留 plist 不破坏自启偏好');

    // autoStartOnBoot: false 时走直启并写 bot.pid
    const directStarted = await macCtrl.startBackground({ autoStartOnBoot: false });
    assert.equal(directStarted.startedViaTask, false);
    assert.equal(directStarted.pid, 81235);
    assert.equal(fs.readFileSync(path.join(projectDir, 'data', 'bot.pid'), 'utf8').trim(), '81235');
    await macCtrl.stop();

    // 关闭开机自启后，刷新 getStatus 应真实反映 autostartEnabled: false
    const disabledBoot = await macCtrl.syncAutostart({ autoStartOnBoot: false });
    assert.equal(disabledBoot.autostartEnabled, false);
    assert.equal(fs.existsSync(plistPath), false);
    const statusOff = await macCtrl.getStatus();
    assert.equal(statusOff.autostartEnabled, false);

    // 验证 plist 与 systemd 单元模板格式
    const plistXml = buildMacOsLaunchAgentPlist({ projectRoot: projectDir, nodeExe: '/usr/local/bin/node' });
    assert.match(plistXml, /<string>com\.feishu-harness-bot<\/string>/);
    assert.match(plistXml, /<string>--daemon<\/string>/);
    const unitText = buildLinuxSystemdUnit({ projectRoot: projectDir, nodeExe: '/usr/bin/node' });
    assert.match(unitText, /ExecStart="\/usr\/bin\/node"/);
    assert.match(unitText, /WantedBy=default\.target/);

    // 7B. Linux 不支持 systemctl --user 时明确返回 autostartSupported: false
    const linuxNoSystemdCtrl = createServiceController({
      projectRoot: projectDir,
      platform: 'linux',
      homeDir: fakeHome,
      systemdAvailableImpl: async () => false,
    });
    const linuxRes = await linuxNoSystemdCtrl.syncAutostart({ autoStartOnBoot: true });
    assert.equal(linuxRes.ok, false);
    assert.equal(linuxRes.autostartSupported, false);
    assert.equal(linuxRes.autostartEnabled, false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('8. P1-1 & P1-3：持久化本机口令、/healthz 异目录 instanceRootHash 防串台与一键彻底卸载', async () => {
  const tempRoot = makeTempDir('feishu-takeover-');
  const dirA = path.join(tempRoot, 'folder-a');
  const dirB = path.join(tempRoot, 'folder-b');
  fs.mkdirSync(path.join(dirA, 'data'), { recursive: true });
  fs.mkdirSync(path.join(dirB, 'data'), { recursive: true });

  // 8A. getOrCreatePersistentSetupToken 重启复读不变
  const firstTok = getOrCreatePersistentSetupToken(path.join(dirA, 'data'));
  const secondTok = getOrCreatePersistentSetupToken(path.join(dirA, 'data'));
  assert.equal(firstTok.created, true);
  assert.equal(secondTok.created, false);
  assert.equal(firstTok.token, secondTok.token);
  assert.equal(firstTok.token.length >= 32, true);
  assert.equal(fs.existsSync(path.join(dirA, 'data', 'onboarding-token.secret')), true);

  // 8B. 真实启动一个 dirA 的 Doubao MCP Server，验证 /healthz 返回 instanceRootHash 与 pid
  const mcpServer = createDoubaoMcpServer({
    host: '127.0.0.1',
    port: 0,
    projectRoot: dirA,
  });
  const addr = await mcpServer.start();

  try {
    const resp = await fetch(`${addr.url}/healthz`);
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.ok, true);
    assert.equal(body.instanceRootHash, computeMcpRootHash(dirA));
    assert.equal(body.instanceRootHash, computeInstanceRootHash(dirA));
    assert.equal(body.pid, process.pid);

    // dirB 的控制器探测到 dirA 实例 -> 识别为 foreignInstance 且不误判自己正在运行
    const killed = [];
    let foreignAlive = true;
    const ctrlB = createServiceController({
      projectRoot: dirB,
      platform: 'win32',
      mcpPort: addr.port,
      stopPollIntervalMs: 10,
      portReleaseTimeoutMs: 120,
      fetchImpl: async () => {
        if (!foreignAlive) throw new Error('ECONNREFUSED');
        return {
          ok: true,
          async json() {
            return {
              ok: true,
              service: 'feishu-harness-doubao-mcp',
              instanceRootHash: computeInstanceRootHash(dirA),
              pid: 55512,
            };
          },
        };
      },
      killPidImpl: (pid, sig) => {
        killed.push({ pid, sig });
        if (pid === 55512) foreignAlive = false;
      },
      spawnImpl: () => {
        const c = makeFakeChild(91000);
        queueMicrotask(() => c.emit('exit', 0, null));
        return c;
      },
    });

    const statusB = await ctrlB.getStatus();
    assert.equal(statusB.foreignInstance, true);
    assert.equal(statusB.running, false, '异目录实例不得误报为当前目录运行中');
    assert.equal(statusB.foreignPid, 55512);

    const takeover = await ctrlB.takeoverForeignInstance();
    assert.equal(takeover.tookOver, true);
    assert.equal(takeover.released, true);
    assert.equal(killed.some((k) => k.pid === 55512 && k.sig === 'SIGTERM'), true);

    // 8C. uninstallAll 一次性停止隧道、setup-web、bot 并卸载全部 3 个 Windows 计划任务
    let tunnelStopCalled = false;
    let closeSetupWebCalled = false;
    const uninstallSpawns = [];
    const ctrlUninstall = createServiceController({
      projectRoot: dirB,
      platform: 'win32',
      spawnImpl: (cmd, args) => {
        uninstallSpawns.push({ cmd, args });
        const c = makeFakeChild(92000);
        queueMicrotask(() => c.emit('exit', 0, null));
        return c;
      },
    });
    const unRes = await ctrlUninstall.uninstallAll({
      tunnelManager: {
        async stop() {
          tunnelStopCalled = true;
        },
      },
      onCloseSetupWeb: async () => {
        closeSetupWebCalled = true;
      },
    });
    assert.equal(unRes.ok, true);
    assert.equal(tunnelStopCalled, true);
    assert.equal(closeSetupWebCalled, true);
    assert.deepEqual(unRes.removedTasks, [...WINDOWS_SCHEDULED_TASKS]);

    // 校验 ops/uninstall-task.ps1 与 停止并卸载飞书助手.cmd 覆盖全部 3 个计划任务且纯 ASCII
    const uninstallPs1 = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'uninstall-task.ps1'), 'utf8');
    for (const taskName of WINDOWS_SCHEDULED_TASKS) {
      assert.equal(uninstallPs1.includes(taskName), true, `ops/uninstall-task.ps1 必须卸载 ${taskName}`);
    }
    const uninstallCmdBuf = fs.readFileSync(path.join(REPO_ROOT, '停止并卸载飞书助手.cmd'));
    for (let i = 0; i < uninstallCmdBuf.length; i += 1) {
      assert.equal(uninstallCmdBuf[i] <= 0x7f, true, '停止并卸载飞书助手.cmd 必须纯 ASCII');
    }
    assert.match(uninstallCmdBuf.toString('ascii'), /ops\\uninstall-task\.ps1/);
  } finally {
    await mcpServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('9. P1-4 & P2-6：语音权限模板补齐与文档命令按钮对齐', () => {
  const permJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'ops', 'feishu-permissions.json'), 'utf8'),
  );
  assert.equal(
    permJson.scopes.tenant.includes('speech_to_text:speech'),
    true,
    'ops/feishu-permissions.json 必须包含 speech_to_text:speech',
  );

  const setupGuide = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'SETUP-GUIDE.md'), 'utf8');
  assert.match(setupGuide, /npm run setup:cli/);
  assert.match(setupGuide, /speech_to_text:speech/);
  assert.match(setupGuide, /停止并卸载飞书助手\.cmd/);

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.match(readme, /启动飞书助手\.cmd/);
  assert.match(readme, /启动飞书助手\.command/);
  assert.match(readme, /停止并卸载飞书助手\.cmd/);
  assert.match(readme, /直接用当前浏览器授权/);
  assert.match(readme, /连接并启动助手/);
  assert.match(readme, /连进飞书「豆包工作」（可选）/);
  assert.match(readme, /装进豆包工作/);

  const agentsDoc = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  assert.match(agentsDoc, /直接用当前浏览器授权/);
  assert.match(agentsDoc, /连接并启动助手/);
  assert.match(agentsDoc, /连进飞书「豆包工作」（可选）/);
  assert.match(agentsDoc, /装进豆包工作/);
  assert.match(agentsDoc, /停止并卸载飞书助手\.cmd/);
});
