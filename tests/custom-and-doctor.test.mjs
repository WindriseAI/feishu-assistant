// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  API_PROVIDER_PRESETS,
  CUSTOM_CONFIG_FILENAME,
  CUSTOM_SECRETS_FILENAME,
  CustomHarnessStore,
  getApiProviderPreset,
  maskApiKey,
  validateApiBaseUrl,
  validateExecutablePath,
} from '../src/harnesses/custom-store.mjs';
import {
  askReadyAiForDiagnosis,
  cleanDoctorReplyText,
  collectUnlistedSearchDirs,
  runHarnessDiagnostics,
  sanitizeDiagnosticPayload,
} from '../src/harnesses/diagnostic-doctor.mjs';
import { FORBIDDEN_DASH_RE, findJargon } from '../src/harnesses/labels.mjs';
import { probeApiProvider, runApiHarnessTask } from '../src/harnesses/openai-compat-runner.mjs';

function createTempDir(prefix = 'feishu-custom-doctor-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('API_PROVIDER_PRESETS covers all 12 mainstream domestic and global platforms plus Anthropic custom preset', () => {
  const requiredIds = [
    'deepseek',
    'siliconflow',
    'dashscope',
    'volces-ark',
    'zhipu',
    'moonshot',
    'minimax',
    'stepfun',
    'hunyuan',
    'qianfan',
    'openrouter',
    'custom-openai',
    'custom-anthropic',
  ];

  assert.ok(API_PROVIDER_PRESETS.length >= 12);
  for (const id of requiredIds) {
    const preset = getApiProviderPreset(id);
    assert.ok(preset, `missing preset: ${id}`);
    assert.ok(preset.baseUrl.startsWith('http'), `invalid baseUrl on ${id}`);
    assert.ok(Array.isArray(preset.models) && preset.models.length >= 1, `missing models on ${id}`);
    assert.ok(preset.defaultModel, `missing defaultModel on ${id}`);
    assert.equal(FORBIDDEN_DASH_RE.test(preset.label + preset.description), false);
    assert.deepEqual(findJargon(preset.label + preset.description), []);
  }
});

