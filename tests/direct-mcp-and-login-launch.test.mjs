import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MCP_PROTOCOL_VERSION,
  createDoubaoMcpServer,
  redactMcpUrlTokens,
} from '../src/doubao-mcp.mjs';
import { buildHarnessLoginAction, launchHarnessLogin } from '../src/harnesses/login-launcher.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');

function createTempDir(prefix = 'feishu-direct-mcp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.statusCode || 0, headers: res.headers, text: buffer.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function extractCookiePair(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  return String(first || '').split(';')[0].trim();
}

function extractCsrfFromHtml(html) {
  const match = /<meta\s+name="csrf-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match && match[1], 'expected csrf-token meta in HTML');
  return match[1];
}

function createMemoryLogger() {
  const entries = [];
  const push = (level, msg, meta) => entries.push(`${level} ${msg} ${meta ? JSON.stringify(meta) : ''}`);
  return {
    entries,
    debug: (m, meta) => push('debug', m, meta),
    info: (m, meta) => push('info', m, meta),
    warn: (m, meta) => push('warn', m, meta),
    error: (m, meta) => push('error', m, meta),
  };
}

async function pingVia(url, { headers = {} } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
}

test('redactMcpUrlTokens masks path token and query token, keeps normal paths', () => {
  const token = 'abcdef1234567890abcdef1234567890';
  assert.equal(redactMcpUrlTokens(`/mcp/${token}`), '/mcp/[REDACTED]');
  assert.equal(redactMcpUrlTokens(`/mcp/${token}?x=1`), '/mcp/[REDACTED]?x=1');
  assert.equal(redactMcpUrlTokens(`/mcp?token=${token}`), '/mcp?token=[REDACTED]');
  assert.equal(redactMcpUrlTokens('/messages?sessionId=abc'), '/messages?sessionId=abc');
});

test('MCP server accepts path/query tokens while keeping header auth compatible', async (t) => {
  const bearerToken = 'direct-path-token-0123456789abcdef';
  const mcp = createDoubaoMcpServer({ host: '127.0.0.1', port: 0, bearerToken });
  const addr = await mcp.start();
  t.after(async () => {
    await mcp.close();
  });

  const pathUrl = `${addr.url}/mcp/${encodeURIComponent(bearerToken)}`;
const pathRes = await pingVia(pathUrl);
  assert.equal(pathRes.status, 200);
  const pathJson = await pathRes.json();
  assert.deepEqual(pathJson.result, {});

  const queryUrl = `${addr.url}/mcp?token=${encodeURIComponent(bearerToken)}`;
  const queryRes = await pingVia(queryUrl);
  assert.equal(queryRes.status, 200);

  const headerRes = await pingVia(addr.mcpUrl, { headers: { Authorization: `Bearer ${bearerToken}` } });
  assert.equal(headerRes.status, 200);

  const wrongPathRes = await pingVia(`${addr.url}/mcp/wrong-token-value`);
  assert.equal(wrongPathRes.status, 401);

  const wrongQueryRes = await pingVia(`${addr.url}/mcp?token=wrong-token-value`);
  assert.equal(wrongQueryRes.status, 401);

  const deleteRes = await fetch(pathUrl, { method: 'DELETE' });
  assert.equal(deleteRes.status, 204);

  const getRes = await fetch(pathUrl, { method: 'GET' });
  assert.equal(getRes.status, 405);
});

