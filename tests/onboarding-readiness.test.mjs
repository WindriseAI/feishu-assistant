// 网页一键配置：授权链接增量申请权限 + 连上之后的就绪检查（缺权限 / 可用范围只有自己）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  ONECLICK_TEMPLATE_TENANT_SCOPES,
  appendRegistrationAddons,
  checkFeishuAppReadiness,
  encodeRegistrationAddons,
  listAddonTenantScopes,
  loadRequiredTenantScopes,
} from '../src/onboarding/qr-registration.mjs';
import { encodeQrMatrix } from '../src/onboarding/qr-svg.mjs';
import { FEISHU_DOC_READ_SCOPES } from '../src/infra/feishu-doc-reader.mjs';
import { createNoopLogger } from '../src/logger.mjs';
import { createOnboardingWebServer } from '../src/onboarding/web-server.mjs';

function decodeAddons(encoded) {
  return JSON.parse(zlib.gunzipSync(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).toString('utf8'));
}

test('权限清单同步：读文档要的权限都在 ops/feishu-permissions.json 与一键配置文档里', () => {
  const manifest = loadRequiredTenantScopes();
  for (const scope of FEISHU_DOC_READ_SCOPES) {
    assert.ok(manifest.includes(scope), `ops/feishu-permissions.json 缺 ${scope}`);
  }
  const doc = fs.readFileSync(path.resolve('skill/feishu-harness-bot/references/feishu-oneclick-setup.md'), 'utf8');
  for (const scope of FEISHU_DOC_READ_SCOPES) {
    assert.ok(doc.includes(`"${scope}"`), `一键配置文档的权限 JSON 缺 ${scope}`);
  }
});

test('一键授权链接：只增量申请模板没有的权限，编码与官方 SDK 一致，且能放进二维码', () => {
  const extra = listAddonTenantScopes();
  assert.ok(extra.includes('sheets:spreadsheet:readonly'));
  assert.ok(extra.includes('bitable:app:readonly'));
  assert.ok(!extra.some((s) => ONECLICK_TEMPLATE_TENANT_SCOPES.includes(s)));
  const encoded = encodeRegistrationAddons();
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeAddons(encoded).scopes.tenant, extra);

  const launcher = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&source=node-sdk&tp=sdk';
  const withAddons = appendRegistrationAddons(launcher);
  assert.equal(new URL(withAddons).searchParams.get('user_code'), 'ABCD-EFGH');
  assert.doesNotThrow(() => encodeQrMatrix(withAddons));

  // 超长时宁可不带 addons，也要保证二维码出得来
  const huge = `${launcher}&pad=${'x'.repeat(300)}`;
  assert.equal(appendRegistrationAddons(huge), huge);
});

function fakeFetch({ scopes, visibility, tokenOk = true }) {
  const seen = [];
  const fn = async (url, init = {}) => {
    seen.push({ url, auth: init.headers?.Authorization || '' });
    let body;
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      body = tokenOk ? { code: 0, tenant_access_token: 't-fake', expire: 7200 } : { code: 10014, msg: 'app secret invalid' };
    } else if (url.endsWith('/open-apis/application/v6/scopes')) {
      body = { code: 0, msg: 'success', data: { scopes } };
    } else if (url.includes('/open-apis/application/v2/app/visibility')) {
      body = { code: 0, msg: 'success', data: visibility };
    } else {
      body = { code: 404 };
    }
    return { status: 200, ok: true, text: async () => JSON.stringify(body) };
  };
  fn.seen = seen;
  return fn;
}

test('就绪检查：按真实接口返回算出缺哪些权限，给出直达开通页链接；可用范围只有自己时提示', async () => {
  const granted = ONECLICK_TEMPLATE_TENANT_SCOPES.map((s) => ({ scope_name: s, grant_status: 1 }));
  const fetchImpl = fakeFetch({
    scopes: granted,
    visibility: { has_more_users: 0, is_visible_to_all: 0, user_page_token: '', users: [{ open_id: 'ou_owner' }] },
  });
  const res = await checkFeishuAppReadiness({ appId: 'cli_xxxxxxxxxxxxxxxx', appSecret: 'secret-x', fetchImpl });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.missingScopes.map((m) => m.scope),
    ['sheets:spreadsheet:readonly', 'bitable:app:readonly', 'speech_to_text:speech'],
  );
  assert.equal(res.missingScopes[0].label, '读电子表格');
  assert.equal(
    res.authUrl,
    'https://open.feishu.cn/app/cli_xxxxxxxxxxxxxxxx/auth?q=sheets:spreadsheet:readonly,bitable:app:readonly,speech_to_text:speech&op_from=openapi&token_type=tenant',
  );
  assert.equal(res.visibleOnlyFew, true);
  assert.equal(res.versionUrl, 'https://open.feishu.cn/app/cli_xxxxxxxxxxxxxxxx/version');
  assert.ok(fetchImpl.seen.slice(1).every((c) => c.auth === 'Bearer t-fake'));
  assert.ok(!JSON.stringify(res).includes('secret-x'), '结果里不能带密钥');

  const allGood = await checkFeishuAppReadiness({
    appId: 'cli_xxxxxxxxxxxxxxxx',
    appSecret: 'secret-x',
    fetchImpl: fakeFetch({
      scopes: [...granted, ...['sheets:spreadsheet:readonly', 'bitable:app:readonly', 'speech_to_text:speech'].map((s) => ({ scope_name: s, grant_status: 1 }))],
      visibility: { is_visible_to_all: 1, users: [] },
    }),
  });
  assert.deepEqual(allGood.missingScopes, []);
  assert.equal(allGood.authUrl, '');
  assert.equal(allGood.visibleOnlyFew, false);

  const badToken = await checkFeishuAppReadiness({ appId: 'cli_x', appSecret: 'y', fetchImpl: fakeFetch({ tokenOk: false }) });
  assert.equal(badToken.ok, false);
});

