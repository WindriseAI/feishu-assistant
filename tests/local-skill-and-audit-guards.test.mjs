import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createDoubaoMcpServer } from '../src/doubao-mcp.mjs';
import { createCustomHarnessStore } from '../src/harnesses/custom-store.mjs';
import {
  getDoubaoLocalSkillStatus,
  installDoubaoLocalSkill,
  uninstallDoubaoLocalSkill,
} from '../src/onboarding/doubao-local-skill.mjs';
import { createHarnessRoutesHandler } from '../src/onboarding/harness-routes.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');

function createTempDir(prefix = 'feishu-local-skill-') {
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

async function loginSession({ port, bootToken }) {
  const setupRes = await rawHttpRequest({
    port,
    path: `/setup?token=${bootToken}`,
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(setupRes.status, 200);
  return {
    cookie: extractCookiePair(setupRes.headers['set-cookie']),
    csrf: extractCsrfFromHtml(setupRes.text),
    host: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
  };
}

function writeConfig(tmpDir) {
  const cfgPath = path.join(tmpDir, 'settings.cfg');
  fs.writeFileSync(
    cfgPath,
    ['FEISHU_APP_ID=cli_local_skill_test', 'FEISHU_APP_SECRET=secret_local_skill_test', ''].join('\n'),
    'utf8',
  );
  return cfgPath;
}

test('local skill installer writes only the Doubao-private skill dir with ownership marker and no leaks', () => {
  const home = createTempDir('feishu-local-skill-home-');
  try {
    const status = installDoubaoLocalSkill({ homeDir: home, configFilePath: 'C:/fake/settings.cfg', mcpPort: 18920 });
    assert.equal(status.installed, true);
    assert.equal(status.mode, 'local-native');
    assert.equal(status.skillDirs.length, 1);
    const dir = status.skillDirs[0];
    assert.match(dir, /Doubao[\\/]skills[\\/]feishu-local-ai$/);
    assert.equal(fs.existsSync(path.join(home, '.agents')), false, '不得写入 Codex/Claude/Antigravity 共用的 ~/.agents/skills');
    const markdown = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    assert.equal(/[\u2013\u2014]/.test(markdown), false, 'SKILL.md 不得含长短破折号');
    assert.ok(markdown.includes('Antigravity'));
    const fm = /^---\n([\s\S]*?)\n---/.exec(markdown);
    assert.ok(fm, 'SKILL.md 需要 frontmatter');
    assert.match(fm[1], /^name: feishu-local-ai$/m);
    const description = /^description: (.+)$/m.exec(fm[1])[1];
    assert.ok(description.length <= 1024, `description 过长：${description.length}`);
    for (const phrase of ['只在用户点名时使用', '不要用于', '做 PPT', '做表格', '总结', '没有点名就绝不调用']) {
      assert.ok(description.includes(phrase), `description 缺少边界：${phrase}`);
    }
    assert.equal(/[A-Za-z]:[\\/]+Users[\\/]/.test(markdown), false);
    const runner = fs.readFileSync(path.join(dir, 'scripts', 'run-local-ai.mjs'), 'utf8');
    assert.ok(runner.includes('127.0.0.1'));
    assert.ok(runner.includes('--message-file') || runner.includes("'message-file'"));
    assert.equal(runner.includes('secret-token-value'), false);
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'local-config.json'), 'utf8'));
    assert.deepEqual(Object.keys(config).sort(), ['configFilePath', 'mcpPort', 'mode', 'version']);
    assert.equal(config.configFilePath, 'C:/fake/settings.cfg','配置路径只能是安装时现场传入的这台电脑自己的路径');
    const marker = JSON.parse(fs.readFileSync(path.join(dir, '.feishu-local-ai-install.json'), 'utf8'));
    assert.equal(marker.product, 'feishu-harness-bot');
    assert.deepEqual(marker.createdDirs, ['Doubao', 'Doubao/skills']);
    const removed = uninstallDoubaoLocalSkill({ homeDir: home });
    assert.equal(removed.removedSkillDirs.length, 1);
    assert.equal(getDoubaoLocalSkillStatus({ homeDir: home }).installed, false);
    assert.deepEqual(fs.readdirSync(home), [], '卸载后连我们新建的 Doubao 目录也要收回');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('installed runner calls local MCP with token from local config, never from argv', async (t) => {
  const home = createTempDir('feishu-local-skill-runner-');
  const token = 'c'.repeat(48);
  const configPath = path.join(home, 'bot-settings.cfg');
  fs.writeFileSync(configPath, `DOUBAO_MCP_TOKEN=${token}\n`, 'utf8');
  const mcp = createDoubaoMcpServer({
    host: '127.0.0.1',
    port: 0,
    bearerToken: token,
    handlers: {
      async list_local_harnesses() {
        return { harnesses: [{ id: 'agy', name: 'Antigravity', ready: true }] };
      },
    },
  });
  const addr = await mcp.start();
  t.after(async () => {
    await mcp.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const status = installDoubaoLocalSkill({ homeDir: home, configFilePath: configPath, mcpPort: addr.port });
  const skillDir = status.skillDirs[0];
  const env = { ...process.env };
  delete env.DOUBAO_MCP_TOKEN;
  delete env.DOUBAO_MCP_PORT;
  const { stdout } = await execFileAsync(process.execPath, [path.join(skillDir, 'scripts', 'run-local-ai.mjs'), 'list'], {
    cwd: skillDir,
    env,
    timeout: 5000,
  });
  assert.ok(stdout.includes('Antigravity'));
  assert.equal(stdout.includes(token), false);
});

test('setup web can install, report and remove local doubao skill through primary and alias routes', async (t) => {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-web-home-');
  const cfgPath = writeConfig(tmpDir);
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    discoverHarnesses: async () => [{ id: 'agy', installed: true, ready: true, reason: 'ok' }],
    serviceController: {
      async getStatus() {
        return { running: false, pid: null, message: '未运行' };
      },
      async startBackground() {
        return { running: true, pid: 1 };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: { async getStatus() { return { running: false }; } },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const baseHeaders = { Host: sess.host, Cookie: sess.cookie, 'X-CSRF-Token': sess.csrf };
  const postHeaders = { ...baseHeaders, Origin: sess.origin, 'Content-Type': 'application/json' };

  const before = JSON.parse((await rawHttpRequest({ port: info.port, path: '/api/state', headers: baseHeaders })).text);
  assert.deepEqual(before.doubaoLocalSkill, { installed: false, skillDirs: [], mode: 'local-native' });

  const installRes = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/doubao/local-skill',
    headers: postHeaders,
    body: '{}',
  });
  assert.equal(installRes.status, 200);
  const installed = JSON.parse(installRes.text);
  assert.equal(installed.ok, true);
  assert.equal(installed.doubaoLocalSkill.installed, true);
  assert.equal(installed.doubaoLocalSkill.skillDirs.length, 1);

  const afterInstall = JSON.parse((await rawHttpRequest({ port: info.port, path: '/api/state', headers: baseHeaders })).text);
  assert.equal(afterInstall.doubaoLocalSkill.installed, true);

  const deleteRes = await rawHttpRequest({
    port: info.port,
    method: 'DELETE',
    path: '/api/doubao/local-skill',
    headers: postHeaders,
  });
  assert.equal(deleteRes.status, 200);
  assert.equal(JSON.parse(deleteRes.text).doubaoLocalSkill.installed, false);

  const aliasRes = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/install-doubao-local-skill',
    headers: postHeaders,
    body: '{}',
  });
  assert.equal(aliasRes.status, 200);
  assert.equal(JSON.parse(aliasRes.text).doubaoLocalSkill.installed, true);

  const unauthDelete = await rawHttpRequest({
    port: info.port,
    method: 'DELETE',
    path: '/api/doubao/local-skill',
    headers: { Host: sess.host, Cookie: sess.cookie },
  });
  assert.equal(unauthDelete.status, 403);
});

async function runSkillRouteScenario(t, { feishuConfigured }) {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-branch-home-');
  const cfgPath = path.join(tmpDir, 'settings.cfg');
  fs.writeFileSync(
    cfgPath,
    feishuConfigured ? ['FEISHU_APP_ID=cli_branch_test', 'FEISHU_APP_SECRET=secret_branch_test', ''].join('\n') : '',
    'utf8',
  );
  const calls = { startBackground: [], uninstallBotService: 0, uninstallAll: 0, stop: 0 };
  let running = false;
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    discoverHarnesses: async () => [{ id: 'agy', installed: true, ready: true, reason: 'ok' }],
    serviceController: {
      async getStatus() {
        return { running, pid: running ? 1 : null, message: running ? '运行中' : '未运行' };
      },
      async startBackground(opts) {
        calls.startBackground.push(opts);
        running = true;
        return { running: true, pid: 1 };
      },
      async stop() {
        calls.stop += 1;
        running = false;
        return { running: false };
      },
      async uninstallBotService() {
        calls.uninstallBotService += 1;
        running = false;
        return { ok: true };
      },
      async uninstallAll() {
        calls.uninstallAll += 1;
        return { ok: true };
      },
    },
    tunnelManager: { async getStatus() { return { running: false }; } },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const postHeaders = {
    Host: sess.host,
    Cookie: sess.cookie,
    'X-CSRF-Token': sess.csrf,
    Origin: sess.origin,
    'Content-Type': 'application/json',
  };
  const installRes = await rawHttpRequest({ port: info.port, method: 'POST', path: '/api/doubao/local-skill', headers: postHeaders, body: '{}' });
  assert.equal(installRes.status, 200);
  assert.equal(JSON.parse(installRes.text).startedService, true);
  const deleteRes = await rawHttpRequest({ port: info.port, method: 'DELETE', path: '/api/doubao/local-skill', headers: postHeaders });
  assert.equal(deleteRes.status, 200);
  return { calls, deleted: JSON.parse(deleteRes.text) };
}

test('without a Feishu bot: install starts Doubao-only service with boot autostart, removal cleans only the bot service', async (t) => {
  const { calls, deleted } = await runSkillRouteScenario(t, { feishuConfigured: false });
  assert.equal(calls.startBackground.length, 1);
  assert.equal(calls.startBackground[0].autoStartOnBoot, true, '只开豆包通道也要开机自启，重启后点名照样能用');
  assert.equal(calls.uninstallBotService, 1, '移除技能时要停掉只为豆包开的后台服务并清掉它的计划任务');
  assert.equal(calls.uninstallAll, 0, '不能顺手把正在用的配置页也卸掉');
  assert.equal(deleted.serviceCleaned, true);
});

test('with a Feishu bot configured: removing the skill never stops the bot', async (t) => {
  const { calls, deleted } = await runSkillRouteScenario(t, { feishuConfigured: true });
  assert.equal(calls.startBackground.length, 1);
  assert.notEqual(calls.startBackground[0].autoStartOnBoot, true, '配了飞书时沿用用户原有的自启设置');
  assert.equal(calls.uninstallBotService, 0, '配了飞书机器人的用户移除技能时，机器人必须照常运行');
  assert.equal(calls.uninstallAll, 0);
  assert.equal(calls.stop, 0);
  assert.equal(deleted.serviceCleaned, false);
});

test('tunnel start refuses when assistant is paused and MCP health is offline', async (t) => {
  const tmpDir = createTempDir();
  const cfgPath = writeConfig(tmpDir);
  const startCalls = [];
  let serviceRunning = false;
  let healthOk = false;
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    port: 0,
    discoverHarnesses: async () => [],
    probeMcpHealth: async () => healthOk,
    serviceController: {
      async getStatus() {
        return { running: serviceRunning, pid: serviceRunning ? 333 : null };
      },
      async startBackground() {
        return { running: true, pid: 333 };
      },
      async restart() {
        return { running: true, pid: 333 };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: {
      async getStatus() {
        return { running: false };
      },
      async start(opts) {
        startCalls.push(opts);
        return { running: true, mcpUrl: 'https://x.trycloudflare.com/mcp', publicUrl: 'https://x.trycloudflare.com' };
      },
      async stop() {
        return { running: false };
      },
    },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const postHeaders = {
    Host: sess.host,
    Cookie: sess.cookie,
    'X-CSRF-Token': sess.csrf,
    Origin: sess.origin,
    'Content-Type': 'application/json',
  };

  const blocked = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/doubao/tunnel-start',
    headers: postHeaders,
    body: '{}',
  });
  assert.equal(blocked.status, 400);
  assert.match(blocked.text, /请先点『恢复运行』让飞书助手在线，再开启远程通道/);
  assert.equal(startCalls.length, 0);

  serviceRunning = true;
  healthOk = true;
  const allowed = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/doubao/tunnel-start',
    headers: postHeaders,
    body: '{}',
  });
  assert.equal(allowed.status, 200);
  assert.equal(startCalls.length, 1);
});

test('preferences validate target repo and refuse false-ready default harness', async (t) => {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-pref-home-');
  const cfgPath = writeConfig(tmpDir);
  const repoDir = path.join(tmpDir, 'real-code-dir');
  const filePath = path.join(tmpDir, 'not-a-dir.txt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(filePath, 'x', 'utf8');
  let harnesses = [];
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    discoverHarnesses: async () => harnesses,
    serviceController: {
      async getStatus() {
        return { running: false };
      },
      async startBackground() {
        return { running: true, pid: 1 };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: { async getStatus() { return { running: false }; } },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const postHeaders = {
    Host: sess.host,
    Cookie: sess.cookie,
    'X-CSRF-Token': sess.csrf,
    Origin: sess.origin,
    'Content-Type': 'application/json',
  };

  const zeroReady = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/settings/preferences',
    headers: postHeaders,
    body: JSON.stringify({ defaultHarness: 'claude', targetRepo: `"${repoDir}"` }),
  });
  assert.equal(zeroReady.status, 200);
  const { readRedactedSettings } = await import('../src/onboarding/env-writer.mjs');
  const saved = readRedactedSettings({ configFilePath: cfgPath });
  assert.equal(saved.defaultHarness, '', '零就绪时不得写入假就绪默认');
  assert.equal(saved.targetRepo, repoDir, '首尾引号应自动剥离');

  const badRepo = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/settings/preferences',
    headers: postHeaders,
    body: JSON.stringify({ targetRepo: filePath }),
  });
  assert.equal(badRepo.status, 400);
  assert.match(badRepo.text, /找不到这个文件夹，请核对路径是否存在/);

  harnesses = [{ id: 'agy', installed: true, ready: true, reason: 'ok' }];
  const readyDefault = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/settings/preferences',
    headers: postHeaders,
    body: JSON.stringify({ defaultHarness: 'agy' }),
  });
  assert.equal(readyDefault.status, 200);
  assert.equal(readRedactedSettings({ configFilePath: cfgPath }).defaultHarness, 'agy');
});