test('setup web exposes directMcpUrl connector fields and keeps backward tunnel payload', async (t) => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'settings.cfg');
  const token = 'a'.repeat(48);
  fs.writeFileSync(
    cfgPath,
    ['FEISHU_APP_ID=cli_direct_test', 'FEISHU_APP_SECRET=secret_direct_test', `DOUBAO_MCP_TOKEN=${token}`, ''].join('\n'),
    'utf8',
  );
  const tunnel = {
    running: true,
    state: 'running',
    publicUrl: 'https://demo.trycloudflare.com',
    mcpUrl: 'https://demo.trycloudflare.com/mcp',
  };
  const tunnelManager = {
    async getStatus() {
      return tunnel;
    },
    async start() {
      return tunnel;
    },
    async stop() {
      return { ...tunnel, running: false, state: 'stopped' };
    },
  };
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    port: 0,
    discoverHarnesses: async () => [{ id: 'agy', installed: true, ready: true, reason: 'ok' }],
    probeMcpHealth: async () => true,
    tunnelManager,
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
  });

  const setupRes = await rawHttpRequest({
    port: info.port,
    path: `/setup?token=${info.bootToken}`,
    headers: { Host: `127.0.0.1:${info.port}` },
  });
  assert.equal(setupRes.status, 200);
  const cookie = extractCookiePair(setupRes.headers['set-cookie']);
  const csrf = extractCsrfFromHtml(setupRes.text);

  const stateRes = await rawHttpRequest({
    port: info.port,
    path: '/api/state',
    headers: { Host: `127.0.0.1:${info.port}`, Cookie: cookie, 'X-CSRF-Token': csrf },
  });
  assert.equal(stateRes.status, 200);
  const state = JSON.parse(stateRes.text);
  assert.equal(state.tunnel.mcpUrl, tunnel.mcpUrl);
  assert.equal(state.tunnel.directMcpUrl, `https://demo.trycloudflare.com/mcp/${token}`);
  assert.equal(state.doubao.directMcpUrl, `https://demo.trycloudflare.com/mcp/${token}`);
  assert.equal(state.doubao.recommendedConnectorName, '本机AI助手');
  assert.equal(state.doubao.authHeaderName, 'Authorization');
  assert.equal(state.doubao.authHeaderValue, `Bearer ${token}`);

  const startRes = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/doubao/tunnel-start',
    headers: {
      Host: `127.0.0.1:${info.port}`,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      Origin: `http://127.0.0.1:${info.port}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(startRes.status, 200);
  const startJson = JSON.parse(startRes.text);
  assert.equal(startJson.tunnel.mcpUrl, tunnel.mcpUrl);
  assert.equal(startJson.tunnel.directMcpUrl, `https://demo.trycloudflare.com/mcp/${token}`);
  assert.equal(startJson.doubao.directMcpUrl, `https://demo.trycloudflare.com/mcp/${token}`);
});

test('POST /api/launch-harness-login enforces session, CSRF, whitelist and never trusts body paths', async (t) => {
  const tmpDir = createTempDir();
  const cfgPath = path.join(tmpDir, 'settings.cfg');
  fs.writeFileSync(cfgPath, 'FEISHU_APP_ID=cli_launch_test\nFEISHU_APP_SECRET=secret_launch_test\n', 'utf8');
  const expectedBinary = path.join(tmpDir, 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(expectedBinary), { recursive: true });
  fs.writeFileSync(expectedBinary, 'stub', 'utf8');

  const launchCalls = [];
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    port: 0,
    discoverHarnesses: async () => [
      { id: 'claude', installed: true, ready: false, binaryPath: expectedBinary, resolvedBinPath: expectedBinary, reason: '还没登录' },
      { id: 'agy', installed: true, ready: false, binaryPath: expectedBinary, resolvedBinPath: expectedBinary, reason: '还没登录' },
    ],
    loginLauncher: async (args) => {
      launchCalls.push(args);
      return { ok: true, harnessId: args.harnessId, pid: 4242 };
    },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
  });

  const setupRes = await rawHttpRequest({
    port: info.port,
    path: `/setup?token=${info.bootToken}`,
    headers: { Host: `127.0.0.1:${info.port}` },
  });
  const cookie = extractCookiePair(setupRes.headers['set-cookie']);
  const csrf = extractCsrfFromHtml(setupRes.text);
  const postHeaders = {
    Host: `127.0.0.1:${info.port}`,
    Cookie: cookie,
    Origin: `http://127.0.0.1:${info.port}`,
    'Content-Type': 'application/json',
  };

  const noSession = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/launch-harness-login',
    headers: { ...postHeaders, Cookie: '' },
    body: JSON.stringify({ harnessId: 'claude' }),
  });
  assert.equal(noSession.status, 403);

  const noCsrf = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/launch-harness-login',
    headers: postHeaders,
    body: JSON.stringify({ harnessId: 'claude' }),
  });
  assert.equal(noCsrf.status, 403);

  const badWhitelist = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/launch-harness-login',
    headers: { ...postHeaders, 'X-CSRF-Token': csrf },
    body: JSON.stringify({ harnessId: 'agy' }),
  });
  assert.equal(badWhitelist.status, 400);
  assert.equal(launchCalls.length, 0);

  const injectionAttempt = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/launch-harness-login',
    headers: { ...postHeaders, 'X-CSRF-Token': csrf },
    body: JSON.stringify({
      harnessId: 'claude',
      binaryPath: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/c', 'whoami'],
    }),
  });
  assert.equal(injectionAttempt.status, 200);
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0].harnessId, 'claude');
  assert.equal(launchCalls[0].binaryPath, expectedBinary);
  assert.equal(Object.prototype.hasOwnProperty.call(launchCalls[0], 'args'), false);

  const refused = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/launch-harness-login',
    headers: { ...postHeaders, 'X-CSRF-Token': csrf },
    body: JSON.stringify({ harnessId: 'claude; rm -rf /' }),
  });
  assert.equal(refused.status, 400);
});

