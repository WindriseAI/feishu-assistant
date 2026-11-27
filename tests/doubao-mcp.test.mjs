import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  DOUBAO_MCP_TOOLS,
  MCP_PROTOCOL_VERSION,
  SERVICE_NAME,
  createDoubaoMcpServer,
  verifyAilyJwt,
} from '../src/doubao-mcp.mjs';
import { listZipEntries, packDoubaoSkill } from '../ops/pack-doubao-skill.mjs';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signHs256Jwt(payload, secret, header = { alg: 'HS256', typ: 'JWT' }) {
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${encodedHeader}.${encodedPayload}`, 'utf8')
    .digest();
  return `${encodedHeader}.${encodedPayload}.${base64UrlEncode(sig)}`;
}

function createMockHandlers() {
  const calls = [];
  const bugs = [
    {
      bugId: 'BUG-001',
      description: '登录态刷新偶发死循环',
      rootCause: 'src/auth.mjs refresh token retry lacks guard',
      fixPlan: 'Add single-flight mutex around refreshToken()',
      files: ['src/auth.mjs'],
      risk: 'low',
      status: 'planned',
      reported: false,
    },
  ];
  let activeHarness = 'agy';

  const handlers = {
    async list_local_harnesses(args, context) {
      calls.push({ tool: 'list_local_harnesses', args, context });
      return {
        activeHarness,
        harnesses: [
          { id: 'agy', name: 'Antigravity', ready: true },
          { id: 'codex', name: 'Codex', ready: true },
          { id: 'opencode', name: 'OpenCode (Doubao Coding Plan)', ready: true },
        ],
      };
    },
    async switch_harness(args, context) {
      calls.push({ tool: 'switch_harness', args, context });
      const prev = activeHarness;
      activeHarness = args.harnessId;
      return {
        ok: true,
        previousHarness: prev,
        activeHarness,
        chatKey: args.chatKey || context.defaultChatKey,
        contextPreserved: true,
      };
    },
    async chat_with_harness(args, context) {
      calls.push({ tool: 'chat_with_harness', args, context });
      return {
        harnessId: args.harnessId || activeHarness,
        chatKey: args.chatKey || context.defaultChatKey,
        reply: `Echo(${args.harnessId || activeHarness}): ${args.message}`,
        quotaExhausted: false,
      };
    },
    async analyze_bug_readonly(args, context) {
      calls.push({ tool: 'analyze_bug_readonly', args, context });
      const bugId = `BUG-${String(bugs.length + 1).padStart(3, '0')}`;
      const record = {
        bugId,
        description: args.description,
        context: args.context || '',
        repoPath: args.repoPath || '',
        rootCause: 'Mock readonly diagnosis',
        fixPlan: 'Mock readonly fix plan',
        files: ['src/example.mjs'],
        risk: 'low',
        readonlyVerified: true,
        status: 'planned',
        reported: false,
      };
      bugs.push(record);
      return record;
    },
    async list_pending_bug_plans(args, context) {
      calls.push({ tool: 'list_pending_bug_plans', args, context });
      const pending = bugs.filter((item) => args.includeAlreadyReported || !item.reported);
      if (args.markReported) {
        for (const item of pending) {
          item.reported = true;
        }
      }
      return {
        count: pending.length,
        markedReported: Boolean(args.markReported),
        bugs: pending,
      };
    },
    async apply_approved_bug_fix(args, context) {
      calls.push({ tool: 'apply_approved_bug_fix', args, context });
      return {
        ok: true,
        bugId: args.bugId,
        branch: `fix/${args.bugId.toLowerCase()}-worktree`,
        modifiedFiles: ['src/auth.mjs'],
        diffSummary: '1 file changed, 12 insertions(+), 2 deletions(-)',
      };
    },
    async submit_feedback(args, context) {
      calls.push({ tool: 'submit_feedback', args, context });
      return {
        ok: true,
        duplicate: false,
        bugId: 'BUG-099',
        recordId: 'rec_fb_001',
        status: '已确认待修',
        riskLevel: 'safe',
        requiresHumanReview: false,
      };
    },
  };

  return { handlers, calls, bugs };
}

function waitForSseCondition(streamState, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    if (predicate()) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
    }, timeoutMs);

    const onUpdate = () => {
      if (predicate()) {
        cleanup();
        resolve();
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      streamState.listeners.delete(onUpdate);
    };

    streamState.listeners.add(onUpdate);
  });
}

function connectSseClient(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const state = {
      events: [],
      buffer: '',
      listeners: new Set(),
      req: null,
      res: null,
      close() {
        if (state.res) state.res.destroy();
        if (state.req) state.req.destroy();
      },
    };

    const req = http.get(url, { headers }, (res) => {
      state.res = res;
      if (res.statusCode !== 200) {
        reject(new Error(`SSE unexpected status ${res.statusCode}`));
        res.resume();
        return;
      }

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        state.buffer += chunk;
        let boundary = state.buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawBlock = state.buffer.slice(0, boundary);
          state.buffer = state.buffer.slice(boundary + 2);

          if (!rawBlock.startsWith(':')) {
            let eventName = 'message';
            const dataLines = [];
            for (const line of rawBlock.split(/\r?\n/)) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              state.events.push({ event: eventName, data: dataLines.join('\n') });
              for (const fn of state.listeners) fn();
            }
          }

          boundary = state.buffer.indexOf('\n\n');
        }
      });

      resolve(state);
    });

    state.req = req;
    req.on('error', reject);
  });
}

test('verifyAilyJwt validates HS256 signatures, expiration, and rejects tampering', () => {
  const secret = 'test-aily-jwt-secret-0123456789';
  const nowSec = Math.floor(Date.now() / 1000);

  const validJwt = signHs256Jwt(
    {
      user_id: 'ou_user_123',
      tenant_id: 'tenant_abc',
      email: 'dev@example.com',
      employee_no: 'EMP0042',
      agent_id: 'agent_doubao_01',
      iat: nowSec - 10,
      exp: nowSec + 300,
    },
    secret,
  );

  const ok = verifyAilyJwt(validJwt, secret, { nowSec });
  assert.equal(ok.ok, true);
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.caller, {
    userId: 'ou_user_123',
    tenantId: 'tenant_abc',
    email: 'dev@example.com',
    employeeNo: 'EMP0042',
    agentId: 'agent_doubao_01',
  });

  // Tampered payload with original signature must fail
  const parts = validJwt.split('.');
  const forgedPayload = base64UrlEncode(
    JSON.stringify({
      user_id: 'ou_admin_999',
      tenant_id: 'tenant_abc',
      employee_no: 'EMP0001',
      exp: nowSec + 300,
    }),
  );
  const tamperedJwt = `${parts[0]}.${forgedPayload}.${parts[2]}`;
  const tamperedRes = verifyAilyJwt(tamperedJwt, secret, { nowSec });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.error, 'invalid_jwt_signature');

  // Expired JWT must fail
  const expiredJwt = signHs256Jwt(
    {
      user_id: 'ou_user_123',
      exp: nowSec - 120,
    },
    secret,
  );
  const expiredRes = verifyAilyJwt(expiredJwt, secret, { nowSec, clockSkewSec: 10 });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.error, 'jwt_expired');

  // alg=none downgrade attempt must fail
  const noneJwt = `${base64UrlEncode(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${parts[1]}.${parts[2]}`;
  const noneRes = verifyAilyJwt(noneJwt, secret, { nowSec });
  assert.equal(noneRes.ok, false);
  assert.equal(noneRes.error, 'unsupported_jwt_alg');
});

test('Doubao MCP server: healthz, Bearer auth, x-aily-jwt auth, and Streamable HTTP full flow', async (t) => {
  const bearerToken = 'super-secret-doubao-token-xyz';
  const ailyJwtSecret = 'aily-hs256-shared-secret-xyz';
  const { handlers, calls } = createMockHandlers();

  const mcp = createDoubaoMcpServer({
    host: '127.0.0.1',
    port: 0,
    bearerToken,
    ailyJwtSecret,
    clockSkewSec: 5,
    handlers,
  });

  const addr = await mcp.start();
  t.after(async () => {
    await mcp.close();
  });

  // 1. /healthz works without auth and exposes no sensitive details
  const healthRes = await fetch(addr.healthUrl);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.deepEqual(healthJson, { ok: true, service: SERVICE_NAME });

  // 2. Missing or wrong Bearer Token returns 401
  const noAuthRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(noAuthRes.status, 401);

  const wrongAuthRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wrong-token',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(wrongAuthRes.status, 401);

  // 3. Valid Bearer token & x-api-key pass; tampered / expired x-aily-jwt return 401
  const nowSec = Math.floor(Date.now() / 1000);
  const validAilyJwt = signHs256Jwt(
    {
      user_id: 'ou_leader_001',
      tenant_id: 'tenant_corp',
      email: 'leader@example.com',
      employee_no: 'E10086',
      agent_id: 'agent_partner_7',
      exp: nowSec + 600,
    },
    ailyJwtSecret,
  );

  const jwtParts = validAilyJwt.split('.');
  const tamperedJwt = `${jwtParts[0]}.${base64UrlEncode(JSON.stringify({ user_id: 'ou_hacker', exp: nowSec + 600 }))}.${jwtParts[2]}`;
  const tamperedHttpRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerToken}`,
      'x-aily-jwt': tamperedJwt,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
  });
  assert.equal(tamperedHttpRes.status, 401);

  const expiredJwt = signHs256Jwt({ user_id: 'ou_leader_001', exp: nowSec - 60 }, ailyJwtSecret);
  const expiredHttpRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': bearerToken,
      'x-aily-jwt': expiredJwt,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  });
  assert.equal(expiredHttpRes.status, 401);

  const authedHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bearerToken}`,
    'x-aily-jwt': validAilyJwt,
  };

  // 4. Streamable HTTP initialize
  const initRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSION, clientInfo: { name: 'doubao-work', version: '1.0' } },
    }),
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.jsonrpc, '2.0');
  assert.equal(initJson.id, 10);
  assert.equal(initJson.result.protocolVersion, '2025-03-26');
  assert.ok(initJson.result.capabilities.tools);

  // 5. notifications/initialized returns 202
  const notifRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);

  // 6. ping
  const pingRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': bearerToken },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
  });
  assert.equal(pingRes.status, 200);
  assert.deepEqual(await pingRes.json(), { jsonrpc: '2.0', id: 11, result: {} });

  // 7. tools/list has all 7 required tools
  const listToolsRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }),
  });
  assert.equal(listToolsRes.status, 200);
  const listToolsJson = await listToolsRes.json();
  const toolNames = listToolsJson.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [
    'list_local_harnesses',
    'switch_harness',
    'chat_with_harness',
    'analyze_bug_readonly',
    'list_pending_bug_plans',
    'apply_approved_bug_fix',
    'submit_feedback',
  ]);
  assert.equal(DOUBAO_MCP_TOOLS.length, 7);

  // 8. tools/call: analyze_bug_readonly + caller identity propagation
  const analyzeRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'analyze_bug_readonly',
        arguments: {
          description: '导出报表接口返回 500 空指针',
          context: '来自研发群反馈',
          repoPath: 'D:\\repos\\demo',
        },
      },
    }),
  });
  assert.equal(analyzeRes.status, 200);
  const analyzeJson = await analyzeRes.json();
  assert.equal(analyzeJson.result.isError, false);
  assert.equal(analyzeJson.result.structuredContent.bugId, 'BUG-002');
  assert.equal(analyzeJson.result.structuredContent.readonlyVerified, true);

  const analyzeCall = calls.find((c) => c.tool === 'analyze_bug_readonly');
  assert.equal(analyzeCall.context.caller.userId, 'ou_leader_001');
  assert.equal(analyzeCall.context.caller.employeeNo, 'E10086');
  assert.equal(analyzeCall.context.caller.tenantId, 'tenant_corp');
  assert.equal(analyzeCall.context.caller.agentId, 'agent_partner_7');

  // 9. tools/call: list_pending_bug_plans(markReported: true)
  const pendingRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'list_pending_bug_plans',
        arguments: { markReported: true },
      },
    }),
  });
  const pendingJson = await pendingRes.json();
  assert.equal(pendingJson.result.structuredContent.count, 2);
  assert.equal(pendingJson.result.structuredContent.markedReported, true);

  // 10. tools/call: switch_harness & chat_with_harness
  const switchRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: {
        name: 'switch_harness',
        arguments: { harnessId: 'opencode' },
      },
    }),
  });
  const switchJson = await switchRes.json();
  assert.equal(switchJson.result.structuredContent.activeHarness, 'opencode');
  assert.equal(switchJson.result.structuredContent.chatKey, 'doubao:tenant_corp:ou_leader_001');

  const chatRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: {
        name: 'chat_with_harness',
        arguments: { message: '检查当前分支架构' },
      },
    }),
  });
  const chatJson = await chatRes.json();
  assert.equal(chatJson.result.structuredContent.harnessId, 'opencode');
  assert.match(chatJson.result.structuredContent.reply, /检查当前分支架构/);

  // 11. tools/call: apply_approved_bug_fix
  const fixRes = await fetch(addr.mcpUrl, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name: 'apply_approved_bug_fix',
        arguments: { bugId: 'BUG-001', approvalNote: '领导已确认修复', confirmedByUser: true },
      },
    }),
  });
  const fixJson = await fixRes.json();
  assert.equal(fixJson.result.isError, false);
  assert.equal(fixJson.result.structuredContent.branch, 'fix/bug-001-worktree');
});

test('Doubao MCP server: SSE transport GET /sse + POST /messages round-trip & disconnect cleanup', async (t) => {
  const bearerToken = 'sse-test-token-789';
  const ailyJwtSecret = 'sse-jwt-secret-789';
  const { handlers, calls } = createMockHandlers();

  const mcp = createDoubaoMcpServer({
    host: '127.0.0.1',
    port: 0,
    bearerToken,
    ailyJwtSecret,
    sseHeartbeatMs: 500,
    handlers,
  });

  const addr = await mcp.start();
  t.after(async () => {
    await mcp.close();
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = signHs256Jwt(
    {
      user_id: 'ou_sse_user',
      tenant_id: 'tenant_sse',
      employee_no: 'EMP999',
      exp: nowSec + 300,
    },
    ailyJwtSecret,
  );

  const headers = {
    Authorization: `Bearer ${bearerToken}`,
    'x-aily-jwt': jwt,
  };

  // Connect SSE stream
  const sse = await connectSseClient(addr.sseUrl, headers);
  t.after(() => sse.close());

  await waitForSseCondition(sse, () => sse.events.some((e) => e.event === 'endpoint'));
  const endpointEvent = sse.events.find((e) => e.event === 'endpoint');
  assert.ok(endpointEvent.data.startsWith('/messages?sessionId='));
  assert.equal(mcp.getActiveSseCount(), 1);

  const messageUrl = `${addr.url}${endpointEvent.data}`;

  // Send initialize over POST /messages
  const initPostRes = await fetch(messageUrl, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'sse-1', method: 'initialize' }),
  });
  assert.equal(initPostRes.status, 202);

  await waitForSseCondition(sse, () => sse.events.some((e) => e.event === 'message' && e.data.includes('"sse-1"')));
  const initMsg = JSON.parse(sse.events.find((e) => e.event === 'message' && e.data.includes('"sse-1"')).data);
  assert.equal(initMsg.result.protocolVersion, MCP_PROTOCOL_VERSION);

  // Send tools/call over POST /messages
  const callPostRes = await fetch(messageUrl, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'sse-2',
      method: 'tools/call',
      params: {
        name: 'list_local_harnesses',
        arguments: {},
      },
    }),
  });
  assert.equal(callPostRes.status, 202);

  await waitForSseCondition(sse, () => sse.events.some((e) => e.event === 'message' && e.data.includes('"sse-2"')));
  const callMsg = JSON.parse(sse.events.find((e) => e.event === 'message' && e.data.includes('"sse-2"')).data);
  assert.equal(callMsg.result.isError, false);
  assert.equal(callMsg.result.structuredContent.activeHarness, 'agy');
  assert.equal(calls[0].context.transport, 'sse');
  assert.equal(calls[0].context.caller.userId, 'ou_sse_user');

  // Unknown sessionId returns 404
  const badSessionRes = await fetch(`${addr.url}/messages?sessionId=non-existent-id`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'sse-3', method: 'ping' }),
  });
  assert.equal(badSessionRes.status, 404);

  // Disconnect SSE client and confirm cleanup
  sse.close();
  const deadline = Date.now() + 2000;
  while (mcp.getActiveSseCount() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(mcp.getActiveSseCount(), 0);
});

test('ops/pack-doubao-skill.mjs generates a valid PK zip archive matching source SKILL.md', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-skill-zip-test-'));
  const zipPath = path.join(tmpDir, 'feishu-local-harness-skill.zip');

  try {
    const result = packDoubaoSkill({ outputPath: zipPath });
    assert.equal(result.outputPath, zipPath);
    assert.ok(result.fileCount >= 1);
    assert.ok(result.entryNames.includes('feishu-local-harness/SKILL.md'));

    const zipBuf = fs.readFileSync(zipPath);
    // Validate PK local file header magic bytes 0x50 0x4b 0x03 0x04
    assert.equal(zipBuf[0], 0x50);
    assert.equal(zipBuf[1], 0x4b);
    assert.equal(zipBuf[2], 0x03);
    assert.equal(zipBuf[3], 0x04);

    const entries = listZipEntries(zipBuf);
    const skillEntry = entries.find((e) => e.name === 'feishu-local-harness/SKILL.md');
    assert.ok(skillEntry, 'ZIP central directory should contain feishu-local-harness/SKILL.md');

    // Extract entry payload from local file header and verify exact byte match with SKILL.md
    const lfh = skillEntry.localHeaderOffset;
    assert.equal(zipBuf.readUInt32LE(lfh), 0x04034b50);
    const nameLen = zipBuf.readUInt16LE(lfh + 26);
    const extraLen = zipBuf.readUInt16LE(lfh + 28);
    const dataStart = lfh + 30 + nameLen + extraLen;
    const rawEntryBytes = zipBuf.subarray(dataStart, dataStart + skillEntry.compressedSize);
    const extracted = skillEntry.method === 8 ? zlib.inflateRawSync(rawEntryBytes) : rawEntryBytes;

    const sourceSkillBytes = fs.readFileSync(
      path.resolve(result.sourceDir, 'SKILL.md'),
    );
    assert.deepEqual(extracted, sourceSkillBytes);
    assert.match(extracted.toString('utf8'), /^---\r?\nname:\s*feishu-local-harness\b/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
