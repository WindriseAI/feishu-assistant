import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listZipEntries } from '../ops/pack-doubao-skill.mjs';
import {
  launchSetupWebBackground,
  openBrowserHidden,
  parseCliArgs,
  shouldFallbackToSetupWeb,
  tryReuseExistingOnboardingServer,
} from '../src/index.mjs';
import { clearSensitiveSecrets } from '../src/logger.mjs';
import { readRedactedSettings, readStoredAppSecret } from '../src/onboarding/env-writer.mjs';
import {
  createQrRegistrationManager,
  verifyFeishuCredentials,
} from '../src/onboarding/qr-registration.mjs';
import { renderQrSvg } from '../src/onboarding/qr-svg.mjs';
import { createServiceController } from '../src/onboarding/service-controller.mjs';
import { createTunnelManager } from '../src/onboarding/tunnel-helper.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-onboarding-int-'));
}

function createJsonResponse(payload, status = 200) {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json; charset=utf-8' },
    async text() {
      return text;
    },
    async json() {
      return payload;
    },
  };
}

function createFakeChildProcess(pid = 54321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.unrefCalled = false;
  child.unref = () => {
    child.unrefCalled = true;
  };
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
    return true;
  };
  return child;
}

function createMemoryLogger() {
  const entries = [];
  const push = (level, msg, meta) => {
    entries.push(`${level}:${msg}:${meta ? JSON.stringify(meta) : ''}`);
  };
  return {
    entries,
    debug: (m, meta) => push('debug', m, meta),
    info: (m, meta) => push('info', m, meta),
    warn: (m, meta) => push('warn', m, meta),
    error: (m, meta) => push('error', m, meta),
  };
}

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text: buffer.toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function extractCookiePair(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(first, '应返回 Set-Cookie');
  return first.split(';')[0].trim();
}

function extractCsrfFromHtml(html) {
  const match = /<meta name="csrf-token" content="([^"]+)"/.exec(html);
  assert.ok(match, 'HTML 应包含 csrf-token meta');
  return match[1];
}