test('org_open is blocked until owner claim is complete', async (t) => {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-owner-home-');
  const cfgPath = writeConfig(tmpDir);
  let ownerState = { ownerOpenId: '', accessMode: 'solo' };
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    ownerAccess: {
      async getState() {
        return { ...ownerState };
      },
      async setAccessMode(mode) {
        ownerState = { ...ownerState, accessMode: mode };
      },
    },
    discoverHarnesses: async () => [],
    serviceController: {
      async getStatus() {
        return { running: false };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: { async getStatus() { return { running: false }; } },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const postHeaders = {
    Host: sess.host,
    Cookie: sess.cookie,
    'X-CSRF-Token': sess.csrf,
    Origin: sess.origin,
    'Content-Type': 'application/json',
  };

  const blocked = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/settings/preferences',
    headers: postHeaders,
    body: JSON.stringify({ accessMode: 'org_open' }),
  });
  assert.equal(blocked.status, 400);
  assert.match(blocked.text, /请先用你自己的飞书私聊机器人发第一句话完成绑定/);

  ownerState = { ...ownerState, ownerOpenId: 'ou_owner' };
  const allowed = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/settings/preferences',
    headers: postHeaders,
    body: JSON.stringify({ accessMode: 'org_open' }),
  });
  assert.equal(allowed.status, 200);
});

