import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createDoubaoMcpHandlers, normalizeLocalAiId, saveIncomingAttachments } from '../src/doubao-handlers.mjs';
import { createDoubaoMcpServer, sanitizeAttachmentName, validateAttachments } from '../src/doubao-mcp.mjs';
import { buildHarnessArgs, normalizeAttachmentPaths } from '../src/harnesses/adapters.mjs';
import {
  DOUBAO_LOCAL_SKILL_MARKER,
  installDoubaoLocalSkill,
  isLegacyFeishuLocalAiInstall,
  uninstallDoubaoLocalSkill,
} from '../src/onboarding/doubao-local-skill.mjs';
import {
  assertNoOwnerLeaks,
  collectOwnerFingerprints,
  scanTextForOwnerLeaks,
} from '../ops/owner-leak-guard.mjs';

const execFileAsync = promisify(execFile);

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        out[`${rel}/`] = 'dir';
        walk(full);
      } else {
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

function seedFakeSkills(home) {
  const seeds = {
    '.agents/skills/fake-alpha/SKILL.md': '---\nname: fake-alpha\ndescription: 假技能 A\n---\n正文 A\n',
    '.agents/skills/fake-beta/scripts/run.py': 'print("beta")\n',
    '.agents/skills/fake-beta/SKILL.md': '---\nname: fake-beta\ndescription: 假技能 B\n---\n',
    'Doubao/skills/fake-gamma/SKILL.md': '---\nname: fake-gamma\ndescription: 豆包里原有的技能\n---\n',
    '.codex/config.toml': 'model = "x"\n',
    '.claude/settings.json': '{"a":1}\n',
  };
  for (const [rel, content] of Object.entries(seeds)) {
    const full = path.join(home, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

test('clean home with fake skills: install + uninstall leaves every pre-existing byte untouched', () => {
  const home = tmp('fla-clean-home-');
  try {
    seedFakeSkills(home);
    const before = snapshotTree(home);
    const status = installDoubaoLocalSkill({ homeDir: home, configFilePath: path.join(home, 'app', 'settings.cfg'), mcpPort: 18920 });
    assert.equal(status.installed, true);
    const during = snapshotTree(home);
    for (const [rel, hash] of Object.entries(before)) assert.equal(during[rel], hash, `安装改动了原有文件：${rel}`);
    const added = Object.keys(during).filter((k) => !(k in before));
    assert.ok(added.every((k) => k.startsWith('Doubao/skills/feishu-local-ai')), `安装写到了技能目录以外：${added}`);
    uninstallDoubaoLocalSkill({ homeDir: home });
    assert.deepEqual(snapshotTree(home), before, '卸载后必须与安装前逐字节一致');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('installer refuses to overwrite a same-named skill that is not ours', () => {
  const home = tmp('fla-conflict-');
  try {
    const foreign = path.join(home, 'Doubao', 'skills', 'feishu-local-ai');
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, 'SKILL.md'), '---\nname: feishu-local-ai\ndescription: 用户自己写的\n---\n', 'utf8');
    const before = snapshotTree(home);
    assert.throws(() => installDoubaoLocalSkill({ homeDir: home }), (err) => err.code === 'LOCAL_SKILL_CONFLICT');
    uninstallDoubaoLocalSkill({ homeDir: home });
    assert.deepEqual(snapshotTree(home), before);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall keeps files the user added inside the skill folder', () => {
  const home = tmp('fla-userfile-');
  try {
    installDoubaoLocalSkill({ homeDir: home });
    const dir = path.join(home, 'Doubao', 'skills', 'feishu-local-ai');
    fs.writeFileSync(path.join(dir, 'my-notes.txt'), '我的笔记', 'utf8');
    const res = uninstallDoubaoLocalSkill({ homeDir: home });
    assert.deepEqual(fs.readdirSync(dir), ['my-notes.txt']);
    assert.equal(res.keptSkillDirs.length, 1);
    assert.equal(fs.existsSync(path.join(dir, DOUBAO_LOCAL_SKILL_MARKER)), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function writeLegacyCopy(dir, extra = {}) {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: feishu-local-ai\ndescription: x\n---\n\n# 本机 AI 助手（feishu-local-ai）\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'scripts', 'run-local-ai.mjs'),
    'const TOOL_ALIASES = { ask_local_ai: "chat_with_harness" }; // 本机飞书助手\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'local-config.json'), JSON.stringify({ version: 1, mode: 'local-native', mcpPort: 18920 }), 'utf8');
  for (const [name, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), content, 'utf8');
}

test('legacy copy in shared ~/.agents/skills goes to trash only when fingerprinted as ours', () => {
  const home = tmp('fla-legacy-');
  try {
    const legacy = path.join(home, '.agents', 'skills', 'feishu-local-ai');
    writeLegacyCopy(legacy);
    assert.equal(isLegacyFeishuLocalAiInstall(legacy), true);
    const trashed = [];
    installDoubaoLocalSkill({
      homeDir: home,
      trashImpl: (p) => {
        trashed.push(p);
        fs.rmSync(p, { recursive: true, force: true });
        return true;
      },
    });
    assert.deepEqual(trashed, [legacy]);

    // 含用户自己文件的同名目录：一律不碰。
    writeLegacyCopy(legacy, { 'user-file.md': 'mine' });
    assert.equal(isLegacyFeishuLocalAiInstall(legacy), false);
    const before = snapshotTree(path.join(home, '.agents'));
    uninstallDoubaoLocalSkill({
      homeDir: home,
      trashImpl: () => {
        throw new Error('不该调用回收站');
      },
    });
    assert.deepEqual(snapshotTree(path.join(home, '.agents')), before);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('buildHarnessArgs attaches files the official way per CLI', () => {
  const img = path.resolve(os.tmpdir(), 'shots', 'bug.png');
  const log = path.resolve(os.tmpdir(), 'shots', 'error.log');
  const fresh = buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'P', attachments: [img, log] });
  assert.deepEqual(fresh.args.slice(0, 3), ['exec', '--image', img]);
  assert.equal(fresh.args[fresh.promptArgIndex], 'P');
  assert.equal(fresh.args.includes(log), false, 'Codex 的 --image 只收图片');
  const resumed = buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'P', nativeSessionId: 'sid-1', attachments: [img] });
  assert.deepEqual(resumed.args.slice(0, 5), ['exec', 'resume', 'sid-1', '--image', img]);
  assert.equal(resumed.args[resumed.promptArgIndex], 'P');
  for (const id of ['claude', 'agy']) {
    const spec = buildHarnessArgs({ harnessId: id, mode: 'chat', prompt: 'P', attachments: [img, log] });
    assert.deepEqual(spec.args.slice(-2), ['--add-dir', path.dirname(img)]);
    assert.equal(spec.args[spec.promptArgIndex], 'P');
  }
  const plain = buildHarnessArgs({ harnessId: 'codex', mode: 'chat', prompt: 'P' });
  assert.equal(plain.args.includes('--image'), false);

  // 豆包转交强制只读：不依赖用户自己的 CLI 配置。
  const ro = { mode: 'chat', prompt: 'P', allowEdits: false, strictReadonly: true };
  const codexRo = buildHarnessArgs({ harnessId: 'codex', ...ro, attachments: [img] });
  assert.deepEqual(codexRo.args.slice(codexRo.args.indexOf('--sandbox'), codexRo.args.indexOf('--sandbox') + 2), ['--sandbox', 'read-only']);
  assert.equal(codexRo.args[codexRo.promptArgIndex], 'P');
  const claudeRo = buildHarnessArgs({ harnessId: 'claude', ...ro });
  assert.equal(claudeRo.args[claudeRo.args.indexOf('--permission-mode') + 1], 'plan');
  const agyRo = buildHarnessArgs({ harnessId: 'agy', ...ro });
  assert.equal(agyRo.args[agyRo.args.indexOf('--mode') + 1], 'plan');
  assert.equal(agyRo.args.includes('--disable-slash-commands'), false, '带它时 agy 的 plan 模式不生效');
  const claudeNormal = buildHarnessArgs({ harnessId: 'claude', mode: 'chat', prompt: 'P' });
  assert.equal(claudeNormal.args.includes('--permission-mode'), false, '飞书私聊原有行为不变');
  assert.deepEqual(normalizeAttachmentPaths(['relative.png', `${img}\n--evil`, img, img]), [img]);
});

test('MCP attachment validation: base64 only, size/count caps, safe names', () => {
  const ok = validateAttachments([{ name: 'C:/a/b/截图 1.png', dataBase64: Buffer.from('png').toString('base64') }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.attachments[0].name, '截图 1.png');
  assert.equal(ok.attachments[0].buffer.toString(), 'png');
  assert.equal(validateAttachments([{ name: 'x', dataBase64: '@@@@' }]).ok, false);
  assert.equal(validateAttachments(new Array(11).fill({ name: 'x', dataBase64: 'aGk=' })).ok, false);
  assert.equal(validateAttachments([{ name: 'x', path: 'C:/secret.txt' }]).ok, false, '不接受服务端本地路径');
  assert.equal(sanitizeAttachmentName('../../evil.txt'), 'evil.txt');
  assert.equal(sanitizeAttachmentName('...'), 'attachment-1');
});

test('chat_with_harness saves attachments and hands their paths to the local AI', async () => {
  const dataDir = tmp('fla-handler-');
  try {
    const calls = [];
    const bot = {
      async runPortableChat(opts) {
        calls.push(opts);
        for (const p of opts.imagePaths) assert.ok(fs.existsSync(p));
        return { ok: true, harnessId: opts.harnessId, reply: `看到了 ${fs.readFileSync(opts.imagePaths[0], 'utf8')}` };
      },
    };
    let harnesses = [
      { id: 'codex', name: 'Codex', ready: false },
      { id: 'agy', name: 'Antigravity', ready: true },
    ];
    const handlers = createDoubaoMcpHandlers({ config: { dataDir }, bot, getHarnesses: () => harnesses });
    const res = await handlers.chat_with_harness({
      message: '原话',
      harnessId: 'Antigravity',
      attachments: [{ name: 'shot.png', buffer: Buffer.from('ABC123') }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.attachmentCount, 1);
    assert.equal(res.reply, '看到了 ABC123');
    assert.equal(calls[0].harnessId, 'agy');
    assert.equal(calls[0].prompt, '原话');
    assert.equal(calls[0].strictReadonly, true, '豆包转交默认强制只读');
    assert.ok(calls[0].imagePaths[0].startsWith(path.join(dataDir, 'doubao-attachments')));

    const notReady = await handlers.chat_with_harness({ message: 'x', harnessId: 'codex' });
    assert.equal(notReady.ok, false);
    assert.match(notReady.error, /Codex 还没装好或没登录/);
    assert.match(notReady.error, /Antigravity/);

    harnesses = [{ id: 'codex', name: 'Codex', ready: false }];
    const none = await handlers.chat_with_harness({ message: 'x' });
    assert.equal(none.ok, false);
    assert.equal(none.noReadyHarness, true);
    assert.match(none.error, /还没有登录好的本机 AI/);
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.equal(normalizeLocalAiId('Claude Code'), 'claude');
  assert.deepEqual(saveIncomingAttachments([], '/nowhere'), []);
});

test('attachments only go to CLIs that can receive files; API-mode engines refuse instead of silently dropping', async () => {
  const dataDir = tmp('fla-route-');
  try {
    const calls = [];
    const bot = {
      customStore: {
        getCustomHarness: (id) => (id === 'my-api' ? { id, name: '我的接口', kind: 'openai-compatible' } : null),
      },
      getActiveHarnessId: () => 'opencode',
      async runPortableChat(opts) {
        calls.push(opts);
        return { ok: true, harnessId: opts.harnessId, reply: 'ok' };
      },
    };
    const harnesses = [
      { id: 'opencode', name: 'OpenCode', ready: true },
      { id: 'codex', name: 'Codex', ready: false },
      { id: 'claude', name: 'Claude Code', ready: true },
      { id: 'my-api', name: '我的接口', ready: true },
    ];
    const handlers = createDoubaoMcpHandlers({ config: { dataDir }, bot, getHarnesses: () => harnesses });
    const shot = [{ name: 'a.png', buffer: Buffer.from('x') }];

    const auto = await handlers.chat_with_harness({ message: 'm', attachments: shot });
    assert.equal(auto.ok, true);
    assert.equal(calls[0].harnessId, 'claude', '没点名时带附件要交给能收文件的已就绪 CLI，而不是默认的 OpenCode');

    const api = await handlers.chat_with_harness({ message: 'm', harnessId: 'my-api', attachments: shot });
    assert.equal(api.ok, false);
    assert.equal(api.attachmentsUnsupported, true);
    assert.match(api.error, /收不到截图和文件原件（它是接口模式）/);
    assert.equal(calls.length, 1);

    const other = await handlers.chat_with_harness({ message: 'm', harnessId: 'opencode', attachments: shot });
    assert.equal(other.ok, false, '点名了收不了原文件的引擎也要说清楚，不能悄悄丢附件');
    assert.equal(calls.length, 1);

    const onlyApi = createDoubaoMcpHandlers({
      config: { dataDir },
      bot,
      getHarnesses: () => [
        { id: 'bl', name: '阿里云百炼', ready: true },
        { id: 'claude', name: 'Claude Code', ready: false },
      ],
    });
    const fallback = await onlyApi.chat_with_harness({ message: 'm', attachments: shot });
    assert.equal(fallback.ok, false);
    assert.match(fallback.error, /只能交给 Codex、Claude 或 Antigravity/);
    assert.equal(calls.length, 1);

    const textOnly = await handlers.chat_with_harness({ message: 'm' });
    assert.equal(textOnly.ok, true);
    assert.equal(calls[1].harnessId, '', '没带 readonlyGuarantee 的远程调用不改默认选择');

    // 豆包本机技能（readonlyGuarantee）：纯文字也只交给能强制只读的三家，并去掉飞书专用提示。
    const guarded = await handlers.chat_with_harness({ message: 'm', readonlyGuarantee: true });
    assert.equal(guarded.ok, true);
    assert.equal(calls[2].harnessId, 'claude');
    assert.equal(calls[2].strictReadonly, true);
    assert.equal(calls[2].skipFeishuPromptHint, true);
    const guardedOther = await handlers.chat_with_harness({ message: 'm', harnessId: 'opencode', readonlyGuarantee: true });
    assert.equal(guardedOther.ok, false);
    assert.equal(guardedOther.readonlyUnsupported, true);
    assert.match(guardedOther.error, /没法保证只读排查/);
    assert.equal(calls.length, 3);

    // 额度用完时，本机技能只推荐三家里的备选。
    bot.runPortableChat = async () => ({
      ok: false,
      quotaExhausted: true,
      harnessId: 'claude',
      error: 'quota',
      readyAlternatives: [
        { id: 'opencode', name: 'OpenCode' },
        { id: 'agy', name: 'Antigravity' },
      ],
    });
    const quota = await handlers.chat_with_harness({ message: 'm', harnessId: 'claude', readonlyGuarantee: true });
    assert.deepEqual(quota.readyAlternativeNames, ['Antigravity']);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

async function startFakeMcp(t, chatImpl) {
  const home = tmp('fla-runner-');
  const token = 'r'.repeat(48);
  const configPath = path.join(home, 'bot-settings.cfg');
  fs.writeFileSync(configPath, `DOUBAO_MCP_TOKEN=${token}\n`, 'utf8');
  const received = [];
  const mcp = createDoubaoMcpServer({
    host: '127.0.0.1',
    port: 0,
    bearerToken: token,
    handlers: {
      async chat_with_harness(args) {
        received.push(args);
        return chatImpl(args);
      },
      async list_local_harnesses() {
        return { harnesses: [] };
      },
    },
  });
  const addr = await mcp.start();
  t.after(async () => {
    await mcp.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const status = installDoubaoLocalSkill({ homeDir: home, configFilePath: configPath, mcpPort: addr.port });
  const runner = path.join(status.skillDirs[0], 'scripts', 'run-local-ai.mjs');
  const env = { ...process.env };
  delete env.DOUBAO_MCP_TOKEN;
  delete env.DOUBAO_MCP_PORT;
  delete env.FEISHU_LOCAL_AI_NESTED;
  return { home, runner, env, received, token };
}

test('runner forwards verbatim message-file text and raw file bytes, prints the reply untouched', async (t) => {
  const { home, runner, env, received, token } = await startFakeMcp(t, (args) => ({
    ok: true,
    harnessId: args.harnessId || 'codex',
    attachmentCount: args.attachments.length,
    reply: '第一行\n  "原样" $HOME `x`\n',
  }));
  const original = '把这个报错交给 Codex 看：\nTypeError: Cannot read "id" of undefined\n  at $main (C:\\app\\x.js:1:2) `tick`\n';
  const msgFile = path.join(home, 'msg.txt');
  fs.writeFileSync(msgFile, `\uFEFF${original}`, 'utf8');
  const img = path.join(home, '截图 1.png');
  const bytes = crypto.randomBytes(2048);
  fs.writeFileSync(img, bytes);
  const { stdout } = await execFileAsync(
    process.execPath,
    [runner, 'ask', '--message-file', msgFile, '--file', img, '--file', msgFile, '--harness', 'Antigravity'],
    { env, timeout: 10000 },
  );
  assert.equal(received[0].message, original.trim(), '原话只允许去掉首尾空白');
  assert.equal(received[0].harnessId, 'agy');
  assert.equal(received[0].readonlyGuarantee, true, '本机技能每次都要求保证只读');
  assert.equal(received[0].attachments.length, 2);
  assert.ok(received[0].attachments[0].buffer.equals(bytes), '文件字节必须原样送达');
  assert.equal(received[0].attachments[0].name, '截图 1.png');
  assert.equal(stdout, '—— 以下是本机 Antigravity 的原话 ——\n第一行\n  "原样" $HOME `x`\n');
  assert.equal(stdout.includes(token), false);

  await execFileAsync(process.execPath, [runner, 'ask', '--message', 'second', '--file', img], { env, timeout: 10000 });
  assert.match(received[0].chatKey, /^doubao:local-skill:/);
  assert.notEqual(received[0].chatKey, received[1].chatKey, '每次转交都是新会话，不同任务互不串台');
});

test('runner refuses to pass off a reply that never saw the files (old service)', async (t) => {
  const { home, runner, env } = await startFakeMcp(t, () => ({ ok: true, harnessId: 'codex', reply: '没看到图' }));
  const img = path.join(home, 'a.png');
  fs.writeFileSync(img, 'x');
  const res = await execFileAsync(process.execPath, [runner, 'ask', '--message', 'hi', '--file', img], { env }).catch((e) => e);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /版本太旧/);
  assert.equal(res.stdout.includes('没看到图'), false);
});

test('runner gives plain-language hints: no local AI, service down, nested call', async (t) => {
  const { runner, env } = await startFakeMcp(t, () => ({
    ok: false,
    noReadyHarness: true,
    error: '这台电脑上还没有登录好的本机 AI（Codex、Claude 或 Antigravity 都没就绪）。',
  }));
  const none = await execFileAsync(process.execPath, [runner, 'ask', '--message', 'hi'], { env }).catch((e) => e);
  assert.equal(none.code, 1);
  assert.match(none.stdout, /还没有登录好的本机 AI/);

  const down = await execFileAsync(process.execPath, [runner, 'ask', '--message', 'hi'], {
    env: { ...env, DOUBAO_MCP_PORT: '1' },
  }).catch((e) => e);
  assert.equal(down.code, 1);
  assert.match(down.stdout, /没有在运行/);

  const nested = await execFileAsync(process.execPath, [runner, 'ask', '--message', 'hi'], {
    env: { ...env, FEISHU_LOCAL_AI_NESTED: '1' },
  });
  assert.match(nested.stdout, /不再转交/);
});

test('owner leak guard blocks owner paths, accounts and other skills; allows clean bundles', () => {
  const fp = collectOwnerFingerprints({
    homeDir: 'C:/Users/owner01',
    username: 'owner01',
    projectRoot: path.resolve(os.tmpdir(), 'not-a-repo-xyz'),
    extraPaths: ['D:/code/secret-project'],
    extraTokens: ['owner01@example.com'],
    skillRoots: [],
  });
  fp.ownerSkillNames = ['bailian-gen', 'pstack'];
  assert.deepEqual(scanTextForOwnerLeaks('配置在 C:\\Users\\owner01\\AppData', fp).length > 0, true);
  assert.ok(scanTextForOwnerLeaks('见 d:\\code\\secret-project\\x', fp).length > 0);
  assert.ok(scanTextForOwnerLeaks('联系 owner01@example.com', fp).length > 0);
  assert.ok(scanTextForOwnerLeaks('/home/someone/.agents', fp).length > 0, '任何具体个人目录都要拦');
  assert.deepEqual(scanTextForOwnerLeaks('C:\\Users\\<你的用户名>\\Doubao\\skills 与 /home/linuxbrew/.linuxbrew/bin', fp), []);
  assert.throws(
    () => assertNoOwnerLeaks([{ name: 'pkg/skill/bailian-gen/SKILL.md', data: 'x' }], fp),
    (err) => err.code === 'OWNER_LEAK' && /其他技能/.test(err.message),
  );
  assert.throws(() => assertNoOwnerLeaks([{ name: 'pkg/README.md', data: 'C:/Users/owner01/x' }], fp), /负责人/);
  assert.deepEqual(assertNoOwnerLeaks([{ name: 'pkg/skill/feishu-harness-bot/SKILL.md', data: 'clean' }], fp).ok, true);
});

test('installed skill bundle itself carries no owner fingerprints from this machine', () => {
  const home = tmp('fla-bundle-');
  try {
    const status = installDoubaoLocalSkill({ homeDir: home, configFilePath: '', mcpPort: 18920 });
    const dir = status.skillDirs[0];
    const entries = Object.keys(snapshotTree(dir))
      .filter((k) => !k.endsWith('/'))
      .map((rel) => ({ name: `feishu-local-ai/${rel}`, data: fs.readFileSync(path.join(dir, ...rel.split('/'))) }));
    assert.equal(assertNoOwnerLeaks(entries, collectOwnerFingerprints({ projectRoot: process.cwd() })).ok, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
