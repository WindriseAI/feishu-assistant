import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import test from 'node:test';

import {
  RegistrationFlowState,
  createQrRegistrationManager,
  resolveFeishuEndpoints,
  verifyFeishuCredentials,
} from '../src/onboarding/qr-registration.mjs';
import { encodeQrMatrix, renderQrSvg } from '../src/onboarding/qr-svg.mjs';
import { TunnelState, createTunnelManager } from '../src/onboarding/tunnel-helper.mjs';

function createJsonResponse(payload, status = 200) {
  const bodyText = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() {
      return bodyText;
    },
  };
}

function createMemoryLogger() {
  const entries = [];
  const push = (level) => (message, meta) => {
    entries.push({ level, message, meta });
  };
  return {
    entries,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  };
}

function createFakeChildProcess(pid = 43210) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.killCalls = [];
  child.kill = (signal = 'SIGTERM') => {
    child.killed = true;
    child.killCalls.push(signal);
    return true;
  };
  return child;
}

// ---------------------------------------------------------------------------
// QR Registration Protocol Tests
// ---------------------------------------------------------------------------

test('resolveFeishuEndpoints maps feishu and lark domains cleanly', () => {
  const feishu = resolveFeishuEndpoints('feishu');
  assert.equal(feishu.accountsBaseUrl, 'https://accounts.feishu.cn');
  assert.equal(feishu.openApiBaseUrl, 'https://open.feishu.cn');

  const lark = resolveFeishuEndpoints('lark');
  assert.equal(lark.accountsBaseUrl, 'https://accounts.larksuite.com');
  assert.equal(lark.openApiBaseUrl, 'https://open.larksuite.com');
});

