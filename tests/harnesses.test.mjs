// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  buildHarnessArgs,
  buildSanitizedChildEnv,
  detectAuthRequired,
  detectQuotaExhausted,
  escapeWindowsCmdArg,
  parseHarnessOutput,
  prepareSpawnInvocation,
  runHarnessTask,
} from '../src/harnesses/adapters.mjs';
import {
  clearModelCatalogCache,
  discoverAgyModels,
  getHarnessModelCatalog,
  parseAgyModelsOutput,
  resolveModelExecutionSpec,
} from '../src/harnesses/model-catalog.mjs';
import {
  ARK_CODING_PLAN_MODELS,
  discoverHarnesses,
  matchArkCodingPlanModels,
  SUPPORTED_HARNESSES,
} from '../src/harnesses/registry.mjs';

function createMockChild({ exitCode = 0, stdout = '', stderr = '', delayMs = 5, captureStdin = null } = {}) {
  const child = new EventEmitter();
  child.pid = 43210;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  let stdinBuf = '';
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => {
    stdinBuf += String(chunk);
    return true;
  };
  child.stdin.end = () => {
    if (typeof captureStdin === 'function') captureStdin(stdinBuf);
  };

  setTimeout(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
    if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
    child.emit('close', exitCode);
  }, delayMs);

  return child;
}

test('discoverHarnesses detects installed/ready harnesses across global & CN CLIs with zero secret leakage', async () => {
  const SECRET_GEMINI = 'AIzaSyFakeSuperSecretValueDoNotLeak123456';
  const SECRET_FEISHU = 'feishu_top_secret_987654321';
  const SECRET_OPENAI = 'sk\x2dproj-supersecretkeyvalue9999999999';

  const existingDirs = new Set([
    'C:\\Users\\tester\\.claude',
    'C:\\Users\\tester\\.qwen',
    'C:\\Users\\tester\\.qoder',
  ]);

  const installedBins = {
    agy: 'C:\\bin\\agy.exe',
    codex: 'C:\\bin\\codex.exe',
    claude: 'C:\\bin\\claude.exe',
    gemini: 'C:\\npm\\gemini.cmd',
    opencode: 'C:\\npm\\opencode.cmd',
    qwen: 'C:\\npm\\qwen.cmd',
    kimi: 'C:\\bin\\kimi.exe',
    qoder: 'C:\\npm\\qoder.cmd',
    codearts: 'C:\\bin\\codearts.exe',
  };

  const mockExecProbe = async (cmd, args) => {
    if (cmd === 'where.exe') {
      const target = args[0];
      if (installedBins[target]) {
        return { code: 0, stdout: `${installedBins[target]}\r\n`, stderr: '', timedOut: false };
      }
      return { code: 1, stdout: '', stderr: 'INFO: Could not find files', timedOut: false };
    }
    if (args[0] === '--version') {
      return { code: 0, stdout: `${cmd} v2.3.4\n`, stderr: '', timedOut: false };
    }
    if (cmd === installedBins.agy && args[0] === 'models') {
      return { code: 0, stdout: 'gemini-4-neon-high\ngemini-4-hydrogen-medium\n', stderr: '', timedOut: false };
    }
    if (cmd === installedBins.codex && args[0] === 'login' && args[1] === 'status') {
      return { code: 1, stdout: '', stderr: 'Not logged in', timedOut: false };
    }
    if (cmd === installedBins.opencode && args[0] === 'models') {
      return { code: 0, stdout: 'deepseek/deepseek-chat\nalibaba/qwen-max\n', stderr: '', timedOut: false };
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };

  const results = await discoverHarnesses({
    platform: 'win32',
    homedir: 'C:\\Users\\tester',
    env: {
      PATH: 'C:\\bin;C:\\npm',
      FEISHU_APP_SECRET: SECRET_FEISHU,
      GEMINI_API_KEY: SECRET_GEMINI,
      OPENAI_API_KEY: SECRET_OPENAI,
      CUSTOM_HARNESS_CMD: 'codearts --headless',
    },
    execProbe: mockExecProbe,
    existsSync: (p) => existingDirs.has(p),
  });

  assert.equal(results.length, SUPPORTED_HARNESSES.length);
  const byId = Object.fromEntries(results.map((r) => [r.id, r]));

  assert.equal(byId.agy.installed, true);
  assert.equal(byId.agy.ready, true);
  assert.equal(byId.agy.region, 'global');
  assert.deepEqual(byId.agy.capabilities, { nativeResume: true, jsonSchema: true, planMode: true });

  // Codex login status failed, but OPENAI_API_KEY env var name exists -> ready without leaking value
  assert.equal(byId.codex.installed, true);
  assert.equal(byId.codex.ready, true);
  assert.match(byId.codex.reason, /OPENAI_API_KEY/);

  // Claude detected via ~/.claude existence
  assert.equal(byId.claude.installed, true);
  assert.equal(byId.claude.ready, true);

  // Gemini detected via GEMINI_API_KEY env var name existence
  assert.equal(byId.gemini.installed, true);
  assert.equal(byId.gemini.ready, true);

  // OpenCode detected via `opencode models`
  assert.equal(byId.opencode.installed, true);
  assert.equal(byId.opencode.ready, true);
  assert.equal(byId.opencode.region, 'hybrid');

  // Qwen detected via ~/.qwen existence
  assert.equal(byId.qwen.installed, true);
  assert.equal(byId.qwen.ready, true);
  assert.equal(byId.qwen.region, 'cn');

  // Kimi installed but neither ~/.kimi nor KIMI_API_KEY -> ready: false
  assert.equal(byId.kimi.installed, true);
  assert.equal(byId.kimi.ready, false);

  // Qoder installed and version passed
  assert.equal(byId.qoder.installed, true);
  assert.equal(byId.qoder.ready, true);

  // OMP not installed
  assert.equal(byId.omp.installed, false);
  assert.equal(byId.omp.ready, false);

  // Custom enabled via CUSTOM_HARNESS_CMD
  assert.equal(byId.custom.installed, true);
  assert.equal(byId.custom.ready, true);
  assert.equal(byId.custom.binaryPath, 'C:\\bin\\codearts.exe');

  // Zero secret value leakage across entire serialized discovery output
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes(SECRET_GEMINI), false);
  assert.equal(serialized.includes(SECRET_FEISHU), false);
  assert.equal(serialized.includes(SECRET_OPENAI), false);
});