test('ask-why web answers are cleaned of terminal, npm and credential wording', async (t) => {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-ask-home-');
  const cfgPath = writeConfig(tmpDir);
  const dataDir = path.join(tmpDir, 'data');
  const harnessRoutes = createHarnessRoutesHandler({
    projectRoot: REPO_ROOT,
    dataDir,
    customStore: createCustomHarnessStore({ dataDir }),
    validateRequest: () => ({ ok: true }),
    getPort: () => 18921,
    discoverHarnesses: async () => [{ id: 'agy', installed: true, ready: true, reason: 'ok' }],
    runHarnessDiagnostics: async () => ({ findings: [], readyHarnesses: [], quickActions: [], countsByCategory: {} }),
    askReadyAiForDiagnosis: async () => ({
      usedAi: true,
      answer: '请在终端运行 npm install -g badtool，凭证已过期',
      advice: '在终端运行 badtool，凭证已过期',
      message: 'npm install -g badtool 然后重启',
    }),
  });
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    harnessRoutes,
    discoverHarnesses: async () => [{ id: 'agy', installed: true, ready: true, reason: 'ok' }],
    serviceController: {
      async getStatus() {
        return { running: false };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: { async getStatus() { return { running: false }; } },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const response = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/harnesses/ask-why',
    headers: {
      Host: sess.host,
      Cookie: sess.cookie,
      'X-CSRF-Token': sess.csrf,
      Origin: sess.origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: 'badtool' }),
  });
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.text);
  const allText = `${payload.answer}\n${payload.advice}\n${payload.message}`;
  assert.equal(/在终端运行/.test(allText), false);
  assert.equal(/npm install -g/i.test(allText), false);
  assert.equal(allText.includes('凭证'), false);
});