test('QR registration full flow: init -> begin -> pending -> slow_down -> authorized with zero secret leak', async () => {
  const requests = [];
  const logger = createMemoryLogger();
  const deviceCode = 'dev_secret_code_987654321';
  const appId = 'cli_a987654321bcde';
  const appSecret = 'sec_super_sensitive_99887766';
  const verificationUrl =
    'https://accounts.feishu.cn/oauth/v1/app/registration/confirm?user_code=ABCD-EFGH&token=tok12345';

  let pollStep = 0;
  const fetchImpl = async (url, init) => {
    const form = new URLSearchParams(String(init.body || ''));
    const action = form.get('action');
    requests.push({
      url,
      method: init.method,
      contentType: init.headers['Content-Type'],
      params: Object.fromEntries(form.entries()),
    });

    if (action === 'init') {
      return createJsonResponse({
        nonce: 'nonce-1',
        supported_auth_methods: ['client_secret'],
      });
    }

    if (action === 'begin') {
      return createJsonResponse({
        device_code: deviceCode,
        verification_uri: 'https://accounts.feishu.cn/oauth/v1/app/registration/confirm',
        verification_uri_complete: verificationUrl,
        user_code: 'ABCD-EFGH',
        interval: 5,
        expire_in: 600,
      });
    }

    if (action === 'poll') {
      pollStep += 1;
      if (pollStep === 1) {
        return createJsonResponse({ error: 'authorization_pending' }, 400);
      }
      if (pollStep === 2) {
        return createJsonResponse({ error: 'slow_down' }, 400);
      }
      return createJsonResponse({
        client_id: appId,
        client_secret: appSecret,
        user_info: {
          open_id: 'ou_personal_owner_001',
          tenant_brand: 'feishu',
        },
      });
    }

    throw new Error(`Unexpected action: ${action}`);
  };

  let fakeNow = 1_700_000_000_000;
  const manager = createQrRegistrationManager({
    fetchImpl,
    logger,
    now: () => fakeNow,
  });

  const started = await manager.startSession({ domain: 'feishu' });
  assert.equal(started.state, RegistrationFlowState.AWAITING_SCAN);
  assert.equal(started.domain, 'feishu');
  // 需求变更：一键授权链接在飞书原链接上追加 addons，确认页一并申请本项目要的权限、事件与卡片回调。
  const startedUrl = new URL(started.verificationUrl);
  assert.equal(`${startedUrl.origin}${startedUrl.pathname}`, verificationUrl.split('?')[0]);
  assert.equal(startedUrl.searchParams.get('user_code'), 'ABCD-EFGH');
  const addons = JSON.parse(
    zlib.gunzipSync(Buffer.from(startedUrl.searchParams.get('addons').replace(/-/g, '+').replace(/_/g, '/'), 'base64')).toString('utf8'),
  );
  // 只带飞书默认模板没有的权限（模板已含 docx 只读、知识库节点、长连接收消息与卡片回调），控制二维码长度。
  for (const scope of ['sheets:spreadsheet:readonly', 'bitable:app:readonly', 'speech_to_text:speech']) {
    assert.ok(addons.scopes.tenant.includes(scope), `addons 应申请 ${scope}`);
  }
  assert.equal(addons.scopes.tenant.includes('docx:document:readonly'), false);
  assert.ok(Buffer.byteLength(started.verificationUrl) <= 360, '链接要能放进二维码');
  assert.equal(started.qrUrl, started.verificationUrl);
  assert.equal(started.userCode, 'ABCD-EFGH');
  assert.equal(started.intervalSec, 5);
  assert.equal(started.hasCredentials, false);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://accounts.feishu.cn/oauth/v1/app/registration');
  assert.equal(requests[0].contentType, 'application/x-www-form-urlencoded');
  assert.deepEqual(requests[0].params, { action: 'init' });
  assert.deepEqual(requests[1].params, {
    action: 'begin',
    archetype: 'PersonalAgent',
    auth_method: 'client_secret',
    request_user_info: 'open_id',
  });

  fakeNow += 5000;
  const pending = await manager.pollSession(started.sessionId);
  assert.equal(pending.state, RegistrationFlowState.AWAITING_SCAN);
  assert.equal(pending.intervalSec, 5);
  assert.equal(pending.errorCode, 'authorization_pending');
  assert.deepEqual(requests[2].params, {
    action: 'poll',
    device_code: deviceCode,
  });

  fakeNow += 5000;
  const slowed = await manager.pollSession(started.sessionId);
  assert.equal(slowed.state, RegistrationFlowState.AWAITING_SCAN);
  assert.equal(slowed.intervalSec, 10);
  assert.equal(slowed.errorCode, 'slow_down');

  assert.equal(manager.consumeAuthorizedCredentials(started.sessionId), null);

  fakeNow += 10000;
  const authorized = await manager.pollSession(started.sessionId);
  assert.equal(authorized.state, RegistrationFlowState.AUTHORIZED);
  assert.equal(authorized.hasCredentials, true);
  assert.equal(authorized.credentialsConsumed, false);
  assert.equal(authorized.openId, 'ou_personal_owner_001');
  assert.ok(authorized.appIdMasked.includes('***'));

  const publicView = manager.getPublicSession(started.sessionId);
  const serializedPublic = JSON.stringify([started, pending, slowed, authorized, publicView]);
  const serializedLogs = JSON.stringify(logger.entries);
  assert.equal(serializedPublic.includes(appSecret), false);
  assert.equal(serializedPublic.includes(deviceCode), false);
  assert.equal(serializedPublic.includes('client_secret'), false);
  assert.equal(serializedPublic.includes('appSecret'), false);
  assert.equal(serializedLogs.includes(appSecret), false);
  assert.equal(serializedLogs.includes(deviceCode), false);

  const countBeforeExtraPoll = requests.length;
  const afterTerminal = await manager.pollSession(started.sessionId);
  assert.equal(afterTerminal.state, RegistrationFlowState.AUTHORIZED);
  assert.equal(requests.length, countBeforeExtraPoll);

  const consumed = manager.consumeAuthorizedCredentials(started.sessionId);
  assert.deepEqual(consumed, {
    appId,
    appSecret,
    domain: 'feishu',
    openId: 'ou_personal_owner_001',
  });
  assert.equal(manager.consumeAuthorizedCredentials(started.sessionId), null);
  const viewAfterConsume = manager.getPublicSession(started.sessionId);
  assert.equal(viewAfterConsume.hasCredentials, false);
  assert.equal(viewAfterConsume.credentialsConsumed, true);
});