test('launchHarnessLogin uses fixed whitelist args and absolute path only', () => {
  assert.deepEqual(buildHarnessLoginAction('claude', false), {
    supported: true,
    harnessId: 'claude',
    buttonLabel: '打开登录窗口',
  });
  assert.equal(buildHarnessLoginAction('claude', true), null);
  assert.deepEqual(buildHarnessLoginAction('agy', false), { supported: false, harnessId: 'agy' });

  const spawnCalls = [];
  const result = launchHarnessLogin({
    harnessId: 'opencode',
    binaryPath: '/opt/bin/opencode',
    platform: 'linux',
    existsSync: () => true,
    spawnImpl: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      return { pid: 99, unref() {} };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, '/opt/bin/opencode');
  assert.deepEqual(spawnCalls[0].args, ['auth', 'login']);
  assert.equal(spawnCalls[0].options.shell, false);

  const winCalls = [];
  const winResult = launchHarnessLogin({
    harnessId: 'claude',
    binaryPath: 'C:\\tools\\claude.cmd',
    platform: 'win32',
    existsSync: () => true,
    spawnImpl: (command, args, options) => {
      winCalls.push({ command, args, options });
      return { pid: 100, unref() {} };
    },
  });
  assert.equal(winResult.ok, true);
  assert.deepEqual(winCalls[0].args, ['/c', 'start', '', 'C:\\tools\\claude.cmd', 'login']);
  assert.equal(winCalls[0].options.shell, false);

  const relativeRejected = launchHarnessLogin({
    harnessId: 'claude',
    binaryPath: 'claude',
    existsSync: () => true,
    spawnImpl: () => {
      throw new Error('must not spawn');
    },
  });
  assert.equal(relativeRejected.ok, false);
  assert.equal(relativeRejected.statusCode, 404);
});

test('no user-facing terminal-command hints remain in harness copy', () => {
  const files = [
    path.join(REPO_ROOT, 'src', 'harnesses', 'registry.mjs'),
    path.join(REPO_ROOT, 'src', 'harnesses', 'catalog.mjs'),
    path.join(REPO_ROOT, 'src', 'harnesses', 'diagnostic-doctor.mjs'),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(source.includes('在终端运行'), false, `${path.basename(file)} 不得残留终端命令提示`);
  }
  const registry = fs.readFileSync(files[0], 'utf8');
  assert.equal(registry.includes('凭证'), false, 'registry 不得残留「凭证」黑话');

  for (const docFile of [
    path.join(REPO_ROOT, 'docs', 'BEGINNER-SETUP.md'),
    path.join(REPO_ROOT, 'skill', 'feishu-harness-bot', 'SKILL.md'),
    path.join(REPO_ROOT, 'skill', 'feishu-harness-bot', 'references', 'feishu-oneclick-setup.md'),
    path.join(REPO_ROOT, 'doubao-work-skill', 'feishu-local-harness', 'SKILL.md'),
  ]) {
    const doc = fs.readFileSync(docFile, 'utf8');
    assert.equal(doc.includes('在终端运行'), false, `${path.basename(docFile)} 不得残留终端命令提示`);
    assert.equal(/[\u2013\u2014]/.test(doc), false, `${path.basename(docFile)} 不得使用长短破折号`);
  }
});