test('buildHarnessArgs generates verified plan/edit/chat CLI arguments for all 7 core harnesses', () => {
  // 1. agy
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'agy', mode: 'plan', prompt: 'p1', schemaPath: '/s/plan.json' }).args,
    ['--print', 'p1', '--mode', 'plan', '--output-format', 'json', '--json-schema', '/s/plan.json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'agy', mode: 'edit', prompt: 'p2', nativeSessionId: 'conv-1' }).args,
    ['--conversation', 'conv-1', '--print', 'p2', '--mode', 'accept-edits', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'agy', mode: 'chat', prompt: 'p3', nativeSessionId: 'conv-1' }).args,
    ['--conversation', 'conv-1', '--print', 'p3', '--mode', 'plan', '--output-format', 'json'],
  );

  // 2. codex
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'codex', mode: 'plan', prompt: 'p1' }).args,
    ['exec', '--json', '--skip-git-repo-check', 'p1'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'codex', mode: 'edit', prompt: 'p2' }).args,
    ['exec', '--json', '--sandbox', 'workspace-write', 'p2'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'codex', mode: 'edit', prompt: 'p2', nativeSessionId: 'thr-9' }).args,
    ['exec', 'resume', 'thr-9', '--json', 'p2'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'p3', nativeSessionId: 'thr-9' }).args,
    ['exec', 'resume', 'thr-9', '--json', '--skip-git-repo-check', 'p3'],
  );

  // 3. claude
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'claude', mode: 'plan', prompt: 'p1' }).args,
    ['-p', 'p1', '--permission-mode', 'plan', '--output-format', 'stream-json', '--verbose'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'claude', mode: 'edit', prompt: 'p2', nativeSessionId: 'cl-1' }).args,
    ['-p', 'p2', '--resume', 'cl-1', '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'claude', mode: 'chat', prompt: 'p3', nativeSessionId: 'cl-1' }).args,
    ['-p', 'p3', '--resume', 'cl-1', '--output-format', 'stream-json', '--verbose'],
  );

  // 4. gemini
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'gemini', mode: 'plan', prompt: 'p1' }).args,
    ['-p', 'p1', '--approval-mode=plan', '--skip-trust', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'gemini', mode: 'edit', prompt: 'p2', nativeSessionId: 'gem-1' }).args,
    ['-r', 'gem-1', '-p', 'p2', '--approval-mode=auto_edit', '--skip-trust', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'gemini', mode: 'chat', prompt: 'p3', nativeSessionId: 'gem-1' }).args,
    ['-r', 'gem-1', '-p', 'p3', '--skip-trust', '--output-format', 'json'],
  );

  // 5. opencode
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'opencode', mode: 'plan', prompt: 'p1' }).args,
    ['run', '--format', 'json', '--agent', 'plan', 'p1'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'opencode', mode: 'edit', prompt: 'p2', nativeSessionId: 'ses-1' }).args,
    ['run', '--format', 'json', '--session', 'ses-1', 'p2'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'opencode', mode: 'chat', prompt: 'p3', nativeSessionId: 'ses-1' }).args,
    ['run', '--format', 'json', '--session', 'ses-1', 'p3'],
  );

  // 6. qwen
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'qwen', mode: 'plan', prompt: 'p1' }).args,
    ['-p', 'p1', '--approval-mode', 'plan', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'qwen', mode: 'edit', prompt: 'p2', nativeSessionId: 'qw-1' }).args,
    ['--resume', 'qw-1', '-p', 'p2', '--approval-mode', 'auto-edit', '--output-format', 'json'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'qwen', mode: 'chat', prompt: 'p3', nativeSessionId: 'qw-1' }).args,
    ['--resume', 'qw-1', '-p', 'p3', '--output-format', 'json'],
  );

  // 7. kimi
  const kimiPlan = buildHarnessArgs({ harnessId: 'kimi', mode: 'plan', prompt: 'check bug' });
  assert.equal(kimiPlan.args[0], '-p');
  assert.match(kimiPlan.args[1], /严格只读模式/);
  assert.deepEqual(kimiPlan.args.slice(2), ['--output-format', 'stream-json']);

  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'kimi', mode: 'edit', prompt: 'fix it', nativeSessionId: 'km-1' }).args,
    ['--session', 'km-1', '--auto', '-p', 'fix it'],
  );
  assert.deepEqual(
    buildHarnessArgs({ harnessId: 'kimi', mode: 'chat', prompt: 'hi' }).args,
    ['-p', 'hi', '--output-format', 'stream-json'],
  );
});