test('QR registration auto-switches to Lark domain when poll reports tenant_brand=lark', async () => {
  const pollUrls = [];
  const fetchImpl = async (url, init) => {
    const form = new URLSearchParams(String(init.body || ''));
    const action = form.get('action');
    if (action === 'init') {
      return createJsonResponse({ supported_auth_methods: ['client_secret'] });
    }
    if (action === 'begin') {
      return createJsonResponse({
        device_code: 'dev_lark_switch',
        verification_uri_complete: 'https://accounts.feishu.cn/confirm?c=1',
        interval: 5,
        expires_in: 300,
      });
    }
    pollUrls.push(url);
    if (url.includes('accounts.feishu.cn')) {
      return createJsonResponse(
        {
          error: 'authorization_pending',
          user_info: { tenant_brand: 'lark' },
        },
        400,
      );
    }
    return createJsonResponse({
      client_id: 'cli_lark_bot_001',
      client_secret: 'sec_lark_bot_secret',
      user_info: { open_id: 'ou_lark_user', tenant_brand: 'lark' },
    });
  };

  const manager = createQrRegistrationManager({ fetchImpl });
  const started = await manager.startSession({ domain: 'feishu' });
  const polled = await manager.pollSession(started.sessionId);

  assert.equal(polled.state, RegistrationFlowState.AUTHORIZED);
  assert.equal(polled.domain, 'lark');
  assert.deepEqual(pollUrls, [
    'https://accounts.feishu.cn/oauth/v1/app/registration',
    'https://accounts.larksuite.com/oauth/v1/app/registration',
  ]);
  const creds = manager.consumeAuthorizedCredentials(started.sessionId);
  assert.equal(creds.domain, 'lark');
  assert.equal(creds.appId, 'cli_lark_bot_001');
});

test('QR registration handles unsupported tenant, network error, expired_token, and access_denied gracefully', async () => {
  const unsupportedMgr = createQrRegistrationManager({
    fetchImpl: async () => createJsonResponse({ supported_auth_methods: ['pkce_only'] }),
  });
  const unsupportedRes = await unsupportedMgr.startSession();
  assert.equal(unsupportedRes.state, RegistrationFlowState.UNSUPPORTED);
  assert.equal(unsupportedRes.errorCode, 'client_secret_unsupported');
  assert.equal(unsupportedRes.message.includes('client_secret'), false, '面向用户的提示不应暴露 client_secret 术语');
  assert.ok(unsupportedRes.fallbackHint.includes('应用编号'));

  const offlineMgr = createQrRegistrationManager({
    fetchImpl: async () => {
      const err = new Error('fetch failed');
      err.cause = { code: 'ENOTFOUND' };
      throw err;
    },
  });
  const offlineRes = await offlineMgr.startSession();
  assert.equal(offlineRes.state, RegistrationFlowState.UNSUPPORTED);
  assert.ok(offlineRes.fallbackHint.includes('粘贴密钥'));

  let mode = 'expired_token';
  const terminalMgr = createQrRegistrationManager({
    fetchImpl: async (_url, init) => {
      const action = new URLSearchParams(String(init.body || '')).get('action');
      if (action === 'init') return createJsonResponse({ supported_auth_methods: ['client_secret'] });
      if (action === 'begin') {
        return createJsonResponse({
          device_code: 'dev_term_code',
          verification_uri_complete: 'https://accounts.feishu.cn/confirm?c=2',
          interval: 5,
          expire_in: 600,
        });
      }
      return createJsonResponse({ error: mode }, 400);
    },
  });

  const s1 = await terminalMgr.startSession();
  const r1 = await terminalMgr.pollSession(s1.sessionId);
  assert.equal(r1.state, RegistrationFlowState.EXPIRED);
  assert.equal(r1.errorCode, 'expired_token');

  mode = 'access_denied';
  const s2 = await terminalMgr.startSession();
  const r2 = await terminalMgr.pollSession(s2.sessionId);
  assert.equal(r2.state, RegistrationFlowState.ERROR);
  assert.equal(r2.errorCode, 'access_denied');
  assert.ok(r2.message.includes('取消'));
});

// ---------------------------------------------------------------------------
// verifyFeishuCredentials Tests
// ---------------------------------------------------------------------------