test('uninstall flushes success then closes setup web after 400ms and scripts exclude the current PID', async (t) => {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-unin-home-');
  const cfgPath = writeConfig(tmpDir);
  const runtimeStateFile = path.join(tmpDir, 'onboarding-web.json');
  const uninstallCalls = [];
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    runtimeStateFile,
    closeSetupWebAfterUninstall: true,
    discoverHarnesses: async () => [],
    serviceController: {
      async getStatus() {
        return { running: true, pid: 777 };
      },
      async uninstallAll(opts) {
        uninstallCalls.push(opts);
        return { ok: true, message: '已停止' };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: {
      async getStatus() {
        return { running: false };
      },
      async stop() {
        return { running: false };
      },
    },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sess = await loginSession({ port: info.port, bootToken: info.bootToken });
  const response = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/service/uninstall',
    headers: {
      Host: sess.host,
      Cookie: sess.cookie,
      'X-CSRF-Token': sess.csrf,
      Origin: sess.origin,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).ok, true);
  assert.equal(uninstallCalls.length, 1);
  assert.equal(uninstallCalls[0].excludePid, process.pid);
  assert.equal(uninstallCalls[0].killSetupWeb, false);

  await new Promise((resolve) => setTimeout(resolve, 550));
  await assert.rejects(
    rawHttpRequest({ port: info.port, path: '/healthz', headers: { Host: sess.host } }),
    /ECONNREFUSED|socket hang up/i,
  );

  const stopScript = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'stop-bot.ps1'), 'utf8');
  const uninstallScript = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'uninstall-task.ps1'), 'utf8');
  assert.ok(stopScript.includes('$ExcludePid'));
  assert.ok(uninstallScript.includes('-ExcludePid'));
});