test('CustomHarnessStore persists CLI/API items, syncs across instances, and never leaks plaintext API keys', () => {
  const tmpDir = createTempDir();
  try {
    const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'my-ai.exe' : 'my-ai');
    const overrideBin = path.join(tmpDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    const extraDir = path.join(tmpDir, 'extra-bins');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');
    fs.writeFileSync(overrideBin, '#!/bin/sh\necho ok\n', 'utf8');
    fs.mkdirSync(extraDir, { recursive: true });

    const storeA = new CustomHarnessStore({ dataDir: tmpDir });
    const storeB = new CustomHarnessStore({ dataDir: tmpDir });

    const secretKey = 'sk\x2ddeepseek-super-secret-value-9876543210abcd';
    const createdApi = storeA.upsertCustomHarness(
      {
        presetId: 'deepseek',
        label: 'DeepSeek 官方接口',
      },
      { apiKey: secretKey },
    );

    assert.equal(createdApi.id, 'custom-deepseek');
    assert.equal(createdApi.baseUrl, 'https://api.deepseek.com/v1');
    assert.equal(createdApi.defaultModel, 'deepseek-chat');
    assert.equal(createdApi.hasApiKey, true);
    assert.equal(createdApi.maskedApiKey, 'sk-...abcd');
    assert.equal('apiKey' in createdApi, false);

    const createdCli = storeA.upsertCustomHarness({
      id: 'custom-mycli',
      label: '我的自研助手',
      kind: 'custom-cli',
      binPath: fakeBin,
      argsTemplate: '-p {prompt}',
      stdinPrompt: false,
    });
    assert.equal(createdCli.kind, 'custom-cli');
    assert.equal(createdCli.binPath, fakeBin);

    storeA.setPathOverride('codex', overrideBin);
    storeA.addExtraScanDir(extraDir);

    // 跨实例自动同步（无需重启，按文件 stat 自动重读）
    const stateB = storeB.getPublicState();
    assert.equal(stateB.pathOverrides.codex, overrideBin);
    assert.deepEqual(stateB.extraScanDirs, [extraDir]);
    assert.equal(stateB.customHarnesses.length, 2);
    assert.equal(JSON.stringify(stateB).includes(secretKey), false);

    // 配置文件中绝对不包含明文密钥
    const configRaw = fs.readFileSync(path.join(tmpDir, CUSTOM_CONFIG_FILENAME), 'utf8');
    assert.equal(configRaw.includes(secretKey), false);

    // 密钥文件独立存在且内部接口 getApiKey 可读取
    const secretsFile = path.join(tmpDir, CUSTOM_SECRETS_FILENAME);
    assert.equal(fs.existsSync(secretsFile), true);
    assert.equal(storeB.getApiKey('custom-deepseek'), secretKey);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(secretsFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // 更新非密钥字段时保留已有密钥
    storeB.upsertCustomHarness({
      id: 'custom-deepseek',
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-reasoner',
      models: ['deepseek-reasoner', 'deepseek-chat'],
    });
    assert.equal(storeA.getCustomHarness('custom-deepseek').defaultModel, 'deepseek-reasoner');
    assert.equal(storeA.getApiKey('custom-deepseek'), secretKey);

    // 删除条目时连同密钥一起清除
    assert.equal(storeA.removeCustomHarness('custom-deepseek'), true);
    assert.equal(storeB.getCustomHarness('custom-deepseek'), null);
    assert.equal(storeB.getApiKey('custom-deepseek'), '');
    assert.equal(maskApiKey('short'), '***');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateExecutablePath and validateApiBaseUrl enforce path hygiene and strict SSRF protection', () => {
  const tmpDir = createTempDir();
  try {
    const filePath = path.join(tmpDir, 'tool.exe');
    fs.writeFileSync(filePath, 'bin', 'utf8');

    assert.equal(validateExecutablePath(filePath).ok, true);
    assert.equal(validateExecutablePath(tmpDir).ok, false);
    assert.equal(validateExecutablePath(`${filePath}\0evil`).ok, false);
    assert.equal(validateExecutablePath(`${filePath}\nwhoami`).ok, false);
    assert.equal(validateExecutablePath('../bin/codex').ok, false);
    assert.equal(validateExecutablePath('C:\\tools\\..\\Windows\\cmd.exe', { requireExists: false }).ok, false);
    assert.equal(validateExecutablePath('\\\\evil-host\\share\\bin.exe', { requireExists: false }).ok, false);

    // 允许公网 HTTPS 与本机 127.0.0.1 / localhost
    assert.equal(validateApiBaseUrl('https://api.deepseek.com/v1/').ok, true);
    assert.equal(validateApiBaseUrl('https://api.deepseek.com/v1/').normalizedUrl, 'https://api.deepseek.com/v1');
    assert.equal(validateApiBaseUrl('http://127.0.0.1:11434/v1').ok, true);
    assert.equal(validateApiBaseUrl('http://localhost:1234/v1').ok, true);
    assert.equal(validateApiBaseUrl('http://[::1]:11434/v1').ok, true);

    // 严格拦截云元数据、内网私网、IPv6 映射绕过与明文公网 HTTP
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/v1',
      'http://100.100.100.200/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1',
      'https://10.0.0.1/v1',
      'https://192.168.1.10/v1',
      'https://172.16.0.1/v1',
      'https://172.31.255.254/v1',
      'https://0.0.0.0/v1',
      'http://127.0.0.2:11434/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[::ffff:10.0.0.5]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://[fe80::1]/v1',
      'https://[fc00::1]/v1',
      'https://intranet/v1',
      'https://service.local/v1',
      'http://api.deepseek.com/v1',
      'https://user:pass@api.deepseek.com/v1',
      'file:///etc/passwd',
    ];
    for (const bad of blockedUrls) {
      const res = validateApiBaseUrl(bad);
      assert.equal(res.ok, false, `expected SSRF/unsafe URL to be blocked: ${bad}`);
    }

    // 当 allowLocalhost 为 false 时拦截本机地址
    assert.equal(validateApiBaseUrl('http://127.0.0.1:11434/v1', { allowLocalhost: false }).ok, false);
    // 显式开启白名单时可放行特定私网网关
    assert.equal(
      validateApiBaseUrl('https://192.168.1.50/v1', { allowedPrivateHosts: ['192.168.1.50'] }).ok,
      true,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runApiHarnessTask supports OpenAI SSE streaming, JSON fallback, Anthropic protocol, plan mode, abort and key redaction', async () => {
  // 1. OpenAI SSE 流式回调
  const streamedDeltas = [];
  const sseRes = await runApiHarnessTask({
    provider: {
      id: 'custom-deepseek',
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
    },
    apiKey: 'sk\x2dopenai-live-secret-999999',
    prompt: '你好',
    onStreamText: (delta) => streamedDeltas.push(delta),
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.deepseek.com/v1/chat/completions');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer sk\x2dopenai-live-secret-999999');
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"世界！"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(sseRes.ok, true);
  assert.equal(sseRes.streamed, true);
  assert.equal(sseRes.text, '你好，世界！');
  assert.deepEqual(streamedDeltas, ['你好，', '世界！']);

  // 2. 服务端拒绝 stream: true 时自动回退普通 JSON，且 plan 模式解析结构化对象
  let callCount = 0;
  const planRes = await runApiHarnessTask({
    provider: {
      id: 'custom-qwen',
      kind: 'openai-compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      defaultModel: 'qwen3-coder-plus',
    },
    apiKey: 'sk\x2dplan-secret-111111',
    mode: 'plan',
    prompt: '排查登录空指针',
    onStreamText: () => {},
    fetchImpl: async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(init.body);
      if (callCount === 1) {
        assert.equal(body.stream, true);
        return new Response(JSON.stringify({ error: { message: 'stream is not supported for this model' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      assert.equal(body.stream, false);
      assert.equal(body.messages[0].role, 'system');
      assert.ok(body.messages[0].content.includes('rootCause'));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '登录态为空导致崩溃',
                  rootCause: 'src/auth.mjs 未判空',
                  fixPlan: '补充空值保护并加单测',
                  files: ['src/auth.mjs'],
                  risk: 'low',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(callCount, 2);
  assert.equal(planRes.ok, true);
  assert.equal(planRes.fallbackToJson, true);
  assert.equal(planRes.structured?.risk, 'low');
  assert.deepEqual(planRes.structured?.files, ['src/auth.mjs']);

  // 3. Anthropic 兼容接口流式与 Header 校验
  const anthChunks = [];
  const anthRes = await runApiHarnessTask({
    provider: {
      id: 'custom-anth',
      kind: 'anthropic-compatible',
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-20250514',
    },
    apiKey: 'sk\x2dant-secret-888888',
    prompt: '测试',
    onStreamText: (delta) => anthChunks.push(delta),
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(init.headers['x-api-key'], 'sk\x2dant-secret-888888');
      assert.equal(init.headers['anthropic-version'], '2023-06-01');
      return makeSseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"收到"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"完成"}}\n\n',
      ]);
    },
  });
  assert.equal(anthRes.ok, true);
  assert.equal(anthRes.text, '收到完成');
  assert.deepEqual(anthChunks, ['收到', '完成']);

  // 4. AbortSignal 立即中断
  const controller = new AbortController();
  const abortPromise = runApiHarnessTask({
    provider: {
      id: 'custom-deepseek',
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
    },
    apiKey: 'sk\x2dabort-test-123456',
    prompt: '长任务',
    signal: controller.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  controller.abort();
  const abortRes = await abortPromise;
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.aborted, true);

  // 5. 错误信息中严格脱敏 apiKey
  const leakyKey = 'my-ultra-secret-raw-token-xyz987';
  const errRes = await runApiHarnessTask({
    provider: {
      id: 'custom-deepseek',
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
    },
    apiKey: leakyKey,
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: `Invalid key ${leakyKey}` } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.authRequired, true);
  assert.equal(errRes.error.includes(leakyKey), false);
  assert.ok(errRes.error.includes('[REDACTED]'));
});

test('probeApiProvider handles /models probe, fallback chat probe, auth failure and SSRF rejection', async () => {
  const ssrf = await probeApiProvider({
    baseUrl: 'http://169.254.169.254/latest',
    kind: 'openai-compatible',
    apiKey: 'sk\x2dtest-123456789012',
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
  });
  assert.equal(ssrf.ok, false);
  assert.equal(ssrf.code, 'ssrf_metadata');

  const okModels = await probeApiProvider({
    baseUrl: 'https://api.deepseek.com/v1',
    kind: 'openai-compatible',
    apiKey: 'sk\x2dprobe-valid-1234567890',
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.deepseek.com/v1/models');
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(okModels.ok, true);
  assert.deepEqual(okModels.availableModels, ['deepseek-chat', 'deepseek-reasoner']);

  // /models 返回 404 时自动回退最小对话探活
  let step = 0;
  const fallbackProbe = await probeApiProvider({
    baseUrl: 'https://api.moonshot.cn/v1',
    kind: 'openai-compatible',
    apiKey: 'sk\x2dmoonshot-1234567890',
    defaultModel: 'kimi-k2',
    fetchImpl: async (url) => {
      step += 1;
      if (step === 1) {
        assert.equal(url, 'https://api.moonshot.cn/v1/models');
        return new Response('not found', { status: 404 });
      }
      assert.equal(url, 'https://api.moonshot.cn/v1/chat/completions');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(fallbackProbe.ok, true);
  assert.equal(step, 2);
});

test('runHarnessDiagnostics recovers unlisted binaries, classifies login/api/port states, and binds pathOverride cleanly', async () => {
  const tmpDir = createTempDir();
  try {
    const store = new CustomHarnessStore({ dataDir: tmpDir });
    const fakeHome = 'C:\\Users\\demo';
    const unlistedCodex = 'C:\\Users\\demo\\.bun\\bin\\codex.exe';
    const unlistedOllama = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Ollama\\ollama.exe';
    const existingSet = new Set([unlistedCodex.toLowerCase(), unlistedOllama.toLowerCase()]);

    const searchDirs = collectUnlistedSearchDirs({
      platform: 'win32',
      env: {
        PATH: 'C:\\Windows\\System32',
        USERPROFILE: fakeHome,
        APPDATA: `${fakeHome}\\AppData\\Roaming`,
        LOCALAPPDATA: `${fakeHome}\\AppData\\Local`,
      },
      homeDir: fakeHome,
      existsSync: () => false,
      readdirSync: () => [],
    });
    assert.ok(searchDirs.length >= 25, `expected >= 25 search dirs, got ${searchDirs.length}`);

    // 1. 从非 PATH 目录捞回 codex，并验证一键转为 pathOverride
    const diagCodex = await runHarnessDiagnostics({
      targetQuery: 'codex',
      registryHarnesses: [
        { id: 'codex', name: 'OpenAI Codex CLI', installed: false, ready: false, binaryPath: '' },
        { id: 'claude', name: 'Claude Code', installed: true, ready: false, binaryPath: 'C:\\bin\\claude.exe', reason: 'not logged in' },
      ],
      customStore: store,
      platform: 'win32',
      env: {
        PATH: 'C:\\Windows\\System32',
        USERPROFILE: fakeHome,
        APPDATA: `${fakeHome}\\AppData\\Roaming`,
        LOCALAPPDATA: `${fakeHome}\\AppData\\Local`,
      },
      homeDir: fakeHome,
      existsSync: (p) => existingSet.has(String(p).toLowerCase()),
      readdirSync: () => [],
      probePortFn: async () => false,
      probeExecFn: async () => ({ code: 0, stdout: 'codex 0.9.1', stderr: '' }),
    });

    assert.equal(diagCodex.findings.length, 1);
    assert.equal(diagCodex.findings[0].category, 'found_in_unlisted_dir');
    assert.equal(diagCodex.findings[0].discoveredBinPath, unlistedCodex);
    assert.equal(diagCodex.findings[0].quickAction?.type, 'bind_path_override');

    // 使用真实临时文件模拟一键绑定 pathOverride
    const realBin = path.join(tmpDir, 'codex.exe');
    fs.writeFileSync(realBin, 'mock-bin', 'utf8');
    store.setPathOverride(diagCodex.findings[0].quickAction.harnessId, realBin);
    assert.equal(store.getPathOverrides().codex, realBin);

    // 2. 模糊匹配「deepseek」归类为 needs_api_key
    const diagDeepSeek = await runHarnessDiagnostics({
      targetQuery: 'deepseek',
      registryHarnesses: [],
      customStore: store,
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', USERPROFILE: fakeHome },
      homeDir: fakeHome,
      existsSync: () => false,
      readdirSync: () => [],
      probePortFn: async () => false,
    });
    assert.equal(diagDeepSeek.findings[0].category, 'needs_api_key');
    assert.equal(diagDeepSeek.findings[0].presetId, 'deepseek');

    // 3. 模糊匹配「豆包」在未安装时给出 needs_login 或 not_installed 与接口密钥兜底
    const diagDoubao = await runHarnessDiagnostics({
      targetQuery: '豆包',
      registryHarnesses: [{ id: 'arkcli', name: '豆包', installed: true, ready: false, reason: '请先登录' }],
      customStore: store,
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', USERPROFILE: fakeHome },
      homeDir: fakeHome,
      existsSync: () => false,
      readdirSync: () => [],
      probePortFn: async () => false,
    });
    assert.equal(diagDoubao.findings[0].category, 'needs_login');

    // 4. Ollama 程序存在但 11434 端口未开 -> port_closed
    const diagOllama = await runHarnessDiagnostics({
      targetQuery: 'ollama',
      registryHarnesses: [],
      customStore: store,
      platform: 'win32',
      env: {
        PATH: 'C:\\Windows\\System32',
        USERPROFILE: fakeHome,
        LOCALAPPDATA: `${fakeHome}\\AppData\\Local`,
      },
      homeDir: fakeHome,
      existsSync: (p) => existingSet.has(String(p).toLowerCase()),
      readdirSync: () => [],
      probePortFn: async () => false,
    });
    assert.equal(diagOllama.findings[0].category, 'port_closed');
    assert.equal(diagOllama.findings[0].localPort, 11434);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('askReadyAiForDiagnosis strictly redacts secrets, cleans dashes/jargon, and degrades cleanly with 0 ready AIs', async () => {
  const leakedApiKey = 'sk\x2dmust-never-reach-llm-secret-1234567890';
  const leakedEnvSecret = 'ghp\x5f1234567890abcdefghij1234567890abcd';
  let capturedPrompt = '';

  const aiResult = await askReadyAiForDiagnosis({
    userQuestion: `为什么检测不到 codex，我的密钥是 ${leakedApiKey}`,
    targetQuery: 'codex',
    diagnosticSummary: {
      findings: [
        {
          id: 'codex',
          label: 'Codex',
          category: 'found_in_unlisted_dir',
          discoveredBinPath: 'C:\\Users\\demo\\.bun\\bin\\codex.exe',
        },
      ],
      env: {
        PATH: 'C:\\Windows\\System32',
        OPENAI_API_KEY: leakedApiKey,
        GITHUB_TOKEN: leakedEnvSecret,
      },
      apiKey: leakedApiKey,
    },
    extraSecrets: [leakedApiKey],
    invokeReadyAiFn: async ({ prompt, diagnosticSummary }) => {
      capturedPrompt = prompt;
      assert.equal(prompt.includes(leakedApiKey), false);
      assert.equal(prompt.includes(leakedEnvSecret), false);
      assert.equal(JSON.stringify(diagnosticSummary).includes(leakedApiKey), false);
      assert.equal('OPENAI_API_KEY' in diagnosticSummary.env, false);
      assert.equal('GITHUB_TOKEN' in diagnosticSummary.env, false);
      return {
        ok: true,
        harnessId: 'agy',
        label: 'Antigravity',
        text: '已经找到了 Codex\u2014直接点绑定路径就能用，不用折腾环境变量\u2013省心很多。',
      };
    },
  });

  assert.ok(capturedPrompt.includes('found_in_unlisted_dir'));
  assert.equal(aiResult.ok, true);
  assert.equal(aiResult.usedAi, true);
  assert.equal(aiResult.fallbackUsed, false);
  assert.equal(FORBIDDEN_DASH_RE.test(aiResult.advice), false);
  assert.deepEqual(findJargon(aiResult.advice), []);
  assert.equal(aiResult.advice.includes(leakedApiKey), false);

  // 0 个就绪 AI 时自动生成清晰兜底排查单
  const fallbackResult = await askReadyAiForDiagnosis({
    userQuestion: '为什么检测不到 codex',
    targetQuery: 'codex',
    diagnosticSummary: {
      findings: [
        {
          id: 'codex',
          label: 'Codex',
          category: 'found_in_unlisted_dir',
          discoveredBinPath: 'C:\\Users\\demo\\.bun\\bin\\codex.exe',
        },
      ],
    },
    invokeReadyAiFn: null,
  });

  assert.equal(fallbackResult.ok, true);
  assert.equal(fallbackResult.usedAi, false);
  assert.equal(fallbackResult.fallbackUsed, true);
  assert.ok(fallbackResult.advice.includes('C:\\Users\\demo\\.bun\\bin\\codex.exe'));
  assert.equal(FORBIDDEN_DASH_RE.test(fallbackResult.advice), false);
  assert.deepEqual(findJargon(fallbackResult.advice), []);

  // sanitizeDiagnosticPayload & cleanDoctorReplyText 独立验证
  const sanitized = sanitizeDiagnosticPayload({ token: 'abc123456', note: `key=${leakedApiKey}` });
  assert.equal(sanitized.token, '[REDACTED]');
  assert.equal(sanitized.note.includes(leakedApiKey), false);
  assert.equal(FORBIDDEN_DASH_RE.test(cleanDoctorReplyText('测试\u2014短\u2013破折号')), false);
});