test('verifyFeishuCredentials succeeds, translates common errors, and never leaks secrets', async () => {
  const logger = createMemoryLogger();
  const secret = 'sec_my_private_app_secret_778899';
  const fakeToken = 't-g104fakeTokenShouldNotLeak123456';

  const okRes = await verifyFeishuCredentials({
    appId: 'cli_valid_app_1234',
    appSecret: secret,
    domain: 'feishu',
    logger,
    fetchImpl: async (url, init) => {
      if (url === 'https://open.feishu.cn/open-apis/bot/v3/info') {
        assert.equal(init.headers.Authorization, `Bearer ${fakeToken}`);
        return createJsonResponse({
          code: 0,
          msg: 'ok',
          bot: { app_name: '测试飞书助手', activate_status: 2 },
        });
      }
      assert.equal(url, 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
      const body = JSON.parse(init.body);
      assert.equal(body.app_id, 'cli_valid_app_1234');
      assert.equal(body.app_secret, secret);
      return createJsonResponse({
        code: 0,
        msg: 'ok',
        tenant_access_token: fakeToken,
        expire: 7200,
      });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.botEnabled, true);
  assert.equal(okRes.domain, 'feishu');
  assert.equal(okRes.expireSeconds, 7200);
  assert.ok(okRes.message.includes('通过'));
  assert.equal(JSON.stringify(okRes).includes(secret), false);
  assert.equal(JSON.stringify(okRes).includes(fakeToken), false);

  const wrongSecret = await verifyFeishuCredentials({
    appId: 'cli_valid_app_1234',
    appSecret: secret,
    domain: 'lark',
    logger,
    fetchImpl: async (url) => {
      assert.equal(url, 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal');
      return createJsonResponse({ code: 99991664, msg: 'app secret invalid' });
    },
  });
  assert.equal(wrongSecret.ok, false);
  assert.equal(wrongSecret.code, '99991664');
  assert.ok(wrongSecret.message.includes('应用密钥'));

  const wrongRegion = await verifyFeishuCredentials({
    appId: 'cli_missing_app',
    appSecret: secret,
    fetchImpl: async () => createJsonResponse({ code: 99991663, msg: 'app not found' }),
  });
  assert.equal(wrongRegion.ok, false);
  assert.ok(wrongRegion.message.includes('Lark'));

  const missingId = await verifyFeishuCredentials({
    appId: '   ',
    appSecret: secret,
    fetchImpl: async () => {
      throw new Error('Should not call network');
    },
  });
  assert.equal(missingId.ok, false);
  assert.equal(missingId.code, 'missing_app_id');

  const duplicate = await verifyFeishuCredentials({
    appId: 'cli_same_value',
    appSecret: 'cli_same_value',
    fetchImpl: async () => {
      throw new Error('Should not call network');
    },
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'duplicate_credentials');

  const netErrRes = await verifyFeishuCredentials({
    appId: 'cli_valid_app_1234',
    appSecret: secret,
    logger,
    fetchImpl: async () => {
      const err = new Error(`connect ENOTFOUND failed with ${secret}`);
      err.code = 'ENOTFOUND';
      throw err;
    },
  });
  assert.equal(netErrRes.ok, false);
  assert.equal(netErrRes.code, 'network_error');
  assert.equal(JSON.stringify(netErrRes).includes(secret), false);
  assert.equal(JSON.stringify(logger.entries).includes(secret), false);
  assert.equal(JSON.stringify(logger.entries).includes(fakeToken), false);
});

// ---------------------------------------------------------------------------
// Zero-Dependency QR SVG Encoder Tests
// ---------------------------------------------------------------------------

function assertFinderPattern(modules, topRow, leftCol) {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const expected =
        dr === 0 ||
        dr === 6 ||
        dc === 0 ||
        dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
      assert.equal(
        modules[topRow + dr][leftCol + dc],
        expected,
        `Finder mismatch at (${topRow + dr}, ${leftCol + dc})`,
      );
    }
  }
}

function assertReedSolomonSyndromesZero(dataBlocks, ecBlocks) {
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    gfExp[i] = x;
    gfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    gfExp[i] = gfExp[i - 255];
  }
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : gfExp[gfLog[a] + gfLog[b]]);

  assert.equal(dataBlocks.length, ecBlocks.length);
  for (let b = 0; b < dataBlocks.length; b += 1) {
    const codeword = [...dataBlocks[b], ...ecBlocks[b]];
    const ecCount = ecBlocks[b].length;
    for (let rootIdx = 0; rootIdx < ecCount; rootIdx += 1) {
      const alpha = gfExp[rootIdx];
      let evalResult = 0;
      for (const coeff of codeword) {
        evalResult = gfMul(evalResult, alpha) ^ coeff;
      }
      assert.equal(evalResult, 0, `Non-zero RS syndrome for block ${b}, root ${rootIdx}`);
    }
  }
}

test('encodeQrMatrix and renderQrSvg produce valid ISO/IEC 18004 matrices for short and 200+ byte URLs', () => {
  const tinyQr = encodeQrMatrix('HELLO-QR');
  assert.equal(tinyQr.version, 1);
  assert.equal(tinyQr.size, 21);
  assertFinderPattern(tinyQr.modules, 0, 0);
  assertFinderPattern(tinyQr.modules, 0, 14);
  assertFinderPattern(tinyQr.modules, 14, 0);
  assert.equal(tinyQr.modules[tinyQr.size - 8][8], true);
  assertReedSolomonSyndromesZero(tinyQr.dataBlocks, tinyQr.ecBlocks);

  const mediumQr = encodeQrMatrix('https://feishu.cn');
  assert.equal(mediumQr.version, 2);
  assert.equal(mediumQr.size, 25);
  assertFinderPattern(mediumQr.modules, 0, 0);
  assertFinderPattern(mediumQr.modules, 0, mediumQr.size - 7);
  assertFinderPattern(mediumQr.modules, mediumQr.size - 7, 0);
  assertReedSolomonSyndromesZero(mediumQr.dataBlocks, mediumQr.ecBlocks);

  const longUrl205 =
    'https://accounts.feishu.cn/oauth/v1/app/registration/confirm?device_ticket=tk_0123456789abcdef0123456789abcdef&user_code=FEISHU-9988&archetype=PersonalAgent&request_user_info=open_id&nonce=abc1234567890xyz';
  assert.equal(Buffer.byteLength(longUrl205, 'utf8'), 205);

  const longQr = encodeQrMatrix(longUrl205);
  assert.equal(longQr.version, 10);
  assert.equal(longQr.size, 57);
  assert.equal(longQr.modules.length, 57);
  assert.equal(longQr.modules[0].length, 57);
  assertFinderPattern(longQr.modules, 0, 0);
  assertFinderPattern(longQr.modules, 0, 50);
  assertFinderPattern(longQr.modules, 50, 0);
  for (let i = 8; i < longQr.size - 8; i += 1) {
    assert.equal(longQr.modules[6][i], i % 2 === 0);
    assert.equal(longQr.modules[i][6], i % 2 === 0);
  }
  assertReedSolomonSyndromesZero(longQr.dataBlocks, longQr.ecBlocks);

  // Verify Byte Mode payload inside dataBlocks decodes back to the exact original URL
  const flatDataBytes = longQr.dataBlocks.flat();
  const modeBits = flatDataBytes[0] >>> 4;
  assert.equal(modeBits, 0b0100);
  const charCount =
    ((flatDataBytes[0] & 0x0f) << 12) | (flatDataBytes[1] << 4) | (flatDataBytes[2] >>> 4);
  assert.equal(charCount, 205);
  const decodedBytes = [];
  for (let i = 0; i < charCount; i += 1) {
    decodedBytes.push(((flatDataBytes[2 + i] & 0x0f) << 4) | (flatDataBytes[3 + i] >>> 4));
  }
  assert.equal(Buffer.from(decodedBytes).toString('utf8'), longUrl205);

  // 215-byte URL (>213 byte V10-M capacity) auto-upgrades cleanly to Version 11 (61x61)
  const longUrl215 = `${longUrl205}9876543210`;
  assert.equal(Buffer.byteLength(longUrl215, 'utf8'), 215);
  const v11Qr = encodeQrMatrix(longUrl215);
  assert.equal(v11Qr.version, 11);
  assert.equal(v11Qr.size, 61);
  assertFinderPattern(v11Qr.modules, 0, 0);
  assertFinderPattern(v11Qr.modules, 0, 54);
  assertFinderPattern(v11Qr.modules, 54, 0);
  assertReedSolomonSyndromesZero(v11Qr.dataBlocks, v11Qr.ecBlocks);

  const svg = renderQrSvg(longUrl205, { size: 280, margin: 4 });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith('</svg>'));
  assert.ok(svg.includes('viewBox="0 0 65 65"'));
  assert.ok(svg.includes('width="280" height="280"'));
  assert.ok(svg.includes('<path d="'));
  assert.equal(svg.includes('accounts.feishu.cn'), false);
  assert.equal(svg.includes('<image'), false);

  assert.throws(() => renderQrSvg(''), /non-empty/);
});