test('SSR setup page renders initial doubaoLocalSkill state without flash and gates loginAction button by whitelist', async (t) => {
  const tmpDir = createTempDir();
  const home = createTempDir('feishu-local-skill-ssr-home-');
  const cfgPath = writeConfig(tmpDir);
  const web = createOnboardingWebServer({
    projectRoot: REPO_ROOT,
    configFilePath: cfgPath,
    localSkillHomeDir: home,
    port: 0,
    discoverHarnesses: async () => [
      { id: 'agy', name: 'Antigravity', label: 'Antigravity', installed: true, ready: true, reason: 'ok' },
      {
        id: 'claude',
        name: 'Claude Code',
        label: 'Claude',
        installed: true,
        ready: false,
        reason: '未登录',
        loginAction: { supported: true, harnessId: 'claude' },
      },
      {
        id: 'qwen',
        name: 'Qwen Code',
        label: 'Qwen',
        installed: true,
        ready: false,
        reason: '未登录',
        loginAction: { supported: false, harnessId: 'qwen' },
      },
    ],
    serviceController: {
      async getStatus() {
        return { running: true, pid: 888 };
      },
      async startBackground() {
        return { running: true, pid: 888 };
      },
      async restart() {
        return { running: true, pid: 888 };
      },
      async stop() {
        return { running: false };
      },
    },
    tunnelManager: { async getStatus() { return { running: false }; } },
  });
  const info = await web.start();
  t.after(async () => {
    await web.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const beforeRes = await rawHttpRequest({
    port: info.port,
    path: `/setup?token=${info.bootToken}`,
    headers: { Host: `127.0.0.1:${info.port}` },
  });
  assert.equal(beforeRes.status, 200);
  assert.match(beforeRes.text, /id="doubaoPanel" class="panel dash-doubao" data-tunnel="off" data-local="off"/);
  // 还没连飞书时，接入页上也有同一个「一键装进本机豆包工作」入口（不用先建飞书机器人）
  assert.match(beforeRes.text, /id="onboardLocal" class="foot-line onboard-local" data-local="off"/);
  assert.ok(beforeRes.text.includes('id="btnOnboardLocalInstall"'));
  // 扫码不可用时页面会自动切到粘贴密钥页，入口不能只挂在扫码页上
  assert.doesNotMatch(beforeRes.text, /id="onboardLocal"[^>]*foot-qr-only/, '粘贴密钥页上也要能装进豆包工作');
  assert.ok(beforeRes.text.includes('id="armOnboardLocal"'));
  assert.ok(beforeRes.text.includes('data-login-id="claude"'));
  assert.equal(beforeRes.text.includes('data-login-id="qwen"'), false, '非白名单工具不应渲染登录窗口按钮');

  const cookie = extractCookiePair(beforeRes.headers['set-cookie']);
  const csrf = extractCsrfFromHtml(beforeRes.text);
  const installRes = await rawHttpRequest({
    port: info.port,
    method: 'POST',
    path: '/api/doubao/local-skill',
    headers: {
      Host: `127.0.0.1:${info.port}`,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      Origin: `http://127.0.0.1:${info.port}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(installRes.status, 200);

  const afterRes = await rawHttpRequest({
    port: info.port,
    path: '/setup',
    headers: { Host: `127.0.0.1:${info.port}`, Cookie: cookie },
  });
  assert.equal(afterRes.status, 200);
  assert.match(afterRes.text, /id="doubaoPanel" class="panel dash-doubao" data-tunnel="off" data-local="on"/);
  assert.match(afterRes.text, /id="onboardLocal" class="foot-line onboard-local" data-local="on"/);
});