test('parseHarnessOutput handles single JSON, Codex/OpenCode/Kimi JSONL streams, quota exhaustion, and auth errors', () => {
  // Single JSON (agy / claude / gemini / qwen)
  const agyRes = parseHarnessOutput({
    harnessId: 'agy',
    exitCode: 0,
    stdout: JSON.stringify({
      conversation_id: 'agy-conv-1',
      status: 'SUCCESS',
      response: '分析完成',
      structured_output: { summary: '空指针', risk: 'low' },
    }),
  });
  assert.equal(agyRes.ok, true);
  assert.equal(agyRes.nativeSessionId, 'agy-conv-1');
  assert.deepEqual(agyRes.structured, { summary: '空指针', risk: 'low' });
  assert.equal(agyRes.quotaExhausted, false);
  assert.equal(agyRes.authRequired, false);

  // Codex JSONL stream
  const codexStream = [
    JSON.stringify({ type: 'thread.started', thread_id: '019a-codex-thread' }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'i1', type: 'agent_message', text: '根因已定位。\n```json\n{"summary":"超时","risk":"medium"}\n```' },
    }),
    JSON.stringify({ type: 'turn.completed' }),
  ].join('\n');
  const codexRes = parseHarnessOutput({ harnessId: 'codex', exitCode: 0, stdout: codexStream });
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.nativeSessionId, '019a-codex-thread');
  assert.deepEqual(codexRes.structured, { summary: '超时', risk: 'medium' });

  // OpenCode JSONL stream
  const opencodeStream = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_open_1' }),
    JSON.stringify({ type: 'text', sessionID: 'ses_open_1', part: { type: 'text', text: 'Hello ' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_open_1', part: { type: 'text', text: 'OpenCode!' } }),
  ].join('\n');
  const opencodeRes = parseHarnessOutput({ harnessId: 'opencode', exitCode: 0, stdout: opencodeStream });
  assert.equal(opencodeRes.ok, true);
  assert.equal(opencodeRes.nativeSessionId, 'ses_open_1');
  assert.equal(opencodeRes.text, 'Hello OpenCode!');

  // Kimi stream-json
  const kimiStream = [
    JSON.stringify({ session_id: 'kimi_sess_42', role: 'assistant', content: [{ type: 'text', text: 'Kimi 回复' }] }),
  ].join('\n');
  const kimiRes = parseHarnessOutput({ harnessId: 'kimi', exitCode: 0, stdout: kimiStream });
  assert.equal(kimiRes.ok, true);
  assert.equal(kimiRes.nativeSessionId, 'kimi_sess_42');
  assert.equal(kimiRes.text, 'Kimi 回复');

  // Quota exhausted detection
  for (const sample of [
    'Error 429: Too Many Requests',
    'RESOURCE_EXHAUSTED: quota exceeded',
    'Rate limit reached for gpt-5',
    'insufficient_quota on account',
    '当前账号额度已耗尽，请切换模型',
  ]) {
    assert.equal(detectQuotaExhausted(sample), true, `Expected quota detection for: ${sample}`);
    const parsedErr = parseHarnessOutput({ harnessId: 'codex', exitCode: 1, stderr: sample });
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.quotaExhausted, true);
  }

  // Auth required detection
  for (const sample of [
    'HTTP 401 Unauthorized',
    'User is not logged in. Please login first.',
    'Invalid API key provided',
    '未登录，请先登录账号',
  ]) {
    assert.equal(detectAuthRequired(sample), true, `Expected auth detection for: ${sample}`);
    const parsedAuth = parseHarnessOutput({ harnessId: 'claude', exitCode: 1, stderr: sample });
    assert.equal(parsedAuth.ok, false);
    assert.equal(parsedAuth.authRequired, true);
  }
});