// ---------------------------------------------------------------------------
// Tunnel Helper Tests
// ---------------------------------------------------------------------------

test('tunnel-helper probeTools detects cloudflared/tailscale with windowsHide: true', async () => {
  const execCalls = [];
  const execFileImpl = (cmd, args, opts, cb) => {
    execCalls.push({ cmd, args, opts });
    if (cmd === 'cloudflared') {
      cb(null, 'cloudflared version 2026.2.0 (built 2026-02-01)\n', '');
      return;
    }
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    cb(err, '', '');
  };

  const manager = createTunnelManager({ execFileImpl, mcpPort: 18920 });
  const probed = await manager.probeTools();

  assert.equal(probed.cloudflared.available, true);
  assert.ok(probed.cloudflared.version.includes('2026.2.0'));
  assert.equal(probed.tailscale.available, false);
  assert.equal(probed.recommended, 'cloudflared');
  assert.equal(execCalls.length, 2);
  for (const call of execCalls) {
    assert.equal(call.opts.windowsHide, true);
  }
});

test('tunnel-helper starts quick tunnel silently, extracts trycloudflare /mcp URL, and stops idempotently', async () => {
  const spawnCalls = [];
  const child = createFakeChildProcess(55123);

  const spawnImpl = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    setImmediate(() => {
      child.stderr.emit(
        'data',
        Buffer.from(
          '2026-11-25T10:00:00Z INF +--------------------------------------------------------------------------------------------+\n' +
            '2026-11-25T10:00:00Z INF |  Your quick Tunnel has been created! Visit it at:                                          |\n' +
            '2026-11-25T10:00:00Z INF |  https://gentle-river-42.trycloudflare.com                                                 |\n',
        ),
      );
    });
    return child;
  };

  const manager = createTunnelManager({ spawnImpl, mcpPort: 18920 });
  assert.equal(manager.getStatus().state, TunnelState.IDLE);

  const started = await manager.startQuickTunnel();
  assert.equal(started.ok, true);
  assert.equal(started.state, TunnelState.RUNNING);
  assert.equal(started.targetUrl, 'http://127.0.0.1:18920');
  assert.equal(started.publicUrl, 'https://gentle-river-42.trycloudflare.com');
  assert.equal(started.mcpUrl, 'https://gentle-river-42.trycloudflare.com/mcp');
  assert.equal(started.pid, 55123);

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, 'cloudflared');
  assert.deepEqual(spawnCalls[0].args, [
    'tunnel',
    '--no-autoupdate',
    '--url',
    'http://127.0.0.1:18920',
  ]);
  assert.equal(spawnCalls[0].opts.windowsHide, true);

  const reused = await manager.startQuickTunnel({ targetUrl: 'http://127.0.0.1:18920' });
  assert.equal(reused.ok, true);
  assert.equal(reused.mcpUrl, 'https://gentle-river-42.trycloudflare.com/mcp');
  assert.equal(spawnCalls.length, 1);

  const stop1 = await manager.stopTunnel();
  assert.equal(stop1.state, TunnelState.STOPPED);
  assert.equal(stop1.mcpUrl, '');
  assert.equal(child.killCalls.length, 1);

  const stop2 = await manager.stopTunnel();
  assert.equal(stop2.state, TunnelState.STOPPED);
  assert.equal(child.killCalls.length, 1);
});

