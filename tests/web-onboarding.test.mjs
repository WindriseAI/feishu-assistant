import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { listZipEntries } from '../ops/pack-doubao-skill.mjs';
import { parseEnvContent } from '../src/config.mjs';
import { clearSensitiveSecrets, redactSensitive } from '../src/logger.mjs';
import {
  readMcpToken,
  readRedactedSettings,
  readStoredAppSecret,
  saveOnboardingSettings,
} from '../src/onboarding/env-writer.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function createTempDir(prefix = 'feishu-web-onboarding-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            buffer,
            text: buffer.toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function extractCookiePair(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(first, 'expected Set-Cookie header');
  return first.split(';')[0].trim();
}

function extractCsrfFromHtml(html) {
  const match = /<meta\s+name="csrf-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match && match[1], 'expected csrf-token meta in HTML');
  return match[1];
}

function createMemoryLogger() {
  const entries = [];
  const push = (level, msg, meta) => {
    entries.push(`${level} ${msg} ${meta ? JSON.stringify(meta) : ''}`);
  };
  return {
    entries,
    debug: (m, meta) => push('debug', m, meta),
    info: (m, meta) => push('info', m, meta),
    warn: (m, meta) => push('warn', m, meta),
    error: (m, meta) => push('error', m, meta),
  };
}

