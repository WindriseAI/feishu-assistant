import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AgyRunner } from '../src/agy-runner.mjs';
import { buildHarnessArgs, runHarnessTask } from '../src/harnesses/adapters.mjs';
import { getApiProviderPreset } from '../src/harnesses/custom-store.mjs';
import { buildOnboardingWebServer, launchSetupWebBackground } from '../src/index.mjs';
import { verifyFeishuCredentials } from '../src/onboarding/qr-registration.mjs';
import {
  computeInstanceRootHash,
  createServiceController,
  getOrCreatePersistentSetupToken,
} from '../src/onboarding/service-controller.mjs';
import { bootOnboardingClient } from '../src/onboarding/ui-client.mjs';
import { API_PRESETS, OWNER_COPY } from '../src/onboarding/ui-page.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';
import { ReportScheduler } from '../src/scheduler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'feishu-b1-b12-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeChild(pid = 91000) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end() {}, write() {} };
  child.unref = () => {};
  child.kill = () => {};
  return child;
}

async function openAuthedWebSession(web) {
  const { url, setupUrl } = web.getAddress();
  const pageResp = await fetch(setupUrl);
  assert.equal(pageResp.status, 200);
  const html = await pageResp.text();
  const cookieHeader = (pageResp.headers.get('set-cookie') || '').split(';')[0];
  const csrfMatch = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  assert.ok(cookieHeader && csrfMatch?.[1], '应成功签发 Cookie 与 CSRF 令牌');
  const csrf = csrfMatch[1];

  return {
    baseUrl: url,
    cookieHeader,
    csrf,
    html,
    headers: {
      Cookie: cookieHeader,
      'X-CSRF-Token': csrf,
      Origin: url,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
  };
}

test('B1：12 个前端预设 ID 与后端 100% 对齐 + 别名兼容 + 本地免密 Ollama 零 Authorization 头接入', async () => {
  assert.equal(API_PRESETS.length, 12);
  for (const preset of API_PRESETS) {
    const resolved = getApiProviderPreset(preset.id);
    assert.ok(resolved, `预设 ${preset.id} (${preset.label}) 必须在 custom-store 中存在`);
  }
  assert.equal(getApiProviderPreset('bailian')?.id, 'dashscope');
  assert.equal(getApiProviderPreset('ark')?.id, 'volces-ark');
  assert.equal(getApiProviderPreset('kimi')?.id, 'moonshot');
  assert.equal(getApiProviderPreset('custom')?.id, 'custom-openai');

  // 起一个真实本机环回假 Ollama 接口，验证免密添加成功且不发空 Authorization 头
  let capturedAuthHeader = 'UNSET';
  const mockOllama = http.createServer((req, res) => {
    capturedAuthHeader = req.headers.authorization;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ id: 'qwen2.5-coder' }],
        choices: [{ message: { content: 'ok' } }],
      }),
    );
  });
  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const { port: ollamaPort } = mockOllama.address();

  const tempDir = makeTempDir('b1-ollama-');
  const web = createOnboardingWebServer({
    projectRoot: tempDir,
    dataDir: path.join(tempDir, 'data'),
    configFilePath: path.join(tempDir, '.env'),
    port: 0,
    discoverHarnesses: async () => [],
  });

  try {
    await web.start();
    const sess = await openAuthedWebSession(web);
    const resp = await fetch(`${sess.baseUrl}/api/harnesses/custom`, {
      method: 'POST',
      headers: sess.headers,
      body: JSON.stringify({
        action: 'add-api',
        presetId: 'custom-openai',
        label: '本机 Ollama',
        baseUrl: `http://127.0.0.1:${ollamaPort}/v1`,
        model: 'qwen2.5-coder',
        apiKey: '',
      }),
    });
    const payload = await resp.json();
    assert.equal(resp.status, 200, `本地免密接口应允许空密钥：${JSON.stringify(payload)}`);
    assert.equal(payload.ok, true);
    assert.equal(payload.entry?.ready, true);
    assert.equal(capturedAuthHeader, undefined, '空密钥发请求时不得携带空 Authorization 头');
  } finally {
    await web.close();
    if (typeof mockOllama.closeAllConnections === 'function') mockOllama.closeAllConnections();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('B2：buildOnboardingWebServer 正确解包持久口令 + 重启后已开标签页刷新与接口调用零 401/403', async () => {
  const tempDir = makeTempDir('b2-persist-');
  const dataDir = path.join(tempDir, 'data');
  const envPath = path.join(tempDir, '.env');
  const persisted = getOrCreatePersistentSetupToken(dataDir);
  assert.equal(typeof persisted.token, 'string');
  assert.ok(persisted.token.length >= 32);

  const server1 = buildOnboardingWebServer({
    projectRoot: tempDir,
    config: { dataDir, doubaoMcpPort: 18920, doubaoMcpHost: '127.0.0.1' },
    configFilePath: envPath,
    port: 0,
  });

  let savedCookie = '';
  let savedCsrf = '';
  try {
    await server1.start();
    const { setupUrl } = server1.getAddress();
    assert.ok(setupUrl.includes(`token=${persisted.token}`), '真实主入口应解包 .token 字符串而非传对象');
    const sess = await openAuthedWebSession(server1);
    savedCookie = sess.cookieHeader;
    savedCsrf = sess.csrf;
    assert.match(savedCookie, /^feishu_onboarding_sid=v1\./, '会话 Cookie 应使用无状态 HMAC 签名格式');
  } finally {
    await server1.close();
  }

  // 重启到全新实例（内存 Map 为空），沿用旧 Cookie 与旧 CSRF 令牌
  const server2 = buildOnboardingWebServer({
    projectRoot: tempDir,
    config: { dataDir, doubaoMcpPort: 18920, doubaoMcpHost: '127.0.0.1' },
    configFilePath: envPath,
    port: 0,
  });
  try {
    await server2.start();
    const { url } = server2.getAddress();

    // 1) 刷新配置页（无 ?token=，仅凭旧 Cookie）零 401
    const reloadResp = await fetch(`${url}/setup`, {
      headers: { Cookie: savedCookie },
    });
    assert.equal(reloadResp.status, 200, '配置服务重启后凭旧签名 Cookie 刷新页面不得报 401');

    // 2) 已打开的旧标签页直接调 GET /api/state 零 401/403
    const stateResp = await fetch(`${url}/api/state`, {
      headers: {
        Cookie: savedCookie,
        'X-CSRF-Token': savedCsrf,
        Origin: url,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(stateResp.status, 200, '重启后旧标签页直接调 /api/state 不得报 401/403');

    // 3) 已打开的旧标签页直接发 POST 写操作零 403
    const postResp = await fetch(`${url}/api/settings/preferences`, {
      method: 'POST',
      headers: {
        Cookie: savedCookie,
        'X-CSRF-Token': savedCsrf,
        Origin: url,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ defaultDmMode: 'chat' }),
    });
    assert.equal(postResp.status, 200, '重启后旧标签页直接发 POST 不得报 403');
  } finally {
    await server2.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('B3：Linux systemd enable --now 禁止重复直启，stop() 先 systemctl stop 防复活', async () => {
  const tempRoot = makeTempDir('b3-linux-');
  const fakeHome = path.join(tempRoot, 'home');
  const projectDir = path.join(tempRoot, 'app');
  fs.mkdirSync(path.join(projectDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'logs'), { recursive: true });

  const spawns = [];
  let alivePid = 0;
  try {
    const ctrl = createServiceController({
      projectRoot: projectDir,
      platform: 'linux',
      homeDir: fakeHome,
      execPath: '/usr/bin/node',
      systemdAvailableImpl: async () => true,
      stopPollIntervalMs: 10,
      stopPollTimeoutMs: 200,
      portReleaseTimeoutMs: 100,
      isPidAliveImpl: (pid) => pid > 0 && pid === alivePid,
      killPidImpl: (pid) => {
        if (pid === alivePid) alivePid = 0;
      },
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      spawnImpl: (cmd, args) => {
        spawns.push({ cmd, args });
        const child = makeFakeChild(92001);
        if (cmd === 'systemctl') {
          if (args.includes('enable') && args.includes('--now')) {
            alivePid = 92001;
            fs.writeFileSync(path.join(projectDir, 'data', 'bot.pid'), '92001\n', 'utf8');
          }
          queueMicrotask(() => child.emit('exit', 0, null));
        }
        return child;
      },
    });

    const startRes = await ctrl.startBackground({ autoStartOnBoot: true });
    assert.equal(startRes.startedViaTask, true);
    assert.equal(startRes.pid, 92001);
    assert.equal(
      spawns.some((s) => s.cmd !== 'systemctl'),
      false,
      'Linux systemctl enable --now 成功后不得再重复直启 node',
    );

    const beforeStop = spawns.length;
    const stopRes = await ctrl.stop();
    assert.equal(stopRes.running, false);
    assert.equal(
      spawns.slice(beforeStop).some((s) => s.cmd === 'systemctl' && s.args.includes('stop')),
      true,
      'Linux stop() 必须先执行 systemctl --user stop 防止 Restart=on-failure 复活进程',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('B4：ReportScheduler 30 天磁盘清理在主入口真实启用', () => {
  const tempDir = makeTempDir('b4-gc-');
  try {
    const scheduler = new ReportScheduler({
      dataDir: tempDir,
      store: { listAllBugs: () => [] },
      runner: { cleanupWorktree: async () => {} },
    });
    assert.equal(scheduler.enableStorageGc, true, '传入 dataDir/store/runner 后 enableStorageGc 必须为 true');

    const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.mjs'), 'utf8');
    const schedBlock = indexSrc.slice(indexSrc.indexOf('new ReportScheduler('), indexSrc.indexOf('const cronManager'));
    assert.ok(schedBlock.includes('dataDir: config.dataDir'), 'src/index.mjs 必须给 ReportScheduler 传 dataDir');
    assert.ok(/\bstore\b/.test(schedBlock), 'src/index.mjs 必须给 ReportScheduler 传 store');
    assert.ok(/\brunner\b/.test(schedBlock), 'src/index.mjs 必须给 ReportScheduler 传 runner');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('B5：海外 CLI 自动注入系统代理并保留飞书 NO_PROXY，国内 CLI 不强注代理', async () => {
  // 起一个存活的本机 TCP 端口充当系统代理，防止被 sanitizeDeadLocalProxyEnv 剔除
  const fakeProxy = net.createServer((sock) => sock.end());
  await new Promise((resolve) => fakeProxy.listen(0, '127.0.0.1', resolve));
  const { port: proxyPort } = fakeProxy.address();

  const mockRegQuery = () =>
    [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      `    ProxyServer    REG_SZ    127.0.0.1:${proxyPort}`,
    ].join('\r\n');

  let capturedClaudeEnv = null;
  let capturedQwenEnv = null;

  try {
    await runHarnessTask({
      harnessId: 'claude',
      mode: 'chat',
      prompt: 'hi',
      env: { PATH: process.env.PATH || '' },
      platform: 'win32',
      useSystemProxy: true,
      proxyExecFileSync: mockRegQuery,
      binaryPath: 'claude',
      spawnImpl: (_cmd, _args, opts) => {
        capturedClaudeEnv = opts.env;
        const child = makeFakeChild(93001);
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify({ result: 'hello' })));
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    assert.equal(capturedClaudeEnv?.HTTPS_PROXY, `http://127.0.0.1:${proxyPort}`);
    assert.ok(String(capturedClaudeEnv?.NO_PROXY || '').includes('open.feishu.cn'));

    await runHarnessTask({
      harnessId: 'qwen',
      mode: 'chat',
      prompt: 'hi',
      env: { PATH: process.env.PATH || '' },
      platform: 'win32',
      useSystemProxy: true,
      proxyExecFileSync: mockRegQuery,
      binaryPath: 'qwen',
      spawnImpl: (_cmd, _args, opts) => {
        capturedQwenEnv = opts.env;
        const child = makeFakeChild(93002);
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('ok'));
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    assert.equal(capturedQwenEnv?.HTTPS_PROXY, undefined, '国内 CLI 不应注入系统代理');
  } finally {
    await new Promise((resolve) => fakeProxy.close(resolve));
  }
});

test('B6：Windows launchSetupWebBackground 透传 --node-exe process.execPath 给 VBS', async () => {
  const tempDir = makeTempDir('b6-vbs-');
  const opsDir = path.join(tempDir, 'ops');
  const dataDir = path.join(tempDir, 'data');
  fs.mkdirSync(opsDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(opsDir, 'start-setup-web-hidden.vbs'), "' dummy vbs\n", 'utf8');

  const stateFile = path.join(dataDir, 'onboarding-web.json');
  const spawnedCalls = [];

  try {
    await launchSetupWebBackground({
      projectRoot: tempDir,
      runtimeStateFile: stateFile,
      platform: 'win32',
      args: { port: 18921, appId: '', openBrowser: false },
      pollIntervalMs: 20,
      pollTimeoutMs: 500,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { ok: true, status: 'ok', service: 'feishu-onboarding-web', port: 18921 };
        },
      }),
      spawnImpl: (cmd, args) => {
        spawnedCalls.push({ cmd, args });
        const child = makeFakeChild(94001);
        if (String(cmd).toLowerCase().includes('wscript')) {
          fs.writeFileSync(
            stateFile,
            JSON.stringify({
              pid: process.pid,
              host: '127.0.0.1',
              port: 18921,
              url: 'http://127.0.0.1:18921',
              setupUrl: 'http://127.0.0.1:18921/setup?token=testtoken1234567890',
            }),
            'utf8',
          );
        }
        queueMicrotask(() => child.emit('exit', cmd === 'powershell.exe' ? 1 : 0, null));
        return child;
      },
    });

    const wscriptCall = spawnedCalls.find((c) => String(c.cmd).toLowerCase().includes('wscript'));
    assert.ok(wscriptCall, '应回退或通过 wscript.exe 调用 start-setup-web-hidden.vbs');
    const idx = wscriptCall.args.indexOf('--node-exe');
    assert.ok(idx >= 0, '调用 start-setup-web-hidden.vbs 必须传 --node-exe');
    assert.equal(wscriptCall.args[idx + 1], process.execPath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('B7 / B8 / B9 / B10：autostart 真实态渲染、强刷注册表 PATH、网页卸载与接管、ask-why 调真实 AI 及自定义 CLI 归入 bindings', async () => {
  const tempDir = makeTempDir('b7-b10-');
  const dataDir = path.join(tempDir, 'data');
  const fakeCliPath = path.join(tempDir, process.platform === 'win32' ? 'myagent.cmd' : 'myagent');
  fs.writeFileSync(fakeCliPath, 'echo hi\n', 'utf8');

  const discoverCalls = [];
  const startOrRestartCalls = [];
  let uninstallCalled = false;
  let aiInvoked = false;

  const web = createOnboardingWebServer({
    projectRoot: tempDir,
    dataDir,
    configFilePath: path.join(tempDir, '.env'),
    // 全部卸载会顺带移除豆包本机技能，测试必须指向临时用户目录，绝不能碰真实用户目录。
    localSkillHomeDir: path.join(tempDir, 'fake-home'),
    port: 0,
    discoverHarnesses: async (opts) => {
      discoverCalls.push(opts);
      return [{ id: 'agy', name: 'Antigravity', installed: true, ready: true }];
    },
    runHarnessTask: async ({ harnessId, prompt }) => {
      aiInvoked = true;
      assert.equal(harnessId, 'agy');
      assert.ok(prompt.includes('mytool'));
      return { ok: true, text: '已经帮你查过了，点击手动指定路径就能启用。' };
    },
    serviceController: {
      async getStatus() {
        return { running: true, autostartEnabled: false, autostartSupported: false };
      },
      async startBackground(opts) {
        startOrRestartCalls.push({ op: 'start', opts });
        return { running: true, autostartEnabled: false, autostartSupported: false };
      },
      async restart(opts) {
        startOrRestartCalls.push({ op: 'restart', opts });
        return { running: true, autostartEnabled: false, autostartSupported: false };
      },
      async stop() {
        return { running: false, autostartEnabled: false, autostartSupported: false };
      },
      async uninstallAll() {
        uninstallCalled = true;
        return {
          ok: true,
          running: false,
          autostartEnabled: false,
          removedTasks: ['FeishuAgyBot'],
          message: '已停止全部后台服务并清理开机自启',
        };
      },
    },
  });

  try {
    await web.start();
    const sess = await openAuthedWebSession(web);

    // B7: SSR 与 /api/state 真实同步 autostartEnabled=false & autostartSupported=false
    assert.match(sess.html, /id="autostartRow" class="check-row" hidden/);
    assert.match(sess.html, /id="inputAutostart" type="checkbox" disabled/);
    assert.equal(sess.html.includes('id="inputAutostart" type="checkbox" checked'), false);
    assert.ok(sess.html.includes('id="armUninstall"') && sess.html.includes('id="btnUninstall"'));
    assert.equal(/\bstyle\s*=/i.test(sess.html), false);

    // B8: refresh=1 透传 refreshWindowsPath: true
    discoverCalls.length = 0;
    const stateResp = await fetch(`${sess.baseUrl}/api/state?refresh=1`, { headers: sess.headers });
    const stateData = await stateResp.json();
    assert.equal(stateResp.status, 200);
    assert.equal(stateData.autostartEnabled, false);
    assert.equal(stateData.autostartSupported, false);
    assert.equal(discoverCalls.some((c) => c && c.refreshWindowsPath === true), true);

    // B9: restart 默认透传 takeoverForeign: true + /api/service/uninstall 调通
    const restartResp = await fetch(`${sess.baseUrl}/api/service/restart`, {
      method: 'POST',
      headers: sess.headers,
      body: JSON.stringify({}),
    });
    assert.equal(restartResp.status, 200);
    assert.equal(startOrRestartCalls.at(-1)?.opts?.takeoverForeign, true);

    const uninstallResp = await fetch(`${sess.baseUrl}/api/service/uninstall`, {
      method: 'POST',
      headers: sess.headers,
      body: JSON.stringify({}),
    });
    const uninstallJson = await uninstallResp.json();
    assert.equal(uninstallResp.status, 200);
    assert.equal(uninstallJson.ok, true);
    assert.equal(uninstallCalled, true);

    // B10-1: ask-why 走真实 runHarnessTask 返回 usedAi: true
    const askResp = await fetch(`${sess.baseUrl}/api/harnesses/ask-why`, {
      method: 'POST',
      headers: sess.headers,
      body: JSON.stringify({ name: 'mytool' }),
    });
    const askJson = await askResp.json();
    assert.equal(askResp.status, 200);
    assert.equal(aiInvoked, true);
    assert.equal(askJson.usedAi, true);
    assert.equal(askJson.fallbackUsed, false);

    // B10-2: 绑定非内置自定义 CLI 归入 bindings（不混入 providers）且能以 kind: 'binding' 删除
    const bindResp = await fetch(`${sess.baseUrl}/api/harnesses/custom`, {
      method: 'POST',
      headers: sess.headers,
      body: JSON.stringify({ action: 'bind', path: fakeCliPath }),
    });
    const bindJson = await bindResp.json();
    assert.equal(bindResp.status, 200);
    const boundId = bindJson.entry?.id;
    assert.ok(boundId);
    assert.equal(
      (bindJson.harnessHelp?.bindings || []).some((b) => b.id === boundId),
      true,
      '自定义 CLI 应归入 Tab 2 bindings',
    );
    assert.equal(
      (bindJson.harnessHelp?.providers || []).some((p) => p.id === boundId),
      false,
      '自定义 CLI 不应混入 Tab 3 providers',
    );

    const rmResp = await fetch(`${sess.baseUrl}/api/harnesses/custom`, {
      method: 'POST',
      headers: sess.headers,
      body: JSON.stringify({ action: 'remove', kind: 'binding', id: boundId }),
    });
    const rmJson = await rmResp.json();
    assert.equal(rmResp.status, 200);
    assert.equal((rmJson.harnessHelp?.bindings || []).some((b) => b.id === boundId), false);

    // 确认前端代码接入了 armUninstall 与 autostartRow
    const clientSrc = bootOnboardingClient.toString();
    assert.ok(clientSrc.includes("apiPost('/api/service/uninstall'"));
    assert.ok(clientSrc.includes('el.autostartRow.hidden'));
  } finally {
    await web.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('B11：ProcessWatchdog 传入 patchCard + 群聊只读硬沙箱参数透传到 codex / claude / gemini', async () => {
  const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.mjs'), 'utf8');
  const wdBlock = indexSrc.slice(indexSrc.indexOf('new ProcessWatchdog('), indexSrc.indexOf('let bot;'));
  assert.ok(wdBlock.includes('patchCard:'), 'src/index.mjs 必须向 ProcessWatchdog 传入 patchCard');

  const codexGroup = buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'hi', isGroup: true, allowEdits: false });
  assert.ok(codexGroup.args.includes('--sandbox') && codexGroup.args.includes('read-only'));
  const codexDm = buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'hi', isGroup: false, allowEdits: false });
  assert.equal(codexDm.args.includes('--sandbox'), false);

  const claudeGroup = buildHarnessArgs({ harnessId: 'claude', mode: 'chat', prompt: 'hi', isGroup: true, allowEdits: false });
  assert.ok(claudeGroup.args.includes('--permission-mode') && claudeGroup.args.includes('plan'));

  const geminiGroup = buildHarnessArgs({ harnessId: 'gemini', mode: 'chat', prompt: 'hi', isGroup: true, allowEdits: false });
  assert.ok(geminiGroup.args.includes('--approval-mode=plan'));

  // 端到端验证 AgyRunner.chat 把 isGroup 与 allowEdits 透传给 runHarnessTaskImpl
  let receivedOpts = null;
  const runner = new AgyRunner(
    { defaultWorkDir: os.tmpdir(), chatAllowEdits: false, agyChatTimeout: '30s' },
    {
      harnesses: [{ id: 'codex', installed: true, ready: true }],
      defaultHarnessId: 'codex',
      runHarnessTask: async (opts) => {
        receivedOpts = opts;
        return { ok: true, text: 'ok', nativeSessionId: '', usage: null, quotaExhausted: false, authRequired: false };
      },
    },
  );
  await runner.chat({ prompt: '群里问一下', harnessId: 'codex', isGroup: true, allowEdits: false });
  assert.equal(receivedOpts?.isGroup, true);
  assert.equal(receivedOpts?.allowEdits, false);
});

test('B12：未开机器人能力拦断、认领来源文案全覆盖、unbox 零行内样式、错误提示零英文术语、文档补全 macOS 指引', async () => {
  // B12-1: /bot/v3/info 返回未启用机器人能力时拦断并给清晰中文指引
  const notEnabledRes = await verifyFeishuCredentials({
    appId: 'cli_no_bot_0001',
    appSecret: 'sec_no_bot_0001',
    fetchImpl: async (url) => {
      if (url.endsWith('/open-apis/bot/v3/info')) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ code: 10012, msg: 'bot not enabled' });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ code: 0, tenant_access_token: 't-secret-token', expire: 7200 });
        },
      };
    },
  });
  assert.equal(notEnabledRes.ok, false);
  assert.equal(notEnabledRes.code, 'bot_not_enabled');
  assert.ok(notEnabledRes.message.includes('机器人'));

  // B12-2: 3 份文档均含 macOS 启动飞书助手.command 与拦截放行指引
  for (const rel of [
    'docs/BEGINNER-SETUP.md',
    'skill/feishu-harness-bot/SKILL.md',
    'skill/feishu-harness-bot/references/feishu-oneclick-setup.md',
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(content.includes('启动飞书助手.command'), `${rel} 应含 macOS 双击入口`);
    assert.ok(content.includes('仍要打开'), `${rel} 应含 macOS 首次拦截放行步骤`);
  }

  // B12-3: boundVia 映射全量覆盖
  for (const key of ['first_dm', 'qr', 'qr_register', 'pairing', 'rebind_code', 'manual', 'env_seed']) {
    assert.ok(OWNER_COPY.boundVia[key], `OWNER_COPY.boundVia 缺少 ${key}`);
  }

  // B12-4: unbox-bootstrap.mjs 零 .style. 与零 style=
  const unboxSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'onboarding', 'unbox-bootstrap.mjs'), 'utf8');
  assert.equal(/\.style\b/.test(unboxSrc), false, 'unbox-bootstrap.mjs 不得残留 .style. 写法');
  assert.equal(/\bstyle\s*=/i.test(unboxSrc), false, 'unbox-bootstrap.mjs 不得残留 style= 行内样式');
  assert.ok(unboxSrc.includes('<progress id="bar"'));

  // B12-5: qr-registration.mjs 与 web-server.mjs 用户报错消息不含生硬英文 App ID / App Secret
  const qrSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'onboarding', 'qr-registration.mjs'), 'utf8');
  assert.equal(/App ID|App Secret/.test(qrSrc), false, 'qr-registration.mjs 错误提示不应出现 App ID / App Secret');
  const webSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'onboarding', 'web-server.mjs'), 'utf8');
  assert.equal(/App ID|App Secret/.test(webSrc), false, 'web-server.mjs 错误提示不应出现 App ID / App Secret');
});

test('R1：无参重启（Windows / macOS / Linux）完整继承开机自启偏好且保持守护托管，显式 autostart:false 正常关闭', async () => {
  const tempRoot = makeTempDir('r1-autostart-');
  try {
    // 1) Windows 场景
    const winDir = path.join(tempRoot, 'win-app');
    fs.mkdirSync(path.join(winDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(winDir, 'ops'), { recursive: true });
    fs.writeFileSync(path.join(winDir, 'ops', 'install-task.ps1'), '# stub\n', 'utf8');
    fs.writeFileSync(path.join(winDir, 'ops', 'stop-bot.ps1'), '# stub\n', 'utf8');
    fs.writeFileSync(path.join(winDir, 'ops', 'start-hidden.vbs'), "' stub\n", 'utf8');

    const winSpawns = [];
    const winCtrl = createServiceController({
      projectRoot: winDir,
      platform: 'win32',
      stopPollIntervalMs: 10,
      stopPollTimeoutMs: 100,
      isPidAliveImpl: () => false,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      spawnImpl: (cmd, args) => {
        winSpawns.push({ cmd, args });
        const child = makeFakeChild(96001);
        queueMicrotask(() => child.emit('exit', 0, null));
        return child;
      },
    });

    const winInitial = await winCtrl.startBackground({ autoStartOnBoot: true });
    assert.equal(winInitial.autostartEnabled, true);
    assert.equal(winInitial.taskInstalled, true);

    const winRestarted = await winCtrl.restart({ takeoverForeign: true });
    assert.equal(winRestarted.autostartEnabled, true, 'Windows 无参重启必须继承 autostartEnabled: true');
    assert.equal(winRestarted.taskInstalled, true);
    const winStartNoArg = await winCtrl.startBackground({});
    assert.equal(winStartNoArg.autostartEnabled, true, 'Windows 无参 startBackground({}) 不得冲掉已有偏好');
    const winPrefsAfterInherit = JSON.parse(
      fs.readFileSync(path.join(winDir, 'data', 'onboarding-prefs.json'), 'utf8'),
    );
    assert.equal(winPrefsAfterInherit.autostartEnabled, true);

    const winDisabled = await winCtrl.restart({ autostart: false });
    assert.equal(winDisabled.autostartEnabled, false, '显式传 autostart: false 应正常关闭自启');
    const winPrefsAfterDisable = JSON.parse(
      fs.readFileSync(path.join(winDir, 'data', 'onboarding-prefs.json'), 'utf8'),
    );
    assert.equal(winPrefsAfterDisable.autostartEnabled, false);

    // 2) macOS 场景
    const macHome = path.join(tempRoot, 'mac-home');
    const macDir = path.join(tempRoot, 'mac-app');
    fs.mkdirSync(path.join(macDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(macDir, 'logs'), { recursive: true });
    const macSpawns = [];
    let macAlive = 0;

    const macCtrl = createServiceController({
      projectRoot: macDir,
      platform: 'darwin',
      homeDir: macHome,
      execPath: '/opt/homebrew/bin/node',
      getUidImpl: () => 501,
      stopPollIntervalMs: 10,
      stopPollTimeoutMs: 150,
      portReleaseTimeoutMs: 100,
      isPidAliveImpl: (pid) => pid > 0 && pid === macAlive,
      killPidImpl: (pid) => {
        if (pid === macAlive) macAlive = 0;
      },
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      spawnImpl: (cmd, args) => {
        macSpawns.push({ cmd, args });
        const child = makeFakeChild(cmd === 'launchctl' ? 96101 : 96102);
        if (cmd === 'launchctl') {
          if (args[0] === 'bootstrap') {
            macAlive = 96101;
            fs.writeFileSync(path.join(macDir, 'data', 'bot.pid'), '96101\n', 'utf8');
          }
          queueMicrotask(() => child.emit('exit', 0, null));
        } else {
          macAlive = 96102;
        }
        return child;
      },
    });

    await macCtrl.startBackground({ autoStartOnBoot: true });
    const macBeforeRestart = macSpawns.length;
    const macRestarted = await macCtrl.restart({ takeoverForeign: true });
    assert.equal(macRestarted.autostartEnabled, true, 'macOS 无参重启必须保持 autostartEnabled: true');
    assert.equal(macRestarted.startedViaTask, true, 'macOS 无参重启必须重新走 launchd 托管而非裸进程');
    const macRestartSpawns = macSpawns.slice(macBeforeRestart);
    assert.equal(
      macRestartSpawns.some((s) => s.cmd === 'launchctl' && s.args[0] === 'bootstrap'),
      true,
    );
    assert.equal(
      macRestartSpawns.some((s) => s.cmd !== 'launchctl'),
      false,
      'macOS 无参重启不得退化成脱离 launchd 的裸子进程',
    );

    const macDisabled = await macCtrl.restart({ autostart: false });
    assert.equal(macDisabled.autostartEnabled, false);
    assert.equal(macDisabled.startedViaTask, false);

    // 3) Linux 场景
    const linHome = path.join(tempRoot, 'lin-home');
    const linDir = path.join(tempRoot, 'lin-app');
    fs.mkdirSync(path.join(linDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(linDir, 'logs'), { recursive: true });
    const linSpawns = [];
    let linAlive = 0;

    const linCtrl = createServiceController({
      projectRoot: linDir,
      platform: 'linux',
      homeDir: linHome,
      execPath: '/usr/bin/node',
      systemdAvailableImpl: async () => true,
      stopPollIntervalMs: 10,
      stopPollTimeoutMs: 150,
      portReleaseTimeoutMs: 100,
      isPidAliveImpl: (pid) => pid > 0 && pid === linAlive,
      killPidImpl: (pid) => {
        if (pid === linAlive) linAlive = 0;
      },
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      spawnImpl: (cmd, args) => {
        linSpawns.push({ cmd, args });
        const child = makeFakeChild(cmd === 'systemctl' ? 96201 : 96202);
        if (cmd === 'systemctl') {
          if (args.includes('enable') && args.includes('--now')) {
            linAlive = 96201;
            fs.writeFileSync(path.join(linDir, 'data', 'bot.pid'), '96201\n', 'utf8');
          }
          queueMicrotask(() => child.emit('exit', 0, null));
        } else {
          linAlive = 96202;
        }
        return child;
      },
    });

    await linCtrl.startBackground({ autoStartOnBoot: true });
    const linBeforeRestart = linSpawns.length;
    const linRestarted = await linCtrl.restart({ takeoverForeign: true });
    assert.equal(linRestarted.autostartEnabled, true, 'Linux 无参重启必须保持 autostartEnabled: true');
    assert.equal(linRestarted.startedViaTask, true, 'Linux 无参重启必须重新走 systemd 托管而非裸进程');
    const linRestartSpawns = linSpawns.slice(linBeforeRestart);
    assert.equal(
      linRestartSpawns.some((s) => s.cmd === 'systemctl' && s.args.includes('enable') && s.args.includes('--now')),
      true,
    );
    assert.equal(
      linRestartSpawns.some((s) => s.cmd !== 'systemctl'),
      false,
      'Linux 无参重启不得退化成脱离 systemd 的裸子进程',
    );

    const linDisabled = await linCtrl.restart({ autostart: false });
    assert.equal(linDisabled.autostartEnabled, false);
    assert.equal(linDisabled.startedViaTask, false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('R2：bot.pid 缺失但 /healthz 返回本实例 PID 时，stop() 必须等待退出、必要时 SIGKILL 并等待 18920 端口释放', async () => {
  const tempRoot = makeTempDir('r2-stop-wait-');
  const projectDir = path.join(tempRoot, 'app');
  const fakeHome = path.join(tempRoot, 'home');
  fs.mkdirSync(path.join(projectDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'logs'), { recursive: true });

  const expectedHash = computeInstanceRootHash(projectDir);
  const killedSignals = [];
  let remotePidAlive = true;
  let healthzProbes = 0;
  let portStillBusyAfterKill = 2;

  try {
    const ctrl = createServiceController({
      projectRoot: projectDir,
      platform: 'darwin',
      homeDir: fakeHome,
      getUidImpl: () => 502,
      stopPollIntervalMs: 10,
      stopPollTimeoutMs: 60,
      portReleaseTimeoutMs: 400,
      isPidAliveImpl: (pid) => pid === 95555 && remotePidAlive,
      killPidImpl: (pid, signal) => {
        killedSignals.push({ pid, signal });
        if (pid === 95555 && signal === 'SIGKILL') {
          remotePidAlive = false;
        }
      },
      fetchImpl: async () => {
        healthzProbes += 1;
        if (remotePidAlive) {
          return {
            ok: true,
            async json() {
              return { ok: true, instanceRootHash: expectedHash, pid: 95555 };
            },
          };
        }
        if (portStillBusyAfterKill > 0) {
          portStillBusyAfterKill -= 1;
          return {
            ok: true,
            async json() {
              return { ok: true, instanceRootHash: expectedHash, pid: 95555 };
            },
          };
        }
        throw new Error('ECONNREFUSED');
      },
      spawnImpl: () => {
        const child = makeFakeChild(95500);
        queueMicrotask(() => child.emit('exit', 0, null));
        return child;
      },
    });

    // 确保 bot.pid 缺失（priorPid === 0）
    assert.equal(fs.existsSync(path.join(projectDir, 'data', 'bot.pid')), false);

    const stopRes = await ctrl.stop();
    assert.equal(stopRes.running, false);
    assert.equal(
      killedSignals.some((k) => k.pid === 95555 && k.signal === 'SIGTERM'),
      true,
      '应通过 /healthz 兜底拿到同目录 PID 95555 并发送 SIGTERM',
    );
    assert.equal(
      killedSignals.some((k) => k.pid === 95555 && k.signal === 'SIGKILL'),
      true,
      'SIGTERM 未退出时应对 targetPid 95555 升级 SIGKILL（不能因 priorPid === 0 跳过）',
    );
    assert.equal(remotePidAlive, false, 'stop() 返回前目标进程必须已退出');
    assert.equal(portStillBusyAfterKill, 0, 'stop() 返回前必须通过 waitForMcpPortRelease 等到 18920 端口彻底释放');
    assert.ok(healthzProbes >= 4, `应持续轮询 /healthz 直到端口释放，实际仅探测 ${healthzProbes} 次`);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