test('tunnel-helper returns unavailable when cloudflared is missing and handles early exit cleanly', async () => {
  const missingMgr = createTunnelManager({
    spawnImpl: () => {
      const child = createFakeChildProcess(0);
      setImmediate(() => {
        const err = new Error('spawn cloudflared ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    },
    mcpPort: 18920,
  });

  const missingRes = await missingMgr.startQuickTunnel();
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.state, TunnelState.UNAVAILABLE);
  assert.equal(missingRes.errorCode, 'cloudflared_not_installed');
  assert.ok(missingRes.message.includes('cloudflared'));
  assert.ok(missingRes.installGuide.includes('AI 助手'));
  assert.ok(missingRes.installGuide.includes('winget'));
  assert.equal(missingMgr.getStatus().state, TunnelState.UNAVAILABLE);

  const earlyExitMgr = createTunnelManager({
    spawnImpl: () => {
      const child = createFakeChildProcess(777);
      setImmediate(() => {
        child.emit('exit', 1, null);
      });
      return child;
    },
    mcpPort: 18920,
  });

  const exitRes = await earlyExitMgr.startQuickTunnel();
  assert.equal(exitRes.ok, false);
  assert.equal(exitRes.state, TunnelState.ERROR);
  assert.equal(exitRes.errorCode, 'exit_1');
});