test('env-writer: 保留注释与无关配置、留空保旧密钥、自动生成 MCP 密钥、防换行注入与原子写入', () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'onboarding-settings.tmp.cfg');

  try {
    const emptyView = readRedactedSettings({ configFilePath: cfgPath });
    assert.equal(emptyView.configured, false);
    assert.equal(emptyView.hasAppSecret, false);
    assert.equal(emptyView.domain, 'feishu');
    assert.equal(emptyView.defaultDmMode, 'chat');
    assert.equal(emptyView.mcpPort, 18920);
    assert.equal(emptyView.hasMcpToken, false);

    fs.writeFileSync(
      cfgPath,
      [
        '# 用户自定义注释必须完整保留',
        'REPORT_TIMES=09:30,18:30',
        'FEISHU_APP_ID=cli_old_id',
        'FEISHU_APP_SECRET=sec_original_keep_999',
        'CUSTOM_KEEP_FLAG=hello_world',
        '',
      ].join('\n'),
      'utf8',
    );

    // 留空 appSecret 修改其他字段时应保留旧密钥，并自动生成 48 位 hex DOUBAO_MCP_TOKEN
    const updated = saveOnboardingSettings({
      configFilePath: cfgPath,
      updates: {
        appId: 'cli_updated_001',
        appSecret: '',
        defaultHarness: 'codex',
        defaultDmMode: 'bug',
        targetRepo: 'D:\\new\\repo\\test with space',
      },
    });

    assert.equal(updated.configured, true);
    assert.equal(updated.appId, 'cli_updated_001');
    assert.equal(updated.hasAppSecret, true);
    assert.equal(updated.defaultHarness, 'codex');
    assert.equal(updated.defaultDmMode, 'bug');
    assert.equal(updated.targetRepo, 'D:\\new\\repo\\test with space');
    assert.equal(updated.hasMcpToken, true);
    assert.equal('appSecret' in updated, false);
    assert.equal('mcpToken' in updated, false);

    const savedText = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(savedText.includes('# 用户自定义注释必须完整保留'));
    assert.ok(savedText.includes('REPORT_TIMES=09:30,18:30'));
    assert.ok(savedText.includes('CUSTOM_KEEP_FLAG=hello_world'));
    assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), 'sec_original_keep_999');

    // 无临时文件残留
    const dirEntries = fs.readdirSync(tmpDir);
    assert.deepEqual(dirEntries, ['onboarding-settings.tmp.cfg']);

    // 受控读取 MCP 密钥（48 位 hex）
    const mcp = readMcpToken({ configFilePath: cfgPath, ensureGenerated: true });
    assert.equal(mcp.generated, false);
    assert.match(mcp.token, /^[0-9a-f]{48}$/);

    // 含单引号且带 \n / \t / \r 目录前缀的 Windows 路径应通过单趟反转义往返无损
    const trickyPath = "C:\\Users\\O'Connor\\new_repo\\tab_dir\\run_box";
    const trickySaved = saveOnboardingSettings({
      configFilePath: cfgPath,
      updates: {
        targetRepo: trickyPath,
      },
    });
    assert.equal(trickySaved.targetRepo, trickyPath);
    const reparsedTricky = parseEnvContent(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(reparsedTricky.TARGET_REPO, trickyPath);

    // 校验 ops/run-bot.ps1 也采用单趟正则反转义，避免二次替换损坏路径
    const runBotPs1 = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'run-bot.ps1'), 'utf8');
    assert.match(runBotPs1, /\[regex\]::Replace\(/i, 'run-bot.ps1 应采用单趟正则反转义');

    // 防换行注入与控制字符注入：应拒绝且不破坏原文件
    const beforeInject = fs.readFileSync(cfgPath, 'utf8');
    assert.throws(
      () =>
        saveOnboardingSettings({
          configFilePath: cfgPath,
          updates: { appId: 'cli_evil\nDOUBAO_MCP_HOST=0.0.0.0' },
        }),
      /安全拦截|换行/,
    );
    assert.throws(
      () =>
        saveOnboardingSettings({
          configFilePath: cfgPath,
          updates: { targetRepo: 'C:\\ok\r\nEVIL=1' },
        }),
      /安全拦截|换行/,
    );
    assert.throws(
      () =>
        saveOnboardingSettings({
          configFilePath: cfgPath,
          updates: { appSecret: 'sec_bad\0null' },
        }),
      /安全拦截|换行/,
    );
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeInject);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('web-server 安全红线：强制 127.0.0.1 绑定、Host 白名单防 DNS Rebinding、401/403 鉴权与 CSRF/Origin 拦截', async () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'onboarding-settings.tmp.cfg');

  assert.throws(
    () =>
      createOnboardingWebServer({
        projectRoot: REPO_ROOT,
        configFilePath: cfgPath,
        host: '0.0.0.0',
        port: 0,
      }),
    /127\.0\.0\.1/,
  );

  assert.throws(
    () =>
      createOnboardingWebServer({
        projectRoot: REPO_ROOT,
        configFilePath: cfgPath,
        host: '192.168.1.50',
        port: 0,
      }),
    /127\.0\.0\.1/,
  );

  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    port: 0,
    discoverHarnesses: async () => [{ id: 'agy', name: 'Antigravity CLI', installed: true, ready: true, reason: 'ok' }],
  });

  const info = await web.start();
  try {
    assert.equal(info.host, '127.0.0.1');
    assert.ok(info.port > 0);

    // 1. 合法 Host 访问 /healthz -> 200
    const healthOk = await rawHttpRequest({
      port: info.port,
      path: '/healthz',
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(healthOk.status, 200);
    assert.equal(JSON.parse(healthOk.text).ok, true);

    // 2. 伪造 Host 头（DNS Rebinding）-> 403
    const evilHostHealth = await rawHttpRequest({
      port: info.port,
      path: '/healthz',
      headers: { Host: `evil.attacker.com:${info.port}` },
    });
    assert.equal(evilHostHealth.status, 403);

    const evilHostSetup = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}`,
      headers: { Host: `127.0.0.1.evil.com:${info.port}` },
    });
    assert.equal(evilHostSetup.status, 403);

    // 3. 未带 token 或错 token 访问 /setup -> 401；未登录访问 GET /api/state -> 401
    const noTokenSetup = await rawHttpRequest({
      port: info.port,
      path: '/setup',
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(noTokenSetup.status, 401);
    assert.equal(/\bstyle\s*=/i.test(noTokenSetup.text), false, '401 页面不得包含内联 style 属性');
    const unauthNonceMatch = /<style\s+nonce="([^"]+)">/i.exec(noTokenSetup.text);
    assert.ok(unauthNonceMatch && unauthNonceMatch[1], '401 页面应包含带 nonce 的 <style>');
    assert.ok(
      String(noTokenSetup.headers['content-security-policy'] || '').includes(`style-src 'nonce-${unauthNonceMatch[1]}'`),
      '401 页面 CSP 头应匹配 style nonce',
    );

    const badTokenSetup = await rawHttpRequest({
      port: info.port,
      path: '/setup?token=wrong_boot_token_123456',
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(badTokenSetup.status, 401);
    assert.equal(/\bstyle\s*=/i.test(badTokenSetup.text), false, '错误 token 401 页面不得包含内联 style 属性');

    const unauthState = await rawHttpRequest({
      port: info.port,
      path: '/api/state',
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(unauthState.status, 401);

    // 4. 正确 bootToken 登录，拿 Cookie 与 CSRF
    const setupOk = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}&appId=cli_prefill_888`,
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(setupOk.status, 200);
    const setCookie = String(setupOk.headers['set-cookie'] || '');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookie = extractCookiePair(setupOk.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupOk.text);

    // 验证 appId 预填与飞书直跳链接、官方模板入口、可见国际版切换、折叠面板、零内联样式与 XSS 防护
    assert.equal(/\bstyle\s*=/i.test(setupOk.text), false, '配置页 HTML 严禁任何内联 style 属性');
    assert.ok(setupOk.text.includes('value="cli_prefill_888"'));
    assert.ok(setupOk.text.includes('https://open.feishu.cn/app/cli_prefill_888/baseinfo'));
    assert.ok(setupOk.text.includes('https://open.feishu.cn/page/launcher?from=backend_oneclick'));
    // 蓝图 2.2 定稿文案（与 labels.mjs 的 UI_COPY 一致）
    assert.ok(setupOk.text.includes('还没有飞书机器人？'));
    assert.ok(setupOk.text.includes('用官方模板 10 秒建一个'));
    assert.ok(setupOk.text.includes('连进飞书「豆包工作」'));
    assert.ok(setupOk.text.includes('日常设置'));
    assert.ok(
      setupOk.text.indexOf('name="domain"') < setupOk.text.indexOf('id="optionalPanel"'),
      '飞书国内版 / Lark 国际版切换应放在日常设置之外可见位置',
    );

    // 4b. 同一个 bootToken 无 Cookie 二次握手（模拟换浏览器或二次双击 .vbs）必须 200 且签发新会话 Cookie
    const secondHandshake = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}`,
      headers: { Host: `127.0.0.1:${info.port}` },
    });
    assert.equal(secondHandshake.status, 200);
    const secondCookie = extractCookiePair(secondHandshake.headers['set-cookie']);
    assert.notEqual(secondCookie, cookie, '无 Cookie 二次握手应签发独立新会话 Cookie');
    assert.match(String(secondHandshake.headers['set-cookie'] || ''), /HttpOnly/i);
    assert.match(String(secondHandshake.headers['set-cookie'] || ''), /SameSite=Strict/i);

    // 4c. GET /api/* 跨端口 same-site、cross-site 与缺/错 X-CSRF-Token 全部返回 403
    const getStateMissingCsrf = await rawHttpRequest({
      port: info.port,
      path: '/api/state',
      headers: { Host: `127.0.0.1:${info.port}`, Cookie: cookie },
    });
    assert.equal(getStateMissingCsrf.status, 403);

    const getStateSameSite = await rawHttpRequest({
      port: info.port,
      path: '/api/state',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    assert.equal(getStateSameSite.status, 403);

    const getStateCrossSite = await rawHttpRequest({
      port: info.port,
      path: '/api/state',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(getStateCrossSite.status, 403);

    const getPollSameSite = await rawHttpRequest({
      port: info.port,
      path: '/api/qr/poll?sessionId=any',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    assert.equal(getPollSameSite.status, 403);

    const getZipSameSite = await rawHttpRequest({
      port: info.port,
      path: '/api/doubao/skill.zip',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    assert.equal(getZipSameSite.status, 403);

    const getStateSameOrigin = await rawHttpRequest({
      port: info.port,
      path: '/api/state',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(getStateSameOrigin.status, 200);

    const xssTry = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}&appId=${encodeURIComponent('"><script>alert(1)</script>')}`,
      headers: { Host: `127.0.0.1:${info.port}`, Cookie: cookie },
    });
    assert.equal(xssTry.status, 200);
    assert.equal(xssTry.text.includes('<script>alert(1)</script>'), false);

    // 5. POST /api/* 缺 Cookie / 缺 CSRF / 错 CSRF / 缺 Origin / 跨站 Origin 一律 403
    const validOrigin = `http://127.0.0.1:${info.port}`;
    const postMissingCookie = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Origin: validOrigin,
        'X-CSRF-Token': csrf,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postMissingCookie.status, 403);

    const postMissingCsrf = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        Origin: validOrigin,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postMissingCsrf.status, 403);

    const postWrongCsrf = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        Origin: validOrigin,
        'X-CSRF-Token': 'tampered_csrf_token',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postWrongCsrf.status, 403);

    const postMissingOrigin = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postMissingOrigin.status, 403);

    const postEvilOrigin = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        Origin: 'https://evil.example.com',
        'X-CSRF-Token': csrf,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postEvilOrigin.status, 403);

    const postSameSite = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: {
        Host: `127.0.0.1:${info.port}`,
        Cookie: cookie,
        Origin: validOrigin,
        'X-CSRF-Token': csrf,
        'Sec-Fetch-Site': 'same-site',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(postSameSite.status, 403);
  } finally {
    await web.close();
    clearSensitiveSecrets();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('web-server 业务全路径：扫码自动落盘启动、凭证校验拦截/成功、零密钥回显、服务控制、技能 zip 下载与 MCP 密钥读取', async () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'onboarding-settings.tmp.cfg');
  const zipOutPath = path.join(tmpDir, 'feishu-local-harness-skill.zip');
  const targetRepoDir = path.join(tmpDir, 'sample-code');
  fs.mkdirSync(targetRepoDir, { recursive: true });
  const memLogger = createMemoryLogger();

  const QR_SECRET = 'sec_qr_super_secret_never_echo_7788';
  const MANUAL_SECRET = 'sec_manual_super_secret_never_echo_5566';
  const BAD_SECRET = 'sec_bad_secret_should_also_never_echo_1122';

  let qrPollCount = 0;
  const serviceCalls = [];
  const tunnelCalls = [];
  let serviceRunning = false;
  let tunnelState = { running: false, publicUrl: '', mcpUrl: '', message: '未开启' };

  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    skillZipPath: zipOutPath,
    port: 0,
    logger: memLogger,
    discoverHarnesses: async () => [
      { id: 'agy', name: 'Antigravity CLI', installed: true, ready: true, reason: '模型列表探测通过' },
      { id: 'codex', name: 'OpenAI Codex CLI', installed: true, ready: true, reason: '已登录' },
      { id: 'arkcli', name: '火山方舟 Ark CLI (豆包)', installed: false, ready: false, reason: '未安装' },
    ],
    qrManager: {
      async start({ domain }) {
        return {
          sessionId: 'qr_sess_001',
          authUrl: `https://open.feishu.cn/mock-qr?domain=${domain}`,
          expiresIn: 180,
        };
      },
      async poll(sessionId) {
        assert.equal(sessionId, 'qr_sess_001');
        qrPollCount += 1;
        if (qrPollCount === 1) {
          return { status: 'pending', message: '等待手机飞书扫码…' };
        }
        return {
          status: 'confirmed',
          appId: 'cli_qr_created_123',
          appSecret: QR_SECRET,
          domain: 'feishu',
        };
      },
    },
    renderQrSvg: (url) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${url}</title><rect width="10" height="10"/></svg>`,
    verifyCredentials: async ({ appId, appSecret }) => {
      if (appSecret === BAD_SECRET) {
        return { ok: false, code: '10014', message: `密钥错误（调试信息误带 ${BAD_SECRET}）` };
      }
      if (appId === 'cli_manual_456' && appSecret === MANUAL_SECRET) {
        return { ok: true, code: '0', message: '验证通过' };
      }
      return { ok: false, code: '10003', message: '应用编号不存在' };
    },
    serviceController: {
      async getStatus() {
        return { running: serviceRunning, pid: serviceRunning ? 43210 : null, message: serviceRunning ? '运行中' : '未运行' };
      },
      async startBackground(opts) {
        serviceRunning = true;
        serviceCalls.push({ action: 'startBackground', opts });
        return { running: true, autostartEnabled: Boolean(opts?.autostart), message: '已后台启动' };
      },
      async stop() {
        serviceRunning = false;
        serviceCalls.push({ action: 'stop' });
        return { running: false, pid: null, message: '已停止' };
      },
      async restart(opts) {
        serviceRunning = true;
        serviceCalls.push({ action: 'restart', opts });
        return { running: true, pid: 43211, message: '已重启' };
      },
    },
    probeMcpHealth: async () => true,
    tunnelManager: {
      async getStatus() {
        return { ...tunnelState };
      },
      async start({ port }) {
        tunnelCalls.push({ action: 'start', port });
        tunnelState = {
          running: true,
          publicUrl: `https://mock-tunnel.example.com`,
          mcpUrl: `https://mock-tunnel.example.com/mcp`,
          message: '公网连接地址已开启',
        };
        return { ...tunnelState };
      },
      async stop() {
        tunnelCalls.push({ action: 'stop' });
        tunnelState = { running: false, publicUrl: '', mcpUrl: '', message: '已关闭' };
        return { ...tunnelState };
      },
    },
  });

  const info = await web.start();
  const hostHeader = `127.0.0.1:${info.port}`;
  const originHeader = `http://127.0.0.1:${info.port}`;

  try {
    // 登录拿到 Cookie + CSRF
    const setupRes = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}`,
      headers: { Host: hostHeader },
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookiePair(setupRes.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupRes.text);
    const postHeaders = {
      Host: hostHeader,
      Origin: originHeader,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'Content-Type': 'application/json',
    };

    // 1. GET /api/state（需带 X-CSRF-Token）
    const getApiHeaders = { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf };
    const stateRes = await rawHttpRequest({
      port: info.port,
      path: '/api/state',
      headers: getApiHeaders,
    });
    assert.equal(stateRes.status, 200);
    const stateJson = JSON.parse(stateRes.text);
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.harnesses[0].label, 'Antigravity');
    assert.equal(stateJson.settings.configured, false);

    // 2. 方式 A：扫码启动 + 轮询（pending -> confirmed 自动落盘并启动，且幂等）
    const qrStart = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/qr/start',
      headers: postHeaders,
      body: JSON.stringify({ domain: 'feishu', autostart: true }),
    });
    assert.equal(qrStart.status, 200);
    const qrStartJson = JSON.parse(qrStart.text);
    assert.equal(qrStartJson.sessionId, 'qr_sess_001');
    assert.ok(qrStartJson.svg.includes('<svg'));
    assert.ok(qrStartJson.authUrl.includes('https://open.feishu.cn/mock-qr'));

    const qrPoll1 = await rawHttpRequest({
      port: info.port,
      path: '/api/qr/poll?sessionId=qr_sess_001',
      headers: getApiHeaders,
    });
    assert.equal(qrPoll1.status, 200);
    assert.equal(JSON.parse(qrPoll1.text).status, 'pending');

    const qrPoll2 = await rawHttpRequest({
      port: info.port,
      path: '/api/qr/poll?sessionId=qr_sess_001',
      headers: getApiHeaders,
    });
    assert.equal(qrPoll2.status, 200);
    assert.equal(qrPoll2.text.includes(QR_SECRET), false, 'QR poll 响应绝对不能回显 App Secret');
    const qrPoll2Json = JSON.parse(qrPoll2.text);
    assert.equal(qrPoll2Json.status, 'confirmed');
    assert.equal(qrPoll2Json.appId, 'cli_qr_created_123');
    assert.equal(qrPoll2Json.settings.configured, true);
    assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), QR_SECRET);
    assert.equal(serviceCalls.length, 1);
    assert.equal(serviceCalls[0].action, 'startBackground');

    // 重复 poll 应幂等，不重复调用 startBackground
    const qrPoll3 = await rawHttpRequest({
      port: info.port,
      path: '/api/qr/poll?sessionId=qr_sess_001',
      headers: getApiHeaders,
    });
    assert.equal(qrPoll3.status, 200);
    assert.equal(serviceCalls.length, 1);

    // 3. 方式 B：凭证校验失败拦截（400 中文原因，不覆盖原配置，不回显密钥）
    const credFail = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({
        appId: 'cli_manual_456',
        appSecret: BAD_SECRET,
        domain: 'feishu',
        autostart: true,
      }),
    });
    assert.equal(credFail.status, 400);
    assert.equal(credFail.text.includes(BAD_SECRET), false, '失败响应绝不能回显 App Secret');
    assert.equal(readRedactedSettings({ configFilePath: cfgPath }).appId, 'cli_qr_created_123');
    assert.equal(serviceCalls.length, 1);

    // 4. 方式 B：凭证校验成功 -> 原子落盘并后台启动，零密钥回显
    const credOk = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({
        appId: 'cli_manual_456',
        appSecret: MANUAL_SECRET,
        domain: 'feishu',
        defaultHarness: 'codex',
        defaultDmMode: 'bug',
        targetRepo: targetRepoDir,
        autostart: true,
      }),
    });
    assert.equal(credOk.status, 200);
    assert.equal(credOk.text.includes(MANUAL_SECRET), false, '成功响应绝不能回显 App Secret');
    const credOkJson = JSON.parse(credOk.text);
    assert.equal(credOkJson.ok, true);
    assert.equal(credOkJson.settings.appId, 'cli_manual_456');
    assert.equal(credOkJson.settings.defaultHarness, 'codex');
    assert.equal(credOkJson.settings.defaultDmMode, 'bug');
    assert.equal(credOkJson.settings.targetRepo, targetRepoDir);
    assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), MANUAL_SECRET);
    assert.equal(serviceCalls.length, 2);
    assert.equal(serviceCalls[1].action, 'restart', '后台服务已在运行时 save-and-start 应自动触发 restart');

    // 4b. 后台运行中切换默认 AI 助手应自动触发 restart 热生效
    const prefRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/settings/preferences',
      headers: postHeaders,
      body: JSON.stringify({ defaultHarness: 'claude' }),
    });
    assert.equal(prefRes.status, 200);
    const prefJson = JSON.parse(prefRes.text);
    assert.equal(prefJson.restarted, true);
    assert.equal(serviceCalls[serviceCalls.length - 1].action, 'restart');

    // 5. 留空 appSecret 再次提交（修改 defaultHarness）应自动沿用已存密钥校验并保留旧密钥
    const credKeepSecret = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({
        appId: 'cli_manual_456',
        appSecret: '',
        domain: 'feishu',
        defaultHarness: 'agy',
        autostart: false,
      }),
    });
    assert.equal(credKeepSecret.status, 200);
    assert.equal(credKeepSecret.text.includes(MANUAL_SECRET), false);
    assert.equal(readStoredAppSecret({ configFilePath: cfgPath }), MANUAL_SECRET);
    assert.equal(readRedactedSettings({ configFilePath: cfgPath }).defaultHarness, 'agy');

    // 6. 服务停止与重启
    const stopRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/stop',
      headers: postHeaders,
      body: '{}',
    });
    assert.equal(stopRes.status, 200);
    assert.equal(JSON.parse(stopRes.text).service.running, false);

    const restartRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/service/restart',
      headers: postHeaders,
      body: '{}',
    });
    assert.equal(restartRes.status, 200);
    assert.equal(JSON.parse(restartRes.text).service.running, true);

    // 7. 豆包技能 zip 下载（自动按需打包并输出合法 ZIP）
    const zipRes = await rawHttpRequest({
      port: info.port,
      path: '/api/doubao/skill.zip',
      headers: { Host: hostHeader, Cookie: cookie },
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers['content-type'], 'application/zip');
    assert.equal(zipRes.buffer[0], 0x50);
    assert.equal(zipRes.buffer[1], 0x4b);
    const zipEntries = listZipEntries(zipRes.buffer);
    assert.ok(zipEntries.some((entry) => entry.name.endsWith('SKILL.md')));

    // 8. 豆包连接地址开关
    const tunnelStartRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/doubao/tunnel-start',
      headers: postHeaders,
      body: '{}',
    });
    assert.equal(tunnelStartRes.status, 200);
    assert.equal(JSON.parse(tunnelStartRes.text).tunnel.mcpUrl, 'https://mock-tunnel.example.com/mcp');
    assert.equal(tunnelCalls[0].port, 18920);

    const tunnelStopRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/doubao/tunnel-stop',
      headers: postHeaders,
      body: '{}',
    });
    assert.equal(tunnelStopRes.status, 200);
    assert.equal(JSON.parse(tunnelStopRes.text).tunnel.running, false);

    // 9. 受控读取豆包 MCP 连接密钥（绝不泄漏 App Secret，且同步注册进脱敏过滤器；首次生成触发 restart）
    const tokenRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/doubao/mcp-token',
      headers: postHeaders,
      body: '{}',
    });
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.text.includes(MANUAL_SECRET), false);
    assert.equal(tokenRes.text.includes(QR_SECRET), false);
    const tokenJson = JSON.parse(tokenRes.text);
    assert.match(tokenJson.token, /^[0-9a-f]{48}$/);
    assert.equal(redactSensitive(`Bearer ${tokenJson.token}`).includes(tokenJson.token), false, 'DOUBAO_MCP_TOKEN 应已注册脱敏');

    // 清掉旧配置里的 DOUBAO_MCP_TOKEN 后模拟首次生成，确认运行中自动触发 restart
    const rawWithoutToken = fs
      .readFileSync(cfgPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => !line.startsWith('DOUBAO_MCP_TOKEN='))
      .join('\n');
    fs.writeFileSync(cfgPath, rawWithoutToken, 'utf8');
    const callsBeforeFreshToken = serviceCalls.length;
    const freshTokenRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/doubao/mcp-token',
      headers: postHeaders,
      body: '{}',
    });
    assert.equal(freshTokenRes.status, 200);
    const freshTokenJson = JSON.parse(freshTokenRes.text);
    assert.equal(freshTokenJson.generated, true);
    assert.equal(freshTokenJson.restarted, true);
    assert.equal(serviceCalls.length, callsBeforeFreshToken + 1);
    assert.equal(serviceCalls[serviceCalls.length - 1].action, 'restart');
    assert.equal(
      redactSensitive(`token=${freshTokenJson.token}`).includes(freshTokenJson.token),
      false,
      '首次生成的 DOUBAO_MCP_TOKEN 必须立即注册进脱敏过滤器',
    );

    // 10. 日志零密钥泄露核验
    const allLogs = memLogger.entries.join('\n');
    assert.equal(allLogs.includes(QR_SECRET), false, '日志中不得包含 QR App Secret');
    assert.equal(allLogs.includes(MANUAL_SECRET), false, '日志中不得包含手动 App Secret');
    assert.equal(allLogs.includes(BAD_SECRET), false, '日志中不得包含错误 App Secret');
  } finally {
    await web.close();
    clearSensitiveSecrets();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows 无黑框双击启动脚本：窗口样式 0 且拉起 --setup-web --open-browser', () => {
  const opsVbs = path.join(REPO_ROOT, 'ops', 'open-control-center.vbs');
  const rootVbs = path.join(REPO_ROOT, '双击打开飞书助手配置.vbs');

  for (const filePath of [opsVbs, rootVbs]) {
    assert.ok(fs.existsSync(filePath), `启动脚本应存在: ${filePath}`);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(content.includes('CreateObject("WScript.Shell")'), '应使用 WScript.Shell');
    assert.match(content, /shell\.Run\s+cmd,\s*0,\s*False/i, '应使用窗口样式 0 隐藏黑框运行');
    assert.ok(content.includes('--setup-web --open-browser'), '应以 --setup-web --open-browser 参数拉起配置中心');
    assert.ok(content.includes('src\\index.mjs'), '应指向 src\\index.mjs');
    assert.ok(
      content.includes('""" & entryScript & """') || content.includes('q & entryScript & q'),
      '应对 entryScript 路径稳妥加双引号',
    );
    assert.ok(content.includes('MsgBox'), '未装 Node.js 报错时应提供中文提示弹窗');
  }
});


test('web-server 负责人身份与使用权限：默认推荐档、改档位不重启、4 位配对码换绑受同源与令牌保护、过期自动作废', async () => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'onboarding-settings.tmp.cfg');
  const dataDir = path.join(tmpDir, 'data');
  const ownerFile = path.join(dataDir, 'owner-state.json');
  let clock = Date.parse('2026-11-26T08:00:00.000Z');
  const serviceCalls = [];

  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    dataDir,
    port: 0,
    now: () => clock,
    discoverHarnesses: async () => [{ id: 'agy', name: 'Antigravity CLI', installed: true, ready: true, reason: 'ok' }],
    qrManager: { async start() { return { sessionId: 's', authUrl: 'https://open.feishu.cn/x', expiresIn: 60 }; }, async poll() { return { status: 'pending' }; } },
    tunnelManager: { async getStatus() { return { running: false }; } },
    serviceController: {
      async getStatus() {
        return { running: true, pid: 4321, message: '运行中' };
      },
      async startBackground(opts) {
        serviceCalls.push({ action: 'startBackground', opts });
        return { running: true };
      },
      async stop() {
        serviceCalls.push({ action: 'stop' });
        return { running: false };
      },
      async restart(opts) {
        serviceCalls.push({ action: 'restart', opts });
        return { running: true };
      },
    },
  });

  const info = await web.start();
  const hostHeader = `127.0.0.1:${info.port}`;
  const originHeader = `http://127.0.0.1:${info.port}`;
  try {
    const setupRes = await rawHttpRequest({
      port: info.port,
      path: `/setup?token=${info.bootToken}`,
      headers: { Host: hostHeader },
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookiePair(setupRes.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupRes.text);
    const getHeaders = { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf };
    const postHeaders = { ...getHeaders, Origin: originHeader, 'Content-Type': 'application/json' };

    // 首帧：默认推荐档已选中，配对码收起；只读不落盘
    assert.match(setupRes.text, /value="group_collab" checked>/);
    assert.match(setupRes.text, /id="ownerBlock"[^>]*data-owner="pending" data-pairing="off"/);
    assert.equal(fs.existsSync(ownerFile), false, '单纯读取不得创建负责人状态文件');

    // 1. GET /api/status 与 /api/state 同源同构，带默认档位与待认领状态
    for (const p of ['/api/status', '/api/state']) {
      const res = await rawHttpRequest({ port: info.port, path: p, headers: getHeaders });
      assert.equal(res.status, 200, p);
      const json = JSON.parse(res.text);
      assert.equal(json.accessMode, 'group_collab');
      assert.deepEqual(json.owner, { bound: false, maskedId: '', boundAt: '', boundVia: '', pendingRebind: null });
    }

    // 2. 只改使用权限：写进负责人状态文件，绝不重启后台（不打断正在进行的飞书对话）
    const prefRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/settings/preferences',
      headers: postHeaders,
      body: JSON.stringify({ accessMode: 'solo' }),
    });
    assert.equal(prefRes.status, 200);
    const prefJson = JSON.parse(prefRes.text);
    assert.equal(prefJson.ok, true);
    assert.equal(prefJson.restarted, false);
    assert.equal(prefJson.accessMode, 'solo');
    assert.equal(serviceCalls.length, 0, '改使用权限不得重启或停止后台');
    const savedOwner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    assert.equal(savedOwner.version, 1);
    assert.equal(savedOwner.accessMode, 'solo');
    assert.deepEqual(Object.keys(savedOwner).sort(), ['accessMode', 'boundAt', 'boundVia', 'ownerOpenId', 'pendingRebind', 'version']);

    const afterPref = JSON.parse((await rawHttpRequest({ port: info.port, path: '/api/state', headers: getHeaders })).text);
    assert.equal(afterPref.accessMode, 'solo');

    // 非法档位：400，原值不变
    const badPref = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/settings/preferences',
      headers: postHeaders,
      body: JSON.stringify({ accessMode: 'everyone' }),
    });
    assert.equal(badPref.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).accessMode, 'solo');
    assert.equal(serviceCalls.length, 0);

    // 3. 换绑接口：缺令牌、缺来源、跨站一律 403
    const rebindBody = JSON.stringify({ action: 'start' });
    for (const [label, headers] of [
      ['缺 CSRF', { Host: hostHeader, Cookie: cookie, Origin: originHeader, 'Content-Type': 'application/json' }],
      ['缺 Origin', { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }],
      ['跨站 Origin', { ...postHeaders, Origin: 'https://evil.example.com' }],
      ['缺 Cookie', { Host: hostHeader, Origin: originHeader, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }],
    ]) {
      const denied = await rawHttpRequest({ port: info.port, method: 'POST', path: '/api/owner/rebind', headers, body: rebindBody });
      assert.equal(denied.status, 403, `${label} 应被拦截`);
    }
    assert.equal(fs.existsSync(ownerFile) && JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pendingRebind, null);

    const badAction = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/owner/rebind',
      headers: postHeaders,
      body: JSON.stringify({ action: 'steal' }),
    });
    assert.equal(badAction.status, 400);

    // 4. 生成 4 位配对码，10 分钟有效，写盘并出现在状态里
    const startRes = await rawHttpRequest({ port: info.port, method: 'POST', path: '/api/owner/rebind', headers: postHeaders, body: rebindBody });
    assert.equal(startRes.status, 200);
    const startJson = JSON.parse(startRes.text);
    assert.equal(startJson.ok, true);
    assert.equal(startJson.pendingRebind.active, true);
    assert.match(startJson.pendingRebind.code, /^\d{4}$/);
    assert.equal(Date.parse(startJson.pendingRebind.expiresAt) - clock, 10 * 60 * 1000);
    const pendingOnDisk = JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pendingRebind;
    assert.equal(pendingOnDisk.code, startJson.pendingRebind.code);
    assert.equal(pendingOnDisk.expiresAt, startJson.pendingRebind.expiresAt);
    assert.equal(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).accessMode, 'solo', '换绑不影响使用权限');

    const midState = JSON.parse((await rawHttpRequest({ port: info.port, path: '/api/status', headers: getHeaders })).text);
    assert.deepEqual(midState.owner.pendingRebind, startJson.pendingRebind);

    // 刷新页面：配对码首帧直出并自动展开
    const reload = await rawHttpRequest({ port: info.port, path: '/setup', headers: { Host: hostHeader, Cookie: cookie } });
    assert.equal(reload.status, 200);
    assert.match(reload.text, /id="ownerBlock"[^>]*data-pairing="on"/);
    assert.ok(reload.text.includes(`aria-label="配对码 ${startJson.pendingRebind.code.split('').join(' ')}"`));

    // 5. 取消换绑
    const cancelRes = await rawHttpRequest({
      port: info.port,
      method: 'POST',
      path: '/api/owner/rebind',
      headers: postHeaders,
      body: JSON.stringify({ action: 'cancel' }),
    });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(JSON.parse(cancelRes.text).pendingRebind, null);
    assert.equal(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pendingRebind, null);

    // 6. 过期：10 分钟后状态里不再给出配对码
    await rawHttpRequest({ port: info.port, method: 'POST', path: '/api/owner/rebind', headers: postHeaders, body: rebindBody });
    clock += 10 * 60 * 1000 + 1;
    const expiredState = JSON.parse((await rawHttpRequest({ port: info.port, path: '/api/state', headers: getHeaders })).text);
    assert.equal(expiredState.owner.pendingRebind, null, '过期配对码视为不存在');

    // 7. 机器人侧认领后（另一路写盘）：网页只露打码后的编号
    const claimed = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    claimed.ownerOpenId = 'ou_1234567890abcdef_owner';
    claimed.boundAt = new Date(clock).toISOString();
    claimed.boundVia = 'first_dm';
    claimed.pendingRebind = null;
    fs.writeFileSync(ownerFile, JSON.stringify(claimed));
    const boundRes = await rawHttpRequest({ port: info.port, path: '/api/state', headers: getHeaders });
    const boundJson = JSON.parse(boundRes.text);
    assert.equal(boundJson.owner.bound, true);
    assert.equal(boundJson.owner.boundVia, 'first_dm');
    assert.equal(boundJson.owner.maskedId, 'ou_12…wner');
    assert.equal(boundRes.text.includes('ou_1234567890abcdef_owner'), false, '完整个人编号绝不进网页');
    assert.equal(serviceCalls.length, 0, '全程没有任何重启');
  } finally {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('web-server 负责人身份：注入外部控制器优先使用；扫码带个人编号顺手认领；换机器人清空旧负责人等首条私聊', async () => {
  // A. 注入控制器：读写都交给它
  const tmpA = createTempDir();
  const calls = [];
  let injected = { version: 1, ownerOpenId: 'ou_injected_owner_9999', boundAt: '2026-11-01T00:00:00.000Z', boundVia: 'first_dm', accessMode: 'org_open', pendingRebind: null };
  const controller = {
    getState() {
      calls.push('getState');
      return injected;
    },
    setAccessMode(mode) {
      calls.push(`setAccessMode:${mode}`);
      injected = { ...injected, accessMode: mode };
    },
    startRebind() {
      calls.push('startRebind');
      injected = { ...injected, pendingRebind: { code: '0420', expiresAt: new Date(Date.now() + 600000).toISOString() } };
    },
    cancelRebind() {
      calls.push('cancelRebind');
      injected = { ...injected, pendingRebind: null };
    },
  };
  const webA = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: path.join(tmpA, 'cfg.tmp'),
    port: 0,
    ownerAccess: controller,
    discoverHarnesses: async () => [],
    tunnelManager: { async getStatus() { return { running: false }; } },
    serviceController: { async getStatus() { return { running: false }; }, async startBackground() { return { running: true }; }, async stop() { return { running: false }; } },
  });
  const infoA = await webA.start();
  try {
    const hostHeader = `127.0.0.1:${infoA.port}`;
    const setupRes = await rawHttpRequest({ port: infoA.port, path: `/setup?token=${infoA.bootToken}`, headers: { Host: hostHeader } });
    const cookie = extractCookiePair(setupRes.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupRes.text);
    const getHeaders = { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf };
    const postHeaders = { ...getHeaders, Origin: `http://${hostHeader}`, 'Content-Type': 'application/json' };
    assert.match(setupRes.text, /value="org_open" checked>/);
    assert.match(setupRes.text, /data-owner="bound"/);

    const state = JSON.parse((await rawHttpRequest({ port: infoA.port, path: '/api/status', headers: getHeaders })).text);
    assert.equal(state.accessMode, 'org_open');
    assert.equal(state.owner.bound, true);

    const pref = JSON.parse(
      (await rawHttpRequest({ port: infoA.port, method: 'POST', path: '/api/settings/preferences', headers: postHeaders, body: JSON.stringify({ accessMode: 'group_collab' }) })).text,
    );
    assert.equal(pref.restarted, false);
    assert.equal(pref.accessMode, 'group_collab');
    const start = JSON.parse(
      (await rawHttpRequest({ port: infoA.port, method: 'POST', path: '/api/owner/rebind', headers: postHeaders, body: JSON.stringify({ action: 'start' }) })).text,
    );
    assert.equal(start.pendingRebind.code, '0420');
    await rawHttpRequest({ port: infoA.port, method: 'POST', path: '/api/owner/rebind', headers: postHeaders, body: JSON.stringify({ action: 'cancel' }) });
    assert.ok(calls.includes('setAccessMode:group_collab'));
    assert.ok(calls.includes('startRebind'));
    assert.ok(calls.includes('cancelRebind'));
    assert.equal(fs.existsSync(path.join(tmpA, 'data', 'owner-state.json')), false, '有外部控制器时不写兜底文件');
  } finally {
    await webA.close();
    fs.rmSync(tmpA, { recursive: true, force: true });
  }

  // B. 扫码成功：带个人编号就认领；之后手动换成另一个机器人，旧负责人清空待首条私聊认领
  const tmpB = createTempDir();
  const dataDir = path.join(tmpB, 'data');
  const ownerFile = path.join(dataDir, 'owner-state.json');
  const webB = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: path.join(tmpB, 'cfg.tmp'),
    dataDir,
    port: 0,
    discoverHarnesses: async () => [],
    qrManager: {
      async start() {
        return { sessionId: 'qr_owner', authUrl: 'https://open.feishu.cn/mock', expiresIn: 180 };
      },
      async poll() {
        return { status: 'confirmed', appId: 'cli_owner_qr_1', appSecret: 'sec_owner_qr_secret_1', domain: 'feishu', operatorOpenId: 'ou_scanner_owner_77' };
      },
    },
    renderQrSvg: () => '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    verifyCredentials: async () => ({ ok: true }),
    tunnelManager: { async getStatus() { return { running: false }; } },
    serviceController: { async getStatus() { return { running: false }; }, async startBackground() { return { running: true }; }, async stop() { return { running: false }; } },
  });
  const infoB = await webB.start();
  try {
    const hostHeader = `127.0.0.1:${infoB.port}`;
    const setupRes = await rawHttpRequest({ port: infoB.port, path: `/setup?token=${infoB.bootToken}`, headers: { Host: hostHeader } });
    const cookie = extractCookiePair(setupRes.headers['set-cookie']);
    const csrf = extractCsrfFromHtml(setupRes.text);
    const getHeaders = { Host: hostHeader, Cookie: cookie, 'X-CSRF-Token': csrf };
    const postHeaders = { ...getHeaders, Origin: `http://${hostHeader}`, 'Content-Type': 'application/json' };

    await rawHttpRequest({ port: infoB.port, method: 'POST', path: '/api/qr/start', headers: postHeaders, body: JSON.stringify({ domain: 'feishu' }) });
    const poll = await rawHttpRequest({ port: infoB.port, path: '/api/qr/poll?sessionId=qr_owner', headers: getHeaders });
    assert.equal(JSON.parse(poll.text).status, 'confirmed');
    assert.equal(poll.text.includes('ou_scanner_owner_77'), false, '扫码结果不回显个人编号');
    const afterQr = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    assert.equal(afterQr.ownerOpenId, 'ou_scanner_owner_77');
    assert.equal(afterQr.boundVia, 'qr_register');
    assert.ok(afterQr.boundAt);

    const manual = await rawHttpRequest({
      port: infoB.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({ appId: 'cli_owner_other_2', appSecret: 'sec_owner_other_secret_2', domain: 'feishu' }),
    });
    assert.equal(manual.status, 200);
    const afterSwitch = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    assert.equal(afterSwitch.ownerOpenId, '', '换了机器人，旧机器人下的个人编号作废');
    assert.equal(afterSwitch.pendingRebind, null);

    // 同一个机器人重新保存：负责人状态不动
    afterSwitch.ownerOpenId = 'ou_same_bot_owner_88';
    fs.writeFileSync(ownerFile, JSON.stringify(afterSwitch));
    await rawHttpRequest({
      port: infoB.port,
      method: 'POST',
      path: '/api/credentials/save-and-start',
      headers: postHeaders,
      body: JSON.stringify({ appId: 'cli_owner_other_2', appSecret: '', domain: 'feishu' }),
    });
    assert.equal(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).ownerOpenId, 'ou_same_bot_owner_88');
  } finally {
    await webB.close();
    clearSensitiveSecrets();
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});