test('配置页在线卡有「还差一步」提示位，链接只放行飞书开放平台域名', async () => {
  const { bootOnboardingClient } = await import('../src/onboarding/ui-client.mjs');
  const src = bootOnboardingClient.toString();
  assert.match(src, /api\/feishu\/readiness/);
  assert.match(src, /\^https:\\\/\\\/open\\\.\(feishu\\\.cn\|larksuite\\\.com\)\\\//);
  const page = fs.readFileSync(path.resolve('src/onboarding/ui-page.mjs'), 'utf8');
  assert.match(page, /id="readinessWrap"/);
  assert.match(page, /群机器人」→「添加机器人」/);
});

function httpReq({ port, method = 'GET', pathName, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('换个浏览器打开：被拦页有就地按钮；重开只认本机同源且限速；复制链接只给已进入本页的会话', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-reopen-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const opened = [];
  const web = createOnboardingWebServer({
    projectRoot: path.resolve('.'),
    configFilePath: path.join(tmpDir, 'reopen.tmp.cfg'),
    dataDir: path.join(tmpDir, 'data'),
    skillZipPath: path.join(tmpDir, 'skill.zip'),
    localSkillHomeDir: path.join(tmpDir, 'home'),
    port: 0,
    logger: createNoopLogger(),
    discoverHarnesses: async () => [],
    probeMcpHealth: async () => false,
    openBrowser: (url) => {
      opened.push(url);
      return true;
    },
    serviceController: {
      async getStatus() {
        return { running: false };
      },
    },
  });
  const info = await web.start();
  t.after(() => web.close());
  const port = info.port;
  const host = `127.0.0.1:${port}`;
  const origin = `http://127.0.0.1:${port}`;

  // 不带令牌：401 被拦页，带就地按钮
  const blocked = await httpReq({ port, pathName: '/setup', headers: { Host: host } });
  assert.equal(blocked.status, 401);
  assert.match(blocked.text, /id="reopenBtn"/);
  assert.match(blocked.text, /换个浏览器打开/);

  // 跨站来源不能触发
  const evil = await httpReq({ port, method: 'POST', pathName: '/api/reopen-setup', headers: { Host: host, Origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(opened.length, 0);

  // 本机同源：在默认浏览器打开带令牌的配置页
  const ok = await httpReq({ port, method: 'POST', pathName: '/api/reopen-setup', headers: { Host: host, Origin: origin } });
  assert.equal(ok.status, 200);
  assert.equal(opened.length, 1);
  assert.ok(opened[0].startsWith(`http://127.0.0.1:${port}/setup?token=`), opened[0].replace(/token=[^&]+/, 'token=***'));
  const again = await httpReq({ port, method: 'POST', pathName: '/api/reopen-setup', headers: { Host: host, Origin: origin } });
  assert.equal(again.status, 429, '限速');

  // 复制链接：没会话拿不到；进了本页才拿得到，且就是带令牌的本页地址
  const noSession = await httpReq({ port, pathName: '/api/setup-link', headers: { Host: host } });
  assert.notEqual(noSession.status, 200);
  const page = await httpReq({ port, pathName: new URL(opened[0]).pathname + new URL(opened[0]).search, headers: { Host: host } });
  assert.equal(page.status, 200);
  assert.match(page.text, /id="copyLinkBtn"/);
  const cookie = String([].concat(page.headers['set-cookie'])[0]).split(';')[0];
  const csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(page.text)[1];
  const link = await httpReq({ port, pathName: '/api/setup-link', headers: { Host: host, Cookie: cookie, 'X-CSRF-Token': csrf } });
  assert.equal(link.status, 200);
  assert.equal(JSON.parse(link.text).url, opened[0]);
});