test('onboarding 端到端集成：真实 qr-registration + qr-svg + verifyFeishuCredentials + tunnel-helper + env-writer 组合全路径', async () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'onboarding-int.tmp.cfg');
  const zipPath = path.join(tmpDir, 'feishu-local-harness-skill.zip');
  const memLogger = createMemoryLogger();

  const QR_APP_ID = 'cli_real_qr_998877';
  const QR_SECRET = 'sec_real_qr_secret_never_leak_9012';
  const MANUAL_APP_ID = 'cli_prefill_demo_1234';
  const MANUAL_SECRET = 'sec_real_manual_secret_never_leak_3456';
  const WRONG_SECRET = 'sec_wrong_secret_never_leak_7890';

  let pollStage = 0;
  const qrFetchImpl = async (url, init) => {
    const bodyStr = String(init?.body || '');
    if (bodyStr.includes('action=init')) {
      return createJsonResponse({ supported_auth_methods: ['client_secret'] });
    }
    if (bodyStr.includes('action=begin')) {
      return createJsonResponse({
        device_code: 'dev_code_secret_xyz',
        verification_uri_complete: 'https://accounts.feishu.cn/oauth/device?user_code=ABCD-1234',
        user_code: 'ABCD-1234',
        interval: 3,
        expire_in: 300,
      });
    }
    if (bodyStr.includes('action=poll')) {
      pollStage += 1;
      if (pollStage === 1) {
        return createJsonResponse({ error: 'authorization_pending' });
      }
      if (pollStage === 2) {
        return createJsonResponse({ error: 'slow_down' });
      }
      return createJsonResponse({
        client_id: QR_APP_ID,
        client_secret: QR_SECRET,
        user_info: { open_id: 'ou_real_user_001', tenant_brand: 'feishu' },
      });
    }
    throw new Error(`unexpected QR url: ${url}`);
  };

  const verifyFetchImpl = async (_url, init) => {
    const payload = JSON.parse(String(init?.body || '{}'));
    if (payload.app_id === MANUAL_APP_ID && payload.app_secret === MANUAL_SECRET) {
      return createJsonResponse({
        code: 0,
        msg: 'ok',
        tenant_access_token: 't-real-token-must-redact-9999',
        expire: 7200,
      });
    }
    return createJsonResponse({
      code: 10014,
      msg: `app secret invalid: ${payload.app_secret}`,
    });
  };

  let fakeTunnelChild = null;
  const tunnelManager = createTunnelManager({
    mcpPort: 18920,
    logger: memLogger,
    spawnImpl: (bin, args, opts) => {
      assert.equal(bin, 'cloudflared');
      assert.equal(opts.windowsHide, true);
      assert.ok(args.includes('http://127.0.0.1:18920'));
      fakeTunnelChild = createFakeChildProcess(77889);
      queueMicrotask(() => {
        fakeTunnelChild.stderr.emit(
          'data',
          Buffer.from('INF |  https://demo-int-test.trycloudflare.com  |\n'),
        );
      });
      return fakeTunnelChild;
    },
  });

  const serviceCalls = [];
  const readinessCalls = [];
  let running = false;
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    skillZipPath: zipPath,
    port: 0,
    defaultAppId: MANUAL_APP_ID,
    checkAppReadiness: async (params) => {
      readinessCalls.push(params);
      return {
        ok: true,
        missingScopes: [{ scope: 'sheets:spreadsheet:readonly', label: '读电子表格' }],
        authUrl: `https://open.feishu.cn/app/${params.appId}/auth?q=sheets:spreadsheet:readonly&op_from=openapi&token_type=tenant`,
        visibleOnlyFew: true,
        versionUrl: `https://open.feishu.cn/app/${params.appId}/version`,
      };
    },
    logger: memLogger,
    discoverHarnesses: async () => [
      { id: 'agy', name: 'Antigravity CLI', installed: true, ready: true, reason: '模型列表探测通过' },
      { id: 'codex', name: 'OpenAI Codex CLI', installed: true, ready: true, reason: '已登录' },
      { id: 'qwen', name: 'Qwen Code CLI', installed: false, ready: false, reason: '未安装' },
    ],
    qrManager: createQrRegistrationManager({ fetchImpl: qrFetchImpl, logger: memLogger }),
    verifyCredentials: (params) => verifyFeishuCredentials({ ...params, fetchImpl: verifyFetchImpl, logger: memLogger }),
    renderQrSvg,
    probeMcpHealth: async () => true,
    tunnelManager,
    serviceController: {
      async getStatus() {
        return { running, pid: running ? 9999 : null, message: running ? '运行中' : '未运行' };
      },
      async startBackground(opts) {
        running = true;
        serviceCalls.push(opts);
        return { running: true, autoStartOnBoot: Boolean(opts?.autoStartOnBoot), message: '已启动' };
      },
      async stop() {
        running = false;
        return { running: false, pid: null, message: '已停止' };
      },
      async restart(opts) {
        running = true;
        serviceCalls.push({ restart: true, ...opts });
        return { running: true, pid: 9998, message: '已重启' };
      },
    },
  });

  const info = await web.start();
  const hostHeader = `127.0.0.1:${info.port}`;
  const originHeader = `http://127.0.0.1:${info.port}`;

  try {
    // 1. Setup URL 自动附带预填 appId，GET /setup 返回 200 且首屏 HTML 含预填 appId 与已就绪模型列表
    assert.ok(info.setupUrl.includes(`appId=${MANUAL_APP_ID}`));
    const parsedSetup = new URL(info.setupUrl);
    const setupRes = await rawHttpRequest({
      port: info.port,
      path: `${parsedSetup.pathname}${parsedSetup.search}`,
      headers: { Host: hostHeader },
    });
    assert.equal(setupRes.status, 200);
    assert.ok(setupRes.text.includes(`value="${MANUAL_APP_ID}"`), '页面应预填 defaultAppId');
    assert.ok(setupRes.text.includes('Antigravity'), '首屏 HTML 应包含已就绪模型标签');
    assert.ok(setupRes.text.includes('Codex'), '首屏 HTML 应包含 Codex 模型标签');

    const cookie = extractCookiePair(setupRes.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupRes.text);
    const postHeaders = {
      Host: hostHeader,
      Origin: originHeader,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'Content-Type': 'application/json',
    };

    // 2. 真实 QR 扫码全流程：start -> 生成真实 ISO QR SVG -> pending -> slow_down -> confirmed 并自动落盘启动
    const qrStartRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/qr/start',
      headers: postHeaders,
      body: JSON.stringify({ domain: 'feishu', autostart: true }),
    });
    assert.equal(qrStartRes.status, 200);
    const qrStartJson = JSON.parse(qrStartRes.text);
    assert.equal(qrStartJson.ok, true);
    assert.equal(qrStartJson.status, 'pending');
    assert.ok(qrStartJson.sessionId.length > 8);
    // 一键授权链接 = 飞书原链接 + addons（增量申请本项目权限）
    const authUrl = new URL(qrStartJson.authUrl);
    assert.equal(`${authUrl.origin}${authUrl.pathname}`, 'https://accounts.feishu.cn/oauth/device');
    assert.equal(authUrl.searchParams.get('user_code'), 'ABCD-1234');
    assert.equal(authUrl.searchParams.get('from'), 'sdk');
    assert.equal(authUrl.searchParams.get('tp'), 'sdk');
    assert.match(authUrl.searchParams.get('addons'), /^[A-Za-z0-9_-]+$/);
    assert.ok(qrStartJson.svg.includes('<svg') && qrStartJson.svg.includes('<path d='), '应渲染真实 QR 矩阵 SVG');

    const getApiHeaders = { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf };

    const poll1 = JSON.parse(
      (
        await rawHttpRequest({
          port: info.port,
          path: `/api/qr/poll?sessionId=${encodeURIComponent(qrStartJson.sessionId)}`,
          headers: getApiHeaders,
        })
      ).text,
    );
    assert.equal(poll1.status, 'pending');

    const poll2 = JSON.parse(
      (
        await rawHttpRequest({
          port: info.port,
          path: `/api/qr/poll?sessionId=${encodeURIComponent(qrStartJson.sessionId)}`,
          headers: getApiHeaders,
        })
      ).text,
    );
    assert.equal(poll2.status, 'pending');
    assert.equal(poll2.intervalSec, 8, 'slow_down 应自动将轮询间隔 +5s');

    const poll3Raw = await rawHttpRequest({
      port: info.port,
      path: `/api/qr/poll?sessionId=${encodeURIComponent(qrStartJson.sessionId)}`,
      headers: getApiHeaders,
    });
    assert.equal(poll3Raw.status, 200);
    assert.equal(poll3Raw.text.includes(QR_SECRET), false, '响应绝不可回显 QR App Secret');
    const poll3 = JSON.parse(poll3Raw.text);
    assert.equal(poll3.status, 'confirmed');
    assert.equal(poll3.appId, QR_APP_ID);
    assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), QR_SECRET);
    assert.equal(serviceCalls.length, 1);
    assert.equal(serviceCalls[0].autoStartOnBoot, true);

    // 幂等复查：再次 poll 返回缓存结果且不二次启动服务
    const poll4 = JSON.parse(
      (
        await rawHttpRequest({
          port: info.port,
          path: `/api/qr/poll?sessionId=${encodeURIComponent(qrStartJson.sessionId)}`,
          headers: getApiHeaders,
        })
      ).text,
    );
    assert.equal(poll4.status, 'confirmed');

    // 一键授权后的就绪检查：服务端用已保存的凭据查，响应里绝不回显密钥；5 分钟内走缓存
    const readyRaw = await rawHttpRequest({ port: info.port, path: '/api/feishu/readiness', headers: getApiHeaders });
    assert.equal(readyRaw.status, 200);
    assert.equal(readyRaw.text.includes(QR_SECRET), false);
    const ready = JSON.parse(readyRaw.text);
    assert.equal(ready.missingScopes[0].label, '读电子表格');
    assert.equal(ready.visibleOnlyFew, true);
    assert.equal(readinessCalls.length, 1);
    assert.equal(readinessCalls[0].appId, QR_APP_ID);
    assert.equal(readinessCalls[0].appSecret, QR_SECRET);
    await rawHttpRequest({ port: info.port, path: '/api/feishu/readiness', headers: getApiHeaders });
    assert.equal(readinessCalls.length, 1, '第二次走缓存');
    const noCsrf = await rawHttpRequest({ port: info.port, path: '/api/feishu/readiness', headers: { Host: hostHeader } });
    assert.notEqual(noCsrf.status, 200, '没有本页令牌不能查');
    assert.equal(serviceCalls.length, 1);

    // 3. 真实两格凭证校验与保存流：先错误密钥被拦截 -> 再正确密钥通过并落盘
    const badCred = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({
        appId: MANUAL_APP_ID,
        appSecret: WRONG_SECRET,
        domain: 'feishu',
        autostart: false,
      }),
    });
    assert.equal(badCred.status, 400);
    assert.equal(badCred.text.includes(WRONG_SECRET), false, '失败响应绝不能回显错误密钥');
    assert.equal(readRedactedSettings({ configFilePath: cfgPath }).appId, QR_APP_ID);

    const okCred = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({
        appId: MANUAL_APP_ID,
        appSecret: MANUAL_SECRET,
        domain: 'feishu',
        defaultHarness: 'codex',
        autostart: true,
      }),
    });
    assert.equal(okCred.status, 200);
    assert.equal(okCred.text.includes(MANUAL_SECRET), false, '成功响应绝不能回显手动密钥');
    assert.equal(readRedactedSettings({ configFilePath: cfgPath }).appId, MANUAL_APP_ID);
    assert.equal(readRedactedSettings({ configFilePath: cfgPath }).defaultHarness, 'codex');
    assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), MANUAL_SECRET);
    assert.equal(serviceCalls.length, 2);

    // 4. 真实 tunnel-helper 适配：startQuickTunnel -> running=true + mcpUrl -> stopTunnel -> running=false
    const tunnelStart = JSON.parse(
      (
        await rawHttpRequest({
          port: info.port,
          method: 'POST',
          path: '/api/doubao/tunnel-start',
          headers: postHeaders,
          body: '{}',
        })
      ).text,
    );
    assert.equal(tunnelStart.ok, true);
    assert.equal(tunnelStart.tunnel.running, true);
    assert.equal(tunnelStart.tunnel.mcpUrl, 'https://demo-int-test.trycloudflare.com/mcp');

    const tunnelStop = JSON.parse(
      (
        await rawHttpRequest({
          port: info.port,
          method: 'POST',
          path: '/api/doubao/tunnel-stop',
          headers: postHeaders,
          body: '{}',
        })
      ).text,
    );
    assert.equal(tunnelStop.ok, true);
    assert.equal(tunnelStop.tunnel.running, false);
    assert.equal(fakeTunnelChild.killed, true);

    // 5. 豆包技能压缩包真实打包与下载
    const zipRes = await rawHttpRequest({
      port: info.port,
      path: '/api/doubao/skill.zip',
      headers: { Host: hostHeader, Cookie: cookie },
    });
    assert.equal(zipRes.status, 200);
    const entries = listZipEntries(zipRes.buffer);
    assert.ok(entries.some((e) => e.name.endsWith('SKILL.md')));

    // 6. 全程日志零敏感密钥泄漏
    const allLogs = memLogger.entries.join('\n');
    for (const secret of [QR_SECRET, MANUAL_SECRET, WRONG_SECRET, 't-real-token-must-redact-9999']) {
      assert.equal(allLogs.includes(secret), false, `日志中绝不能出现敏感值: ${secret}`);
    }
  } finally {
    await web.close();
    clearSensitiveSecrets();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('onboarding 集成：扫码不受支持租户平稳降级，不会导致 renderQrSvg 抛错', async () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'onboarding-unsup.tmp.cfg');

  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    port: 0,
    discoverHarnesses: async () => [],
    qrManager: createQrRegistrationManager({
      fetchImpl: async () => createJsonResponse({ supported_auth_methods: ['other_only'] }),
    }),
    renderQrSvg,
  });

  const info = await web.start();
  const hostHeader = `127.0.0.1:${info.port}`;
  try {
    const setupRes = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}`,
      headers: { Host: hostHeader },
    });
    const cookie = extractCookiePair(setupRes.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupRes.text);

    const qrRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/qr/start',
      headers: {
        Host: hostHeader,
        Origin: `http://127.0.0.1:${info.port}`,
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ domain: 'feishu' }),
    });
    assert.equal(qrRes.status, 200);
    const json = JSON.parse(qrRes.text);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'unsupported');
    assert.equal(json.svg, '');
    assert.ok(json.fallbackHint.length > 0);
  } finally {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('src/index.mjs CLI 参数解析、零配置自动弹网页策略与 run-bot.ps1 --daemon 防循环守卫', () => {
  const parsed = parseCliArgs([
    '--setup-web',
    '--open-browser',
    '--port',
    '19121',
    '--app-id',
    'cli_arg_test_01',
    '--daemon',
    '--url-file=C:\\tmp\\u.txt',
  ]);
  assert.deepEqual(parsed, {
    mcpOnly: false,
    setupWeb: true,
    background: false,
    setupWebWorker: false,
    openBrowser: true,
    daemon: true,
    port: 19121,
    appId: 'cli_arg_test_01',
    urlFile: 'C:\\tmp\\u.txt',
  });

  const bgParsed = parseCliArgs([
    '--setup-web',
    '--background',
    '--setup-web-worker',
    '--app-id=cli_bg_02',
  ]);
  assert.equal(bgParsed.setupWeb, true);
  assert.equal(bgParsed.background, true);
  assert.equal(bgParsed.setupWebWorker, true);
  assert.equal(bgParsed.appId, 'cli_bg_02');

  // 交互式无凭证 -> 自动切到可视化配置页
  assert.equal(
    shouldFallbackToSetupWeb({
      config: { feishuWsEnabled: true, feishuAppId: '', feishuAppSecret: '' },
      args: parseCliArgs([]),
      env: {},
    }),
    true,
  );

  // --daemon 模式缺凭证 -> 绝不弹网页，防止死循环
  assert.equal(
    shouldFallbackToSetupWeb({
      config: { feishuWsEnabled: true, feishuAppId: '', feishuAppSecret: '' },
      args: parseCliArgs(['--daemon']),
      env: {},
    }),
    false,
  );

  // --mcp-only 模式 -> 不弹配置页
  assert.equal(
    shouldFallbackToSetupWeb({
      config: { feishuWsEnabled: false, feishuAppId: '', feishuAppSecret: '' },
      args: parseCliArgs(['--mcp-only']),
      env: {},
    }),
    false,
  );

  // ops/run-bot.ps1 必须带 --daemon 启动主入口
  const runBotPs1 = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'run-bot.ps1'), 'utf8');
  assert.match(runBotPs1, /index\.mjs/, 'run-bot.ps1 应指向 src/index.mjs');
  assert.match(
    runBotPs1,
    /(?:src\\index\.mjs|\$EntryScript)`?"\s+--daemon/,
    'run-bot.ps1 应以 --daemon 启动主服务',
  );
});

test('service-controller：Windows 计划任务托管启动/回退/开机自启/等待停止与 /healthz 在线探测', async () => {
  const spawnCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    const child = createFakeChildProcess(66001);
    if (!opts?.detached) {
      queueMicrotask(() => child.emit('exit', 0, null));
    }
    return child;
  };

  let healthUp = false;
  const controller = createServiceController({
    projectRoot: REPO_ROOT,
    platform: 'win32',
    spawnImpl: fakeSpawn,
    fetchImpl: async () => {
      if (!healthUp) throw new Error('ECONNREFUSED');
      return createJsonResponse({ ok: true, service: 'doubao-mcp' });
    },
  });

  const before = await controller.getStatus();
  assert.equal(before.mcpHealthy, false);

  const started = await controller.startBackground({ autoStartOnBoot: true });
  assert.equal(started.running, true);
  assert.equal(started.autoStartOnBoot, true);
  assert.equal(started.taskInstalled, true);
  assert.equal(started.startedViaTask, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, 'powershell.exe');
  assert.ok(spawnCalls[0].args.some((a) => String(a).endsWith('install-task.ps1')));
  assert.ok(spawnCalls[0].args.includes('-StartNow'));
  assert.equal(spawnCalls[0].opts.windowsHide, true);
  assert.equal(spawnCalls[0].opts.detached, undefined);

  // 非开机自启模式：优先走 FeishuAgyBotRun 用户态计划任务触发 wscript.exe //B start-hidden.vbs
  const nonBoot = await controller.startBackground({ autostart: false });
  assert.equal(nonBoot.running, true);
  assert.equal(nonBoot.taskInstalled, false);
  assert.equal(nonBoot.startedViaTask, true);
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[1].cmd, 'powershell.exe');
  assert.equal(spawnCalls[1].opts.windowsHide, true);
  assert.equal(spawnCalls[1].opts.env.FEISHU_TASK_NAME, 'FeishuAgyBotRun');
  assert.equal(spawnCalls[1].opts.env.FEISHU_TASK_EXEC, 'wscript.exe');
  assert.ok(spawnCalls[1].opts.env.FEISHU_TASK_ARGS.includes('//B'));
  assert.ok(spawnCalls[1].opts.env.FEISHU_TASK_ARGS.includes('start-hidden.vbs'));

  healthUp = true;
  const online = await controller.getStatus();
  assert.equal(online.running, true);
  assert.equal(online.mcpHealthy, true);

  const stopped = await controller.stop();
  assert.equal(stopped.running, false);
  assert.equal(spawnCalls[2].cmd, 'powershell.exe');
  assert.ok(spawnCalls[2].args.some((a) => String(a).endsWith('stop-bot.ps1')));
  assert.equal(spawnCalls[2].opts.windowsHide, true);
  assert.equal(spawnCalls[2].opts.detached, undefined, 'Windows 停止脚本不传 detached:true');

  // 受限环境下计划任务失败时，回退到直接 wscript.exe //B start-hidden.vbs（windowsHide:true 且不传 detached:true）
  const fallbackCalls = [];
  const fallbackController = createServiceController({
    projectRoot: REPO_ROOT,
    platform: 'win32',
    spawnImpl: (cmd, args, opts) => {
      fallbackCalls.push({ cmd, args, opts });
      const child = createFakeChildProcess(66002);
      if (cmd === 'powershell.exe') {
        queueMicrotask(() => child.emit('exit', 1, null));
      }
      return child;
    },
  });
  const fallbackRes = await fallbackController.startBackground({ autostart: false });
  assert.equal(fallbackRes.running, true);
  assert.equal(fallbackRes.startedViaTask, false);
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[0].cmd, 'powershell.exe');
  assert.equal(fallbackCalls[1].cmd, 'wscript.exe');
  assert.equal(fallbackCalls[1].args[0], '//B');
  assert.ok(String(fallbackCalls[1].args[1]).endsWith('start-hidden.vbs'));
  assert.equal(fallbackCalls[1].opts.windowsHide, true);
  assert.equal(fallbackCalls[1].opts.detached, undefined);
});

test('service-controller：stop() 轮询等待旧 bot.pid 退出后再执行 restart() 的 startBackground()', async () => {
  const tmpDir = createTempDir();
  const dataDir = path.join(tmpDir, 'data');
  const opsDir = path.join(tmpDir, 'ops');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(opsDir, { recursive: true });
  fs.writeFileSync(path.join(opsDir, 'stop-bot.ps1'), '# stub\n', 'utf8');
  fs.writeFileSync(path.join(opsDir, 'start-hidden.vbs'), "' stub\n", 'utf8');
  const pidFile = path.join(dataDir, 'bot.pid');
  fs.writeFileSync(pidFile, '42424', 'utf8');

  let oldPidChecks = 0;
  let oldPidAlive = true;
  const events = [];

  const controller = createServiceController({
    projectRoot: tmpDir,
    platform: 'win32',
    stopPollIntervalMs: 15,
    stopPollTimeoutMs: 1000,
    isPidAliveImpl: (pid) => {
      if (pid !== 42424) return false;
      oldPidChecks += 1;
      if (oldPidChecks >= 3) {
        oldPidAlive = false;
      }
      return oldPidAlive;
    },
    spawnImpl: (cmd, args, opts) => {
      const child = createFakeChildProcess(77001);
      if (args.some((a) => String(a).endsWith('stop-bot.ps1'))) {
        events.push('stop-script');
        assert.equal(opts.windowsHide, true);
        assert.equal(opts.detached, undefined);
        queueMicrotask(() => child.emit('exit', 0, null));
      } else if (cmd === 'powershell.exe' && opts?.env?.FEISHU_TASK_NAME === 'FeishuAgyBotRun') {
        events.push(`start-task:${oldPidAlive ? 'old-alive' : 'old-exited'}`);
        assert.equal(opts.windowsHide, true);
        assert.equal(opts.detached, undefined);
        queueMicrotask(() => child.emit('exit', 0, null));
      } else {
        events.push(`start:${oldPidAlive ? 'old-alive' : 'old-exited'}`);
      }
      return child;
    },
  });

  try {
    const restarted = await controller.restart({ autostart: false });
    assert.equal(restarted.startedViaTask, true);
    assert.deepEqual(events, ['stop-script', 'start-task:old-exited']);
    assert.equal(fs.existsSync(pidFile), false, '旧 bot.pid 应在退出确认后清理');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runtime state 原子写入/退出清理 + 二次 --setup-web 复用现有健康实例并用 rundll32.exe 隐藏打开浏览器', async () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'reuse.tmp.cfg');
  const runtimeStateFile = path.join(tmpDir, 'data', 'onboarding-web.json');
  const urlFile = path.join(tmpDir, 'live-url.txt');

  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    runtimeStateFile,
    port: 0,
    discoverHarnesses: async () => [],
  });

  const info = await web.start();
  try {
    assert.equal(fs.existsSync(runtimeStateFile), true, '启动后应原子写入 onboarding-web.json');
    const savedState = JSON.parse(fs.readFileSync(runtimeStateFile, 'utf8'));
    assert.equal(savedState.pid, process.pid);
    assert.equal(savedState.port, info.port);
    assert.equal(savedState.setupUrl, info.setupUrl);
    assert.ok(savedState.startedAt);
    assert.equal('appSecret' in savedState, false);

    // 验证 openBrowserHidden 在 Windows 下走 rundll32.exe + windowsHide:true
    const execCalls = [];
    await openBrowserHidden('http://127.0.0.1:18921/setup?token=abc', null, {
      platform: 'win32',
      execFileImpl: (file, args, opts, cb) => {
        execCalls.push({ file, args, opts });
        cb(null, '', '');
        return { unref() {} };
      },
    });
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].file, 'rundll32.exe');
    assert.deepEqual(execCalls[0].args, [
      'url.dll,FileProtocolHandler',
      'http://127.0.0.1:18921/setup?token=abc',
    ]);
    assert.equal(execCalls[0].opts.windowsHide, true);

    // 二次调用复用现有健康实例，合并新 --app-id 并更新 urlFile
    const openedUrls = [];
    const reused = await tryReuseExistingOnboardingServer({
      runtimeStateFile,
      requestedPort: info.port,
      appId: 'cli_reused_app_999',
      urlFile,
      openBrowser: true,
      openBrowserImpl: async (u) => {
        openedUrls.push(u);
        return true;
      },
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.port, info.port);
    assert.ok(reused.setupUrl.includes(`token=${info.bootToken}`));
    assert.ok(reused.setupUrl.includes('appId=cli_reused_app_999'));
    assert.equal(fs.readFileSync(urlFile, 'utf8').trim(), reused.setupUrl);
    assert.deepEqual(openedUrls, [reused.setupUrl]);

    // 用复用得到的 URL 连续两次访问配置页，均应返回 200（绝不 401）
    const parsedReused = new URL(reused.setupUrl);
    const req1 = await rawHttpRequest({
      port: info.port,
      path: `${parsedReused.pathname}${parsedReused.search}`,
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    const req2 = await rawHttpRequest({
      port: info.port,
      path: `${parsedReused.pathname}${parsedReused.search}`,
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(req1.status, 200);
    assert.equal(req2.status, 200);
  } finally {
    await web.close();
  }

  assert.equal(fs.existsSync(runtimeStateFile), false, '配置服务关闭后应清理 onboarding-web.json');

  // 若残留陈旧状态文件且健康检查失败，应自动清理并回退为非复用
  fs.mkdirSync(path.dirname(runtimeStateFile), { recursive: true });
  fs.writeFileSync(
    runtimeStateFile,
    JSON.stringify({ pid: 999999, port: info.port, setupUrl: info.setupUrl, startedAt: new Date().toISOString() }),
    'utf8',
  );
  const staleRes = await tryReuseExistingOnboardingServer({
    runtimeStateFile,
    requestedPort: info.port,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(staleRes.reused, false);
  assert.equal(fs.existsSync(runtimeStateFile), false, '陈旧失效的 onboarding-web.json 应被自动清理');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('--setup-web --background：Windows 计划任务托管拉起、轮询 onboarding-web.json 与 /healthz 200、按需开浏览器且零 WMI', async () => {
  const tmpDir = createTempDir();
  const runtimeStateFile = path.join(tmpDir, 'data', 'onboarding-web.json');
  const urlFile = path.join(tmpDir, 'live-url.txt');
  const spawnCalls = [];
  const openedUrls = [];
  let healthProbeCount = 0;

  try {
    const result = await launchSetupWebBackground({
      projectRoot: REPO_ROOT,
      runtimeStateFile,
      platform: 'win32',
      pollIntervalMs: 20,
      pollTimeoutMs: 2000,
      args: {
        setupWeb: true,
        background: true,
        openBrowser: false,
        port: 18921,
        appId: 'cli_bg_task_01',
        urlFile,
      },
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        const child = createFakeChildProcess(88001);
        setTimeout(() => {
          fs.mkdirSync(path.dirname(runtimeStateFile), { recursive: true });
          fs.writeFileSync(
            runtimeStateFile,
            JSON.stringify({
              pid: 88002,
              port: 18921,
              setupUrl: 'http://127.0.0.1:18921/setup?token=tok_bg_123',
              startedAt: new Date().toISOString(),
            }),
            'utf8',
          );
          child.emit('exit', 0, null);
        }, 25);
        return child;
      },
      fetchImpl: async (url) => {
        assert.equal(url, 'http://127.0.0.1:18921/healthz');
        healthProbeCount += 1;
        if (healthProbeCount < 2) {
          throw new Error('ECONNREFUSED');
        }
        return createJsonResponse({
          ok: true,
          service: 'feishu-onboarding-web',
          port: 18921,
        });
      },
      openBrowserImpl: async (u) => {
        openedUrls.push(u);
        return true;
      },
    });

    assert.equal(result.reused, false);
    assert.equal(result.backgroundLaunched, true);
    assert.equal(result.viaTask, true);
    assert.equal(result.port, 18921);
    assert.ok(result.setupUrl.includes('token=tok_bg_123'));
    assert.ok(result.setupUrl.includes('appId=cli_bg_task_01'));
    assert.equal(fs.readFileSync(urlFile, 'utf8').trim(), result.setupUrl);
    assert.deepEqual(openedUrls, [], '未传 --open-browser 时不应自动打开浏览器');

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, 'powershell.exe');
    assert.equal(spawnCalls[0].opts.windowsHide, true);
    assert.equal(spawnCalls[0].opts.env.FEISHU_TASK_NAME, 'FeishuAgySetupWeb');
    assert.equal(spawnCalls[0].opts.env.FEISHU_TASK_EXEC, 'wscript.exe');
    assert.ok(spawnCalls[0].opts.env.FEISHU_TASK_ARGS.includes('//B'));
    assert.ok(spawnCalls[0].opts.env.FEISHU_TASK_ARGS.includes('start-setup-web-hidden.vbs'));
    assert.ok(spawnCalls[0].opts.env.FEISHU_TASK_ARGS.includes('--app-id cli_bg_task_01'));

    // 再次调用应复用现有健康实例，并在 openBrowser: true 时隐藏打开浏览器
    const reused = await launchSetupWebBackground({
      projectRoot: REPO_ROOT,
      runtimeStateFile,
      platform: 'win32',
      args: {
        setupWeb: true,
        background: true,
        openBrowser: true,
        port: 18921,
        appId: 'cli_bg_task_02',
        urlFile,
      },
      spawnImpl: () => {
        throw new Error('已有健康实例时不应再触发计划任务');
      },
      fetchImpl: async () =>
        createJsonResponse({ ok: true, service: 'feishu-onboarding-web', port: 18921 }),
      openBrowserImpl: async (u) => {
        openedUrls.push(u);
        return true;
      },
    });
    assert.equal(reused.reused, true);
    assert.equal(openedUrls.length, 1);
    assert.ok(openedUrls[0].includes('appId=cli_bg_task_02'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 校验 start-setup-web-hidden.vbs 与相关文件无 WMI 进程创建接口
  const setupVbs = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'start-setup-web-hidden.vbs'), 'utf8');
  assert.ok(setupVbs.includes('CreateObject("WScript.Shell")'));
  assert.match(setupVbs, /shell\.Run\s+cmd,\s*0,\s*False/i);
  assert.ok(setupVbs.includes('--setup-web --setup-web-worker'));

  for (const rel of [
    'ops/start-setup-web-hidden.vbs',
    'ops/install-task.ps1',
    'src/onboarding/service-controller.mjs',
    'src/index.mjs',
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/Win32_Process.*Create|winmgmts|WbemScripting/i.test(content), false, `${rel} 严禁使用 WMI 进程创建接口`);
  }
});