test('Windows .cmd invocation feeds untrusted prompts safely via stdin, strips FEISHU_APP_SECRET, and blocks injection', async () => {
  const maliciousPrompt = 'fix bug\r\n& calc.exe | whoami %FEISHU_APP_SECRET% > pwned.txt';

  // Unit check: escapeWindowsCmdArg rejects newline injection and neutralizes cmd metacharacters
  assert.throws(() => escapeWindowsCmdArg('line1\ncalc.exe'), /安全拦截/);
  const escaped = escapeWindowsCmdArg('a&calc|dir%PATH%');
  assert.equal(/(^|[^^])[&|%]/.test(escaped), false);

  // Child env must strip Feishu/Lark secrets
  const cleanEnv = buildSanitizedChildEnv({
    PATH: 'C:\\Windows',
    FEISHU_APP_SECRET: 'super_secret_feishu_value',
    FEISHU_APP_ID: 'cli_abc123456789',
    LARK_ENCRYPT_KEY: 'enc_secret',
    NORMAL_KEY: 'keep_me',
  });
  assert.equal(cleanEnv.FEISHU_APP_SECRET, undefined);
  assert.equal(cleanEnv.FEISHU_APP_ID, undefined);
  assert.equal(cleanEnv.LARK_ENCRYPT_KEY, undefined);
  assert.equal(cleanEnv.NORMAL_KEY, 'keep_me');

  // Full runHarnessTask with Windows gemini.cmd
  let capturedCmd = '';
  let capturedArgs = [];
  let capturedOpts = null;
  let capturedStdin = '';

  const result = await runHarnessTask({
    harnessId: 'gemini',
    mode: 'plan',
    prompt: maliciousPrompt,
    platform: 'win32',
    binaryPath: 'C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini.cmd',
    env: {
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      FEISHU_APP_SECRET: 'must_not_enter_child',
      PATH: 'C:\\Windows',
    },
    spawnImpl: (cmd, args, opts) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedOpts = opts;
      return createMockChild({
        exitCode: 0,
        stdout: JSON.stringify({ session_id: 'gem-safe-1', response: '已安全分析' }),
        captureStdin: (s) => {
          capturedStdin = s;
        },
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.nativeSessionId, 'gem-safe-1');
  assert.equal(capturedCmd, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(capturedOpts.shell, false);
  assert.equal(capturedOpts.windowsHide, true);
  assert.equal(capturedOpts.windowsVerbatimArguments, true);
  assert.equal(capturedOpts.env.FEISHU_APP_SECRET, undefined);
  // Untrusted prompt MUST be delivered via stdin and MUST NOT appear in cmd.exe arguments
  assert.equal(capturedStdin, maliciousPrompt);
  assert.equal(capturedArgs.join(' ').includes('calc.exe'), false);
  assert.equal(capturedArgs.join(' ').includes('whoami'), false);

  // Also check prepareSpawnInvocation for opencode.cmd
  const ocSpec = buildHarnessArgs({ harnessId: 'opencode', mode: 'plan', prompt: maliciousPrompt });
  const ocInv = prepareSpawnInvocation({
    harnessId: 'opencode',
    command: 'C:\\npm\\opencode.cmd',
    args: ocSpec.args,
    promptArgIndex: ocSpec.promptArgIndex,
    promptText: maliciousPrompt,
    platform: 'win32',
  });
  assert.equal(ocInv.usedWindowsCmdSafeWrapper, true);
  assert.equal(ocInv.stdinText, maliciousPrompt);
  assert.equal(ocInv.args.join(' ').includes('calc.exe'), false);
});

test('runHarnessTask supports Kimi edit fallback, Kimi plan git read-only guard, and timeout taskkill cleanup', async () => {
  // 1. Kimi edit fallback when --session/--auto combo fails with unknown option
  const calls = [];
  const fallbackRes = await runHarnessTask({
    harnessId: 'kimi',
    mode: 'edit',
    prompt: 'update readme',
    nativeSessionId: 'km-old',
    platform: 'linux',
    binaryPath: '/usr/local/bin/kimi',
    spawnImpl: (cmd, args) => {
      calls.push({ cmd, args });
      if (calls.length === 1) {
        return createMockChild({ exitCode: 2, stderr: 'Error: unknown option --auto' });
      }
      return createMockChild({
        exitCode: 0,
        stdout: JSON.stringify({ role: 'assistant', content: '回退调用成功' }),
      });
    },
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('--auto'));
  assert.ok(calls[1].args.includes('stream-json'));
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.text, '回退调用成功');

  // 2. Kimi plan mode intercepts dirty git status
  let gitCount = 0;
  const dirtyRes = await runHarnessTask({
    harnessId: 'kimi',
    mode: 'plan',
    prompt: 'only read',
    platform: 'linux',
    binaryPath: '/usr/local/bin/kimi',
    execGit: async () => {
      gitCount += 1;
      return gitCount === 1 ? '' : ' M src/leaked.mjs\n';
    },
    spawnImpl: () =>
      createMockChild({
        exitCode: 0,
        stdout: JSON.stringify({ role: 'assistant', content: 'done' }),
      }),
  });
  assert.equal(dirtyRes.ok, false);
  assert.match(dirtyRes.error, /安全拦截.*只读模式/);

  // 3. Timeout triggers taskkill /PID <pid> /T /F on Windows
  const killCalls = [];
  const timeoutRes = await runHarnessTask({
    harnessId: 'claude',
    mode: 'chat',
    prompt: 'hang forever',
    platform: 'win32',
    binaryPath: 'C:\\bin\\claude.exe',
    timeoutMs: 30,
    spawnImpl: (cmd, args) => {
      if (cmd === 'taskkill') {
        killCalls.push({ cmd, args });
        return createMockChild({ exitCode: 0, delayMs: 2 });
      }
      // Hanging child that closes shortly after kill is triggered
      const hanging = new EventEmitter();
      hanging.pid = 77777;
      hanging.stdout = new EventEmitter();
      hanging.stderr = new EventEmitter();
      setTimeout(() => hanging.emit('close', 1), 60);
      return hanging;
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /超时/);
  assert.equal(killCalls.length, 1);
  assert.deepEqual(killCalls[0].args, ['/PID', '77777', '/T', '/F']);
});

test('qoder, omp, custom templates, Claude/Gemini/Qwen JSON parsing, and flag injection rejection', async () => {
  // qoder / omp plan mode adds read-only guard
  const qoderPlan = buildHarnessArgs({ harnessId: 'qoder', mode: 'plan', prompt: 'check auth', model: 'qoder-pro' });
  assert.equal(qoderPlan.args[0], '-p');
  assert.match(qoderPlan.args[1], /严格只读模式/);
  assert.deepEqual(qoderPlan.args.slice(2), ['--output-format', 'json', '--model', 'qoder-pro']);

  const ompChat = buildHarnessArgs({ harnessId: 'omp', mode: 'chat', prompt: 'hello' });
  assert.deepEqual(ompChat.args, ['-p', 'hello']);

  // custom template with {prompt} and {mode}
  const customWithPlaceholder = buildHarnessArgs({
    harnessId: 'custom',
    mode: 'edit',
    prompt: 'fix bug',
    customCmd: 'iflow --mode {mode} --prompt {prompt}',
  });
  assert.equal(customWithPlaceholder.defaultBin, 'iflow');
  assert.deepEqual(customWithPlaceholder.args, ['--mode', 'edit', '--prompt', 'fix bug']);

  // missing CUSTOM_HARNESS_CMD returns clean error
  const missingCustom = await runHarnessTask({ harnessId: 'custom', mode: 'chat', prompt: 'hi', env: {} });
  assert.equal(missingCustom.ok, false);
  assert.match(missingCustom.error, /CUSTOM_HARNESS_CMD/);

  // Claude & Gemini/Qwen single JSON output parsing + secret redaction
  const claudeOut = parseHarnessOutput({
    harnessId: 'claude',
    exitCode: 0,
    stdout: JSON.stringify({ type: 'result', subtype: 'success', result: '已修复', session_id: 'cl-sess-9', is_error: false }),
  });
  assert.equal(claudeOut.ok, true);
  assert.equal(claudeOut.nativeSessionId, 'cl-sess-9');
  assert.equal(claudeOut.text, '已修复');

  const qwenOut = parseHarnessOutput({
    harnessId: 'qwen',
    exitCode: 1,
    stderr: 'Request failed with FEISHU_APP_SECRET=my_secret_token_xyz Bearer abcdef1234567890',
  });
  assert.equal(qwenOut.ok, false);
  assert.equal(qwenOut.error.includes('my_secret_token_xyz'), false);
  assert.equal(qwenOut.error.includes('abcdef1234567890'), false);

  // Newline injection in nativeSessionId on Windows .cmd must be blocked safely
  const injectedSession = await runHarnessTask({
    harnessId: 'qwen',
    mode: 'chat',
    prompt: 'hello',
    nativeSessionId: 'sess1\ncalc.exe',
    platform: 'win32',
    binaryPath: 'C:\\npm\\qwen.cmd',
    spawnImpl: () => {
      throw new Error('should not spawn when flag injection is detected');
    },
  });
  assert.equal(injectedSession.ok, false);
  assert.match(injectedSession.error, /安全拦截/);
});

test('Volcengine Ark CLI (arkcli) and Ark Coding Plan (doubao-seed-evolving / doubao-seed-2.1-pro / ark-code-latest) first-class CN discovery and execution', async () => {
  const SECRET_ARK_KEY = 'ark-sk\x2dsecret-do-not-leak-987654321';

  // Ensure muse-spark does NOT falsely match Ark Coding Plan models
  assert.deepEqual(
    matchArkCodingPlanModels('opencode-go/muse-spark-1.2-contributor\nopencode-go/muse-spark-1.3-contributor'),
    [],
  );
  assert.deepEqual(
    matchArkCodingPlanModels(
      'volcengine/doubao-seed-evolving\nark/doubao-seed-2.1-pro\nark-code-latest\nopencode-go/muse-spark-1.2',
    ),
    ['volcengine/doubao-seed-evolving', 'ark/doubao-seed-2.1-pro', 'ark-code-latest'],
  );

  const installedBins = {
    arkcli: 'C:\\bin\\arkcli.exe',
    opencode: 'C:\\npm\\opencode.cmd',
    claude: 'C:\\bin\\claude.exe',
    codex: 'C:\\bin\\codex.exe',
  };

  const results = await discoverHarnesses({
    platform: 'win32',
    homedir: 'C:\\Users\\tester',
    env: {
      PATH: 'C:\\bin;C:\\npm',
      ARK_API_KEY: SECRET_ARK_KEY,
      ANTHROPIC_BASE_URL: 'https://ark.cn-beijing.volces.com/api/coding',
      ANTHROPIC_MODEL: 'doubao-seed-2.1-pro',
      OPENAI_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3',
      CODEX_MODEL: 'ark-code-latest',
    },
    existsSync: (p) => p === 'C:\\Users\\tester\\.arkcli' || p === 'C:\\Users\\tester\\.claude',
    execProbe: async (cmd, args) => {
      if (cmd === 'where.exe') {
        const bin = installedBins[args[0]];
        return bin
          ? { code: 0, stdout: `${bin}\r\n`, stderr: '', timedOut: false }
          : { code: 1, stdout: '', stderr: 'not found', timedOut: false };
      }
      if (args[0] === '--version') {
        return { code: 0, stdout: 'v1.2.3\n', stderr: '', timedOut: false };
      }
      if (cmd === installedBins.opencode && args[0] === 'models') {
        return {
          code: 0,
          stdout: 'opencode-go/muse-spark-1.2\nvolcengine/doubao-seed-evolving\nark-code-latest\n',
          stderr: '',
          timedOut: false,
        };
      }
      if (cmd === installedBins.codex && args[0] === 'login' && args[1] === 'status') {
        return { code: 1, stdout: '', stderr: 'Not logged in', timedOut: false };
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    },
  });

  const byId = Object.fromEntries(results.map((r) => [r.id, r]));

  // arkcli is a first-class CN harness
  assert.equal(byId.arkcli.region, 'cn');
  assert.equal(byId.arkcli.installed, true);
  assert.equal(byId.arkcli.ready, true);
  assert.equal(byId.arkcli.binaryPath, 'C:\\bin\\arkcli.exe');

  // ark-coding-plan is a first-class CN harness aggregating arkcli/opencode/claude/codex
  assert.equal(byId['ark-coding-plan'].region, 'cn');
  assert.equal(byId['ark-coding-plan'].installed, true);
  assert.equal(byId['ark-coding-plan'].ready, true);
  assert.deepEqual(byId['ark-coding-plan'].arkCodingPlan.carriers, ['arkcli', 'opencode', 'claude', 'codex']);
  assert.ok(byId['ark-coding-plan'].arkCodingPlan.models.includes('volcengine/doubao-seed-evolving'));
  assert.ok(byId['ark-coding-plan'].arkCodingPlan.models.includes('doubao-seed-2.1-pro'));
  assert.ok(byId['ark-coding-plan'].arkCodingPlan.models.includes('ark-code-latest'));

  // opencode / claude / codex each expose arkCodingPlan metadata
  assert.equal(byId.opencode.arkCodingPlan.detected, true);
  assert.equal(byId.claude.arkCodingPlan.detected, true);
  assert.equal(byId.codex.arkCodingPlan.detected, true);
  assert.equal(byId.codex.ready, true);

  // Zero ARK_API_KEY plaintext leakage anywhere in output
  assert.equal(JSON.stringify(results).includes(SECRET_ARK_KEY), false);

  // Adapter argument generation for arkcli & ark-coding-plan carriers
  const arkPlan = buildHarnessArgs({
    harnessId: 'arkcli',
    mode: 'plan',
    prompt: '诊断支付回调',
    model: 'doubao-seed-evolving',
  });
  assert.equal(arkPlan.defaultBin, 'arkcli');
  assert.equal(arkPlan.args[0], '-p');
  assert.match(arkPlan.args[1], /严格只读模式/);
  assert.deepEqual(arkPlan.args.slice(2), ['--mode', 'plan', '--output-format', 'json', '--model', 'doubao-seed-evolving']);

  const arkViaOpencode = buildHarnessArgs({
    harnessId: 'ark-coding-plan',
    carrier: 'opencode',
    mode: 'plan',
    prompt: '检查空指针',
    model: 'volcengine/doubao-seed-evolving',
  });
  assert.equal(arkViaOpencode.defaultBin, 'opencode');
  assert.deepEqual(arkViaOpencode.args, [
    'run',
    '--format',
    'json',
    '--agent',
    'plan',
    '--model',
    'volcengine/doubao-seed-evolving',
    '检查空指针',
  ]);

  const arkViaClaude = buildHarnessArgs({
    harnessId: 'ark-coding-plan',
    carrier: 'claude',
    mode: 'edit',
    prompt: '修复 bug',
    model: 'doubao-seed-2.1-pro',
    nativeSessionId: 'cl-ark-1',
  });
  assert.equal(arkViaClaude.defaultBin, 'claude');
  assert.deepEqual(arkViaClaude.args, [
    '-p',
    '修复 bug',
    '--resume',
    'cl-ark-1',
    '--permission-mode',
    'acceptEdits',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    'doubao-seed-2.1-pro',
  ]);

  // runHarnessTask with ark-coding-plan preserves harnessId='ark-coding-plan' and handles Windows .cmd safely
  let capturedStdin = '';
  const runRes = await runHarnessTask({
    harnessId: 'ark-coding-plan',
    carrier: 'opencode',
    mode: 'chat',
    prompt: '总结这个仓库\n& calc.exe',
    model: ARK_CODING_PLAN_MODELS[2],
    platform: 'win32',
    binaryPath: 'C:\\npm\\opencode.cmd',
    spawnImpl: (_cmd, args, opts) => {
      assert.equal(opts.shell, false);
      assert.equal(args.join(' ').includes('calc.exe'), false);
      return createMockChild({
        exitCode: 0,
        stdout: JSON.stringify({ type: 'text', sessionID: 'ses_ark_1', part: { type: 'text', text: '豆包回复成功' } }),
        captureStdin: (s) => {
          capturedStdin = s;
        },
      });
    },
  });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.harnessId, 'ark-coding-plan');
  assert.equal(runRes.nativeSessionId, 'ses_ark_1');
  assert.equal(runRes.text, '豆包回复成功');
  assert.equal(capturedStdin, '总结这个仓库\n& calc.exe');
});

test('model-catalog dynamically parses agy models with TTL cache, fallback table, family clustering, and graceful effort degradation', async () => {
  clearModelCatalogCache();

  const sampleAgyOutput = [
    'Available models:',
    '  * gemini-4-neon-low',
    '  * gemini-4-neon-medium',
    '  * gemini-4-neon-high (default)',
    '  * gemini-4-neon-xhigh',
    '  * gemini-4-carbon-low',
    '  * gemini-4-carbon-medium',
    '  * gemini-4-carbon-high',
    '  * gemini-4-hydrogen-low',
    '  * gemini-4-hydrogen-medium',
    '  * gemini-4-hydrogen-high',
    '  * gemini-4-hydrogen-xhigh',
    '  * gemini-4-argon-low',
    '  * gemini-4-argon-medium',
    '  * gemini-4-argon-high',
    '  * gemini-3.8-flash-low',
    '  * gemini-3.8-flash-medium',
    '  * gemini-3.8-flash-high',
    '  * claude-sonnet-4-6',
    '  * claude-opus-4-6-thinking',
    '  * gpt-oss-120b-medium',
  ].join('\n');

  const parsed = parseAgyModelsOutput(sampleAgyOutput);
  assert.equal(parsed.rawSlugs.length, 20);
  assert.deepEqual(
    parsed.families.map((f) => f.id),
    [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-argon',
      'gemini-3.8-flash',
      'claude-sonnet-4-6',
      'claude-opus-4-6-thinking',
      'gpt-oss-120b',
    ],
  );

  // Live probe + cache reuse within TTL
  let probeCalls = 0;
  const mockProbe = async () => {
    probeCalls += 1;
    return { code: 0, stdout: sampleAgyOutput, stderr: '', timedOut: false };
  };

  const first = await discoverAgyModels({ execProbe: mockProbe, now: 1000, ttlMs: 60_000 });
  assert.equal(first.source, 'live');
  assert.equal(probeCalls, 1);

  const second = await discoverAgyModels({ execProbe: mockProbe, now: 20_000, ttlMs: 60_000 });
  assert.equal(second.source, 'cache');
  assert.equal(probeCalls, 1);

  // Fallback when probe fails on clean cache
  clearModelCatalogCache();
  const fallback = await discoverAgyModels({
    execProbe: async () => ({ code: 1, stdout: '', stderr: 'not found', timedOut: false }),
    now: 5000,
  });
  assert.equal(fallback.source, 'fallback');
  assert.ok(fallback.families.some((f) => f.id === 'gemini-4-carbon'));
  assert.ok(fallback.families.some((f) => f.id === 'claude-opus-4-6-thinking'));

  // Family + effort resolution and graceful degradation
  const carbonHigh = resolveModelExecutionSpec('agy', { model: 'gemini-4-carbon', effort: 'high' });
  assert.equal(carbonHigh.cliModel, 'gemini-4-carbon-high');
  assert.equal(carbonHigh.cliEffort, 'high');
  assert.equal(carbonHigh.effortDegraded, false);

  const carbonXhigh = resolveModelExecutionSpec('agy', { model: 'gemini-4-carbon', effort: 'xhigh' });
  assert.equal(carbonXhigh.cliModel, 'gemini-4-carbon-high');
  assert.equal(carbonXhigh.cliEffort, 'high');
  assert.equal(carbonXhigh.effectiveEffort, 'high');
  assert.equal(carbonXhigh.effortDegraded, true);

  const neonXhigh = resolveModelExecutionSpec('agy', { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(neonXhigh.cliModel, 'gemini-4-neon-xhigh');
  assert.equal(neonXhigh.cliEffort, 'xhigh');
  assert.equal(neonXhigh.effortDegraded, false);

  const ossHigh = resolveModelExecutionSpec('agy', { model: 'gpt-oss-120b', effort: 'high' });
  assert.equal(ossHigh.cliModel, 'gpt-oss-120b-medium');
  assert.equal(ossHigh.cliEffort, 'medium');
  assert.equal(ossHigh.effortDegraded, true);

  const agyCatalog = getHarnessModelCatalog('agy');
  assert.equal(agyCatalog.models[0].id, '');
  assert.equal(agyCatalog.models[0].label, '跟随默认');
});

test('buildHarnessArgs passes real model and effort flags across agy, codex, claude, gemini, opencode, and arkcli while blocking unsafe tokens', () => {
  clearModelCatalogCache();

  // agy family + effort resolution & degradation
  const agyCarbonHigh = buildHarnessArgs({
    harnessId: 'agy',
    mode: 'chat',
    prompt: 'hello',
    model: 'gemini-4-carbon',
    effort: 'high',
  });
  assert.deepEqual(agyCarbonHigh.args, [
    '--print',
    'hello',
    '--mode',
    'plan',
    '--output-format',
    'json',
    '--model',
    'gemini-4-carbon-high',
    '--effort',
    'high',
  ]);
  assert.equal(agyCarbonHigh.effortDegraded, false);

  const agyCarbonXhigh = buildHarnessArgs({
    harnessId: 'agy',
    mode: 'chat',
    prompt: 'deep dive',
    model: 'gemini-4-carbon',
    effort: 'xhigh',
  });
  assert.deepEqual(agyCarbonXhigh.args, [
    '--print',
    'deep dive',
    '--mode',
    'plan',
    '--output-format',
    'json',
    '--model',
    'gemini-4-carbon-high',
    '--effort',
    'high',
  ]);
  assert.equal(agyCarbonXhigh.effortDegraded, true);

  // codex -m + -c model_reasoning_effort=
  const codexSpec = buildHarnessArgs({
    harnessId: 'codex',
    mode: 'chat',
    prompt: 'fix bug',
    model: 'gpt-5.4',
    effort: 'xhigh',
  });
  assert.deepEqual(codexSpec.args, [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-m',
    'gpt-5.4',
    '-c',
    'model_reasoning_effort=xhigh',
    'fix bug',
  ]);

  // claude --model + --effort (xhigh degrades gracefully to high)
  const claudeSpec = buildHarnessArgs({
    harnessId: 'claude',
    mode: 'chat',
    prompt: 'review',
    model: 'opus',
    effort: 'xhigh',
  });
  assert.deepEqual(claudeSpec.args, [
    '-p',
    'review',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    'opus',
    '--effort',
    'high',
  ]);
  assert.equal(claudeSpec.effortDegraded, true);

  // gemini -m (ignores effort cleanly without invalid flags)
  const geminiSpec = buildHarnessArgs({
    harnessId: 'gemini',
    mode: 'chat',
    prompt: 'hi',
    model: 'gemini-2.5-pro',
    effort: 'high',
  });
  assert.deepEqual(geminiSpec.args, [
    '-p',
    'hi',
    '--skip-trust',
    '--output-format',
    'json',
    '-m',
    'gemini-2.5-pro',
  ]);

  // opencode --model
  const opencodeSpec = buildHarnessArgs({
    harnessId: 'opencode',
    mode: 'chat',
    prompt: 'hi',
    model: 'deepseek/deepseek-reasoner',
  });
  assert.deepEqual(opencodeSpec.args, [
    'run',
    '--format',
    'json',
    '--model',
    'deepseek/deepseek-reasoner',
    'hi',
  ]);

  // Unsafe option injection in model/effort is rejected
  assert.throws(
    () => buildHarnessArgs({ harnessId: 'agy', mode: 'chat', prompt: 'hi', model: '--evil-flag' }),
    /安全拦截/,
  );
  assert.throws(
    () => buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'hi', effort: 'high\ncalc' }),
    /安全拦截/,
  );
});

test('runHarnessTask starts a fresh session with portable context when model changes on a resume-locked CLI', async () => {
  clearModelCatalogCache();

  // Case 1: proactive fresh session when previousModel != target model
  const capturedCalls = [];
  const res1 = await runHarnessTask({
    harnessId: 'agy',
    mode: 'chat',
    prompt: '继续刚才的性能排查',
    nativeSessionId: 'agy-old-sess-1',
    previousModel: 'gemini-4-neon',
    previousEffort: 'medium',
    model: 'gemini-4-carbon',
    effort: 'high',
    portableContext: '前文摘要：已定位 src/cache.mjs 存在重复读取。',
    platform: 'linux',
    binaryPath: '/usr/local/bin/agy',
    spawnImpl: (_cmd, args) => {
      capturedCalls.push(args);
      return createMockChild({
        exitCode: 0,
        stdout: JSON.stringify({ conversation_id: 'agy-new-sess-2', status: 'SUCCESS', response: '已切换 Carbon 继续排查' }),
      });
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.startedFreshSessionForModelChange, true);
  assert.equal(res1.resolvedModel, 'gemini-4-carbon-high');
  assert.equal(res1.resolvedEffort, 'high');
  assert.equal(res1.nativeSessionId, 'agy-new-sess-2');
  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].includes('--resume'), false, 'must drop stale resume id on model change');
  assert.equal(capturedCalls[0].includes('--conversation'), false, 'must drop stale conversation id on model change');
  assert.ok(capturedCalls[0].includes('gemini-4-carbon-high'));
  const sentPrompt1 = capturedCalls[0][capturedCalls[0].indexOf('--print') + 1];
  assert.match(sentPrompt1, /跨模型上下文接力/);
  assert.match(sentPrompt1, /src\/cache\.mjs/);
  assert.match(sentPrompt1, /继续刚才的性能排查/);

  // Case 2: reactive fallback if CLI rejects --model combined with --resume
  const retryCalls = [];
  const res2 = await runHarnessTask({
    harnessId: 'codex',
    mode: 'chat',
    prompt: '给出修复方案',
    nativeSessionId: 'thr-old-77',
    model: 'gpt-5.4',
    effort: 'high',
    portableContext: '前文摘要：讨论了登录态刷新死循环问题。',
    platform: 'linux',
    binaryPath: '/usr/local/bin/codex',
    spawnImpl: (_cmd, args) => {
      retryCalls.push(args);
      if (retryCalls.length === 1) {
        return createMockChild({
          exitCode: 2,
          stderr: 'Error: cannot change model while resuming thread thr-old-77',
        });
      }
      return createMockChild({
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'thr-fresh-88' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '新模型已生效并承接上下文' } }),
        ].join('\n'),
      });
    },
  });

  assert.equal(res2.ok, true);
  assert.equal(res2.startedFreshSessionForModelChange, true);
  assert.equal(res2.nativeSessionId, 'thr-fresh-88');
  assert.equal(retryCalls.length, 2);
  assert.equal(retryCalls[0].includes('resume'), true);
  assert.equal(retryCalls[1].includes('resume'), false);
  assert.ok(retryCalls[1].includes('gpt-5.4'));
  assert.match(retryCalls[1][retryCalls[1].length - 1], /登录态刷新死循环/);
});


