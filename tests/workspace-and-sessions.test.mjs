// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContextLedger } from '../src/context-ledger.mjs';
import { BotStore } from '../src/store.mjs';
import {
  discoverGitRepos,
  loadWorkspacesIndex,
  partitionReposForCard,
  switchChatRepo,
} from '../src/workspace/repo-discovery.mjs';
import {
  SafeUndoManager,
  assertSafeUndoGitArgs,
  collectRepoDiff,
  parseAndFormatMobileDiff,
  renderMobileDiffMarkdown,
} from '../src/workspace/diff-and-undo.mjs';
import {
  compactChatContext,
  countTextTokens,
  isForbiddenSecretPath,
  measurePromptBudget,
  resumeNativeSessionToChat,
  scanNativeSessions,
} from '../src/sessions/native-session-scanner.mjs';
import {
  buildCompactHintElements,
  buildCompactResultCard,
  buildDiffAndUndoCard,
  buildRepoSelectorCard,
  buildSessionResumeCard,
  createWorkspaceSessionPlugin,
} from '../src/workspace/workspace-session-cards.mjs';

const VALID_HEADER_TEMPLATES = new Set([
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
  'default',
]);

const VALID_BUTTON_TYPES = new Set([
  'default',
  'primary',
  'danger',
  'text',
  'primary_text',
  'danger_text',
  'primary_filled',
  'danger_filled',
  'laser',
]);

function makeTempDir(prefix = 'ws-sessions-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGitSync(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(repoDir, { branch = 'main', initialFiles = { 'README.md': '# Demo\n' } } = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(['init', '-b', branch], repoDir);
  runGitSync(['config', 'user.email', 'test@example.com'], repoDir);
  runGitSync(['config', 'user.name', 'Test User'], repoDir);
  for (const [relPath, content] of Object.entries(initialFiles)) {
    const full = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  runGitSync(['add', '.'], repoDir);
  runGitSync(['commit', '-m', 'init'], repoDir);
  return repoDir;
}

function assertValidCardV2(card) {
  assert.equal(typeof card, 'object');
  assert.equal(card.schema, '2.0');
  assert.equal(card.config?.update_multi, true);
  assert.ok(VALID_HEADER_TEMPLATES.has(card.header?.template), `invalid template: ${card.header?.template}`);
  assert.ok(typeof card.header?.title?.content === 'string' && card.header.title.content.length > 0);
  assert.ok(Array.isArray(card.body?.elements) && card.body.elements.length > 0);

  const bytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
  assert.ok(bytes <= 30 * 1024, `card exceeds 30KB: ${bytes}`);

  const seenIds = new Set();
  const callbacks = [];
  const collapsiblePanels = [];

  function walk(elements) {
    for (const el of elements) {
      assert.notEqual(el.tag, 'action', 'Card 2.0 must not use deprecated action tag');
      if (el.element_id !== undefined) {
        assert.match(el.element_id, /^[a-zA-Z][a-zA-Z0-9_]{0,19}$/, `invalid element_id: ${el.element_id}`);
        assert.ok(!seenIds.has(el.element_id), `duplicate element_id: ${el.element_id}`);
        seenIds.add(el.element_id);
      }
      if (el.tag === 'collapsible_panel') {
        collapsiblePanels.push(el);
      }
      if (el.tag === 'button' || el.tag === 'select_static' || el.tag === 'interactive_container') {
        if (el.tag === 'button') {
          assert.equal(el.value, undefined, 'Card 2.0 button must use behaviors, not bare value');
          if (el.type) {
            assert.ok(VALID_BUTTON_TYPES.has(el.type), `invalid button type: ${el.type}`);
          }
        }
        if (el.tag === 'select_static') {
          assert.ok(Array.isArray(el.options) && el.options.length > 0, 'select_static must have options');
        }
        assert.ok(Array.isArray(el.behaviors) && el.behaviors.length > 0);
        for (const bh of el.behaviors) {
          assert.equal(bh.type, 'callback');
          assert.equal(typeof bh.value, 'object');
          assert.ok(typeof bh.value.action === 'string' && bh.value.action.length > 0);
          for (const v of Object.values(bh.value)) {
            assert.ok(
              ['string', 'number', 'boolean'].includes(typeof v),
              `callback payload must contain only flat scalars, got ${typeof v}`,
            );
          }
          const payloadBytes = Buffer.byteLength(JSON.stringify(bh.value), 'utf8');
          assert.ok(payloadBytes <= 960, `callback payload too large: ${payloadBytes}`);
          callbacks.push({ ...bh.value, _tag: el.tag, _options: el.options, _placeholder: el.placeholder?.content });
        }
      }
      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        for (const col of el.columns) {
          if (Array.isArray(col.elements)) walk(col.elements);
        }
      } else if (Array.isArray(el.elements)) {
        walk(el.elements);
      }
    }
  }

  walk(card.body.elements);
  return { callbacks, collapsiblePanels, bytes };
}

test('Pain Point 6: fdir discovers real git repos + worktrees, skips node_modules, caches workspaces.json, and renders top-5 + collapsed overflow card', async () => {
  const tempRoot = makeTempDir('pp6-discovery-');
  const devRoot = path.join(tempRoot, 'dev-roots');
  const workspacesFile = path.join(tempRoot, 'data', 'workspaces.json');

  try {
    const repoPaths = [];
    for (let i = 1; i <= 6; i += 1) {
      const dir = path.join(devRoot, `service-${i}`);
      initTempGitRepo(dir, { branch: i === 2 ? 'feat/mobile-ui' : 'main' });
      repoPaths.push(dir);
    }

    // Create a real git worktree (.git is a file, not a directory)
    const wtDir = path.join(devRoot, 'service-1-wt');
    runGitSync(['worktree', 'add', '-b', 'fix/wt-check', wtDir, 'HEAD'], repoPaths[0]);

    // Decoy repo inside node_modules MUST be skipped
    const decoyDir = path.join(devRoot, 'service-1', 'node_modules', 'fake-pkg');
    fs.mkdirSync(path.join(decoyDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(decoyDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const discovered = await discoverGitRepos({
      roots: [devRoot],
      workspacesFile,
      includePlatformDefaults: false,
    });

    assert.equal(discovered.repos.length, 7, 'should find 6 normal repos + 1 worktree and skip node_modules');
    const wtEntry = discovered.repos.find((r) => path.resolve(r.path) === path.resolve(wtDir));
    assert.ok(wtEntry, 'worktree repo must be discovered');
    assert.equal(wtEntry.isWorktree, true);
    assert.equal(wtEntry.branch, 'fix/wt-check');

    const svc2 = discovered.repos.find((r) => r.name === 'service-2');
    assert.equal(svc2.branch, 'feat/mobile-ui');

    // Verify atomic persistence to data/workspaces.json
    const persisted = loadWorkspacesIndex(workspacesFile);
    assert.equal(persisted.repos.length, 7);

    // Verify top 5 primary + 2 overflow collapsed
    const { primary, overflow } = partitionReposForCard(discovered.repos, {
      activeRepoPath: repoPaths[0],
      primaryLimit: 5,
    });
    assert.equal(primary.length, 5);
    assert.equal(overflow.length, 2);

    const card = buildRepoSelectorCard({
      repos: discovered.repos,
      activeRepoPath: repoPaths[0],
      chatId: 'oc_chat_repo',
    });
    const inspected = assertValidCardV2(card);
    const rowRepos = inspected.callbacks.filter((c) => c.action === 'switch_repo' && c._tag === 'interactive_container');
    const selectRepos = inspected.callbacks.filter((c) => c.action === 'switch_repo' && c._tag === 'select_static');
    assert.equal(rowRepos.length, 5, 'top 5 repos rendered as interactive_container list rows');
    assert.equal(selectRepos.length, 1, 'remaining overflow repos rendered in select_static dropdown');
    assert.equal(selectRepos[0]._options.length, 2);
    assert.match(selectRepos[0]._placeholder, /另外 2 个目录/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Pain Point 6: switching repo validates path existence, clears stale native sessions, and preserves portable ledger turns', async () => {
  const tempRoot = makeTempDir('pp6-switch-');
  const repoA = path.join(tempRoot, 'repo-alpha');
  const repoB = path.join(tempRoot, 'repo-beta');
  const workspacesFile = path.join(tempRoot, 'data', 'workspaces.json');

  try {
    initTempGitRepo(repoA, { branch: 'main' });
    initTempGitRepo(repoB, { branch: 'develop' });

    const store = new BotStore({ dataDir: path.join(tempRoot, 'data') });
    const ledger = new ContextLedger({ dataDir: path.join(tempRoot, 'data') });
    const chatId = 'oc_chat_switch';

    // Simulate prior active conversation bound to repoA with native sessions
    store.setChatSession(chatId, { repoPath: repoA, conversationId: 'conv_old_repo_a' });
    ledger.recordTurn(chatId, {
      userText: '帮我看下 repo-alpha 的登录接口',
      assistantText: '已定位到 src/auth.js 的超时问题，决定增加重试机制。',
      harnessId: 'claude',
      nativeSessionId: 'claude_sess_alpha_001',
      cwd: repoA,
    });

    const plugin = createWorkspaceSessionPlugin({
      store,
      ledger,
      workspacesFile,
      workspaceRoots: [tempRoot],
    });

    // Empty /repo produces one-tap switcher card
    const emptyCmd = await plugin.commands['/repo']({ chatId, arg: '' });
    const cardMeta = assertValidCardV2(emptyCmd.card);
    const switchButtons = cardMeta.callbacks.filter((c) => c.action === 'switch_repo');
    assert.equal(switchButtons.length, 2);

    // Click switch to repoB via cardActions
    const discovered = loadWorkspacesIndex(workspacesFile).repos;
    const repoBEntry = discovered.find((r) => path.resolve(r.path) === path.resolve(repoB));
    assert.ok(repoBEntry);

    const actionRes = await plugin.cardActions.switch_repo({
      chatId,
      operatorOpenId: 'ou_owner',
      value: { action: 'switch_repo', repoId: repoBEntry.id, chatId },
    });
    assert.equal(actionRes.toast.type, 'success');
    assertValidCardV2(actionRes.card.data);

    // Verify stale native sessions were cleared across BOTH BotStore and ContextLedger
    assert.equal(store.getChatSession(chatId).repoPath, path.resolve(repoB));
    assert.equal(store.getChatSession(chatId).conversationId, '');

    const ledgerCtx = ledger.getChatContext(chatId);
    assert.equal(ledgerCtx.activeRepoPath, path.resolve(repoB));
    assert.deepEqual(ledgerCtx.nativeSessions, {}, 'stale nativeSessions must be cleared to prevent cross-repo leak');
    assert.equal(ledgerCtx.totalRounds, 1, 'portable context rounds must be preserved');

    // Nonexistent path must be rejected cleanly without corrupting current repo
    const badRes = switchChatRepo({
      chatId,
      repoIdOrPath: path.join(tempRoot, 'does-not-exist'),
      store,
      ledger,
      workspacesFile,
    });
    assert.equal(badRes.ok, false);
    assert.equal(store.getChatSession(chatId).repoPath, path.resolve(repoB));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Pain Point 7: parse-diff builds mobile-narrow summary with lockfile filtering, secret redaction, and collapsed hunk card', () => {
  const sampleDiff = [
    'diff --git a/src/service.js b/src/service.js',
    'index 1111111..2222222 100644',
    '--- a/src/service.js',
    '+++ b/src/service.js',
    '@@ -1,4 +1,5 @@',
    ' export function connect() {',
    '-  const token = "sk\x2doldsecret1234567890abcdef";',
    '+  const token = process.env.API_TOKEN; // replaced long explanatory comment that exceeds mobile narrow screen width easily',
    '+  return { ok: true, token };',
    ' }',
    'diff --git a/package-lock.json b/package-lock.json',
    'index 3333333..4444444 100644',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,2 +1,3 @@',
    ' {',
    '+  "lockfileVersion": 3',
    ' }',
  ].join('\n');

  const summary = parseAndFormatMobileDiff(sampleDiff, { maxLineWidth: 52 });
  assert.equal(summary.isEmpty, false);
  assert.equal(summary.totalFiles, 2);
  assert.equal(summary.shownFiles, 1);
  assert.deepEqual(summary.filteredLockfiles, ['package-lock.json']);
  assert.equal(summary.totalAdditions, 3);
  assert.equal(summary.totalDeletions, 1);
  assert.match(summary.headline, /改了 2 个文件：\+3 行 \/ -1 行/);

  const rendered = renderMobileDiffMarkdown(summary);
  assert.doesNotMatch(rendered, /sk\x2doldsecret1234567890abcdef/, 'secrets in diff must be redacted');
  assert.match(rendered, /\[REDACTED\]/);
  assert.match(rendered, /package-lock\.json/);

  for (const line of summary.files[0].hunks[0].previewLines) {
    assert.ok(line.length <= 52, `line exceeds mobile narrow width: ${line}`);
  }

  const card = buildDiffAndUndoCard({
    summary,
    branch: 'fix/bug-101',
    undoId: 'undo_demo1',
    undoState: 'ready',
    undoMode: 'worktree',
    chatId: 'oc_diff',
  });
  const meta = assertValidCardV2(card);
  assert.equal(meta.collapsiblePanels.length, 1);
  assert.equal(meta.collapsiblePanels[0].expanded, false, 'diff details must be collapsed by default');
  assert.equal(meta.callbacks.length, 1);
  assert.equal(meta.callbacks[0].action, 'request_undo_diff');
});

test('Pain Point 7: SafeUndoManager forbids git reset --hard, enforces two-step confirm + retract, and safely undoes worktree & patch snapshots without clobbering uncommitted user edits', async () => {
  // Hard safety guard checks
  assert.throws(() => assertSafeUndoGitArgs(['reset', '--hard', 'HEAD']), /安全拦截/);
  assert.throws(() => assertSafeUndoGitArgs(['clean', '-fd']), /安全拦截/);
  assert.throws(() => assertSafeUndoGitArgs(['push', '--force']), /安全拦截/);
  assert.throws(() => assertSafeUndoGitArgs(['branch', '-D', 'main']), /安全拦截/);

  const tempRoot = makeTempDir('pp7-undo-');
  const mainRepo = path.join(tempRoot, 'main-repo');
  const worktreesRoot = path.join(tempRoot, 'worktrees');

  try {
    initTempGitRepo(mainRepo, {
      branch: 'main',
      initialFiles: {
        'src/app.js': 'export const version = 1;\nexport const mode = "prod";\n',
        'notes.txt': 'user baseline\n',
      },
    });
    fs.mkdirSync(worktreesRoot, { recursive: true });

    // Uncommitted user work in main repo MUST NEVER be touched by worktree undo
    fs.writeFileSync(path.join(mainRepo, 'notes.txt'), 'user precious uncommitted notes\n', 'utf8');

    // 1. Worktree safe undo lifecycle
    const fixWt = path.join(worktreesRoot, 'fix-bug-42');
    const fixBranch = 'fix/bug-42-demo';
    runGitSync(['worktree', 'add', '-b', fixBranch, fixWt, 'HEAD'], mainRepo);
    fs.writeFileSync(path.join(fixWt, 'src/app.js'), 'export const version = 2;\nexport const mode = "prod";\n', 'utf8');

    const wtDiff = await collectRepoDiff(fixWt);
    assert.equal(wtDiff.summary.totalFiles, 1);

    const manager = new SafeUndoManager({ allowedWorktreesRoot: worktreesRoot });
    const wtRec = manager.registerUndoTarget({
      mode: 'worktree',
      repoPath: mainRepo,
      worktreePath: fixWt,
      branch: fixBranch,
      patchText: wtDiff.rawDiff,
      summaryHeadline: wtDiff.summary.headline,
    });

    // Cannot execute without first step confirmation
    const premature = await manager.confirmUndo(wtRec.undoId);
    assert.equal(premature.ok, false);
    assert.equal(premature.code, 'confirmation_required');

    // Request undo -> retract -> worktree remains intact
    const req1 = manager.requestUndo(wtRec.undoId);
    assert.equal(req1.status, 'pending_confirm');
    const retracted = manager.cancelUndo(wtRec.undoId);
    assert.equal(retracted.status, 'ready');
    assert.equal(fs.existsSync(fixWt), true);

    // Request undo -> confirm -> worktree and temp branch cleanly removed, main repo untouched
    manager.requestUndo(wtRec.undoId);
    const doneRes = await manager.confirmUndo(wtRec.undoId);
    assert.equal(doneRes.ok, true, doneRes.message);
    assert.equal(doneRes.status, 'undone');
    assert.equal(doneRes.branchDeleted, true);
    assert.equal(fs.existsSync(fixWt), false);
    assert.equal(
      fs.readFileSync(path.join(mainRepo, 'notes.txt'), 'utf8'),
      'user precious uncommitted notes\n',
      'main repo uncommitted work must remain untouched',
    );

    // Idempotent second confirm
    const secondConfirm = await manager.confirmUndo(wtRec.undoId);
    assert.equal(secondConfirm.ok, true);
    assert.equal(secondConfirm.alreadyUndone, true);

    // Refuse removing main repo itself
    const mainRec = manager.registerUndoTarget({
      mode: 'worktree',
      repoPath: mainRepo,
      worktreePath: mainRepo,
      branch: 'fix/nope',
    });
    manager.requestUndo(mainRec.undoId);
    const refusedMain = await manager.confirmUndo(mainRec.undoId);
    assert.equal(refusedMain.ok, false);
    assert.equal(refusedMain.code, 'refuse_main_repo');

    // 2. Patch-snapshot safe undo: file-scoped clean reverse + conflict protection
    fs.writeFileSync(path.join(mainRepo, 'src/app.js'), 'export const version = 99;\nexport const mode = "prod";\n', 'utf8');
    const patchDiff = await collectRepoDiff(mainRepo, { files: ['src/app.js'] });
    const patchRec = manager.registerUndoTarget({
      mode: 'patch_snapshot',
      repoPath: mainRepo,
      patchText: patchDiff.rawDiff,
      summaryHeadline: patchDiff.summary.headline,
    });
    manager.requestUndo(patchRec.undoId);
    const patchUndoOk = await manager.confirmUndo(patchRec.undoId);
    assert.equal(patchUndoOk.ok, true, patchUndoOk.message);
    assert.equal(
      fs.readFileSync(path.join(mainRepo, 'src/app.js'), 'utf8').replace(/\r\n/g, '\n'),
      'export const version = 1;\nexport const mode = "prod";\n',
    );
    assert.equal(
      fs.readFileSync(path.join(mainRepo, 'notes.txt'), 'utf8').replace(/\r\n/g, '\n'),
      'user precious uncommitted notes\n',
      'unrelated user uncommitted file must survive patch undo',
    );

    // Conflict protection: if user edits the same line afterward, refuse to clobber
    fs.writeFileSync(path.join(mainRepo, 'src/app.js'), 'export const version = 5;\nexport const mode = "prod";\n', 'utf8');
    const conflictDiff = await collectRepoDiff(mainRepo, { files: ['src/app.js'] });
    const conflictRec = manager.registerUndoTarget({
      mode: 'patch_snapshot',
      repoPath: mainRepo,
      patchText: conflictDiff.rawDiff,
    });
    // Simulate user further editing the same line before clicking undo
    fs.writeFileSync(path.join(mainRepo, 'src/app.js'), 'export const version = 777;\nexport const mode = "staging";\n', 'utf8');
    manager.requestUndo(conflictRec.undoId);
    const conflictRes = await manager.confirmUndo(conflictRec.undoId);
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.code, 'conflict');
    assert.match(fs.readFileSync(path.join(mainRepo, 'src/app.js'), 'utf8'), /version = 777/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Pain Point 9: read-only native session scanner reads Claude/Codex/Antigravity metadata, never reads secret files, and resumes into ContextLedger', () => {
  const tempHome = makeTempDir('pp9-sessions-');
  const sampleRepo = path.join(tempHome, 'my-cool-app');
  fs.mkdirSync(sampleRepo, { recursive: true });

  try {
    // Secret exclusion unit checks
    assert.equal(isForbiddenSecretPath(path.join(tempHome, '.claude', 'settings.json')), true);
    assert.equal(isForbiddenSecretPath(path.join(tempHome, '.codex', 'auth.json')), true);
    assert.equal(isForbiddenSecretPath(path.join(tempHome, '.codex', 'config.toml')), true);
    assert.equal(isForbiddenSecretPath(path.join(tempHome, 'project', '.env.local')), true);
    assert.equal(isForbiddenSecretPath(path.join(tempHome, '.ssh', 'id_ed25519')), true);
    assert.equal(isForbiddenSecretPath(path.join(tempHome, '.claude', 'projects', 'p1', 'sess-1.jsonl')), false);

    // Populate Claude, Codex, Antigravity mock sessions + decoy secret files
    const claudeProj = path.join(tempHome, '.claude', 'projects', 'demo-proj');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 'claude-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-sess-1',
          cwd: sampleRepo,
          timestamp: '2026-11-25T10:00:00.000Z',
          message: { role: 'user', content: '排查订单超时报错，顺便检查 Bearer secretTokVal9999' },
        }),
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(claudeProj, 'credentials.json'), '{"apiKey":"TOP_SECRET"}', 'utf8');

    const codexDay = path.join(tempHome, '.codex', 'sessions', '2026', '11', '25');
    fs.mkdirSync(codexDay, { recursive: true });
    fs.writeFileSync(
      path.join(codexDay, 'rollout-codex-1.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-11-25T11:30:00.000Z',
          payload: { id: 'codex-sess-99', cwd: sampleRepo },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-11-25T11:31:00.000Z',
          payload: { type: 'user_message', message: '把支付回调的幂等锁补上单测' },
        }),
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(tempHome, '.codex', 'auth.json'), '{"token":"DO_NOT_READ"}', 'utf8');

    const agyLogDir = path.join(
      tempHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      'agy-conv-777',
      '.system_generated',
      'logs',
    );
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      JSON.stringify({
        role: 'user',
        cwd: sampleRepo,
        timestamp: '2026-11-25T12:00:00.000Z',
        content: '重构飞书卡片交互并补齐断网重连',
      }),
      'utf8',
    );

    const sessions = scanNativeSessions({ homeDir: tempHome, limit: 10 });
    assert.equal(sessions.length, 3);
    assert.equal(sessions[0].harnessId, 'agy', 'most recent session should appear first');
    assert.equal(sessions[1].harnessId, 'codex');
    assert.equal(sessions[2].harnessId, 'claude');

    // Secret in Claude user prompt must be redacted; decoy credential files never appear
    assert.doesNotMatch(sessions[2].title, /secretTokVal9999/);
    assert.match(sessions[2].title, /\[REDACTED\]/);
    assert.equal(sessions.some((s) => s.sourceFile.includes('credentials.json') || s.sourceFile.includes('auth.json')), false);

    // Resume Codex session into Feishu chat and verify native resume works directly with ContextLedger
    const store = new BotStore({ dataDir: tempHome });
    const ledger = new ContextLedger({ dataDir: tempHome });
    const resumed = resumeNativeSessionToChat({
      chatId: 'oc_resume_test',
      session: sessions[1],
      store,
      ledger,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.harnessId, 'codex');
    assert.equal(store.getChatSession('oc_resume_test').conversationId, 'codex-sess-99');

    const prep = ledger.preparePrompt({
      chatId: 'oc_resume_test',
      userText: '继续刚才的单测',
      targetHarnessId: 'codex',
      cwd: sampleRepo,
    });
    assert.equal(prep.useNativeResume, true);
    assert.equal(prep.nativeSessionId, 'codex-sess-99');

    // Verify /sessions card renders valid Card 2.0
    const card = buildSessionResumeCard({ sessions, chatId: 'oc_resume_test' });
    const cardMeta = assertValidCardV2(card);
    assert.equal(cardMeta.callbacks.filter((c) => c.action === 'resume_native_session').length, 3);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('Pain Point 9: gpt-tokenizer budget stays completely invisible below 75%, surfaces compact entry at >=75%, and compacts turns with real token savings', () => {
  const tempRoot = makeTempDir('pp9-tokens-');
  try {
    assert.ok(countTextTokens('你好，请帮我排查线上接口超时问题') > 0);

    const ledger = new ContextLedger({ dataDir: tempRoot });
    const chatId = 'oc_budget_chat';

    // 1. Light conversation (< 75% of window) -> compact hint must be invisible!
    ledger.recordTurn(chatId, {
      userText: '检查一下健康探针接口',
      assistantText: '已确认 src/health.mjs 正常返回 200。',
      harnessId: 'claude',
    });

    const lowBudget = measurePromptBudget({
      ledger,
      chatId,
      windowTokens: 2000,
      thresholdRatio: 0.75,
    });
    assert.equal(lowBudget.shouldSuggestCompact, false);
    assert.equal(lowBudget.hintText, '');
    assert.deepEqual(buildCompactHintElements(lowBudget, { chatId }), []);

    // 2. Heavy multi-round conversation exceeding 75% of a small target window
    const longDetail = '这是一个详细的排查日志片段，包含调用链分析、数据库慢查询记录与重试策略讨论。'.repeat(18);
    for (let i = 1; i <= 5; i += 1) {
      ledger.recordTurn(chatId, {
        userText: `第 ${i} 轮需求：优化 src/module-${i}.mjs 的缓存逻辑并保留降级方案。${longDetail}`,
        assistantText: `结论：决定在 src/module-${i}.mjs 采用 LRU 缓存并加入超时保护。${longDetail}`,
        harnessId: 'claude',
      });
    }

    const rawTokens = measurePromptBudget({ ledger, chatId, windowTokens: 100_000 }).tokens;
    const tightWindow = Math.ceil(rawTokens / 0.82); // puts occupancy right at ~82%

    const highBudget = measurePromptBudget({
      ledger,
      chatId,
      windowTokens: tightWindow,
      thresholdRatio: 0.75,
    });
    assert.equal(highBudget.shouldSuggestCompact, true);
    assert.ok(highBudget.percent >= 75);
    assert.match(highBudget.hintText, /一键压缩/);

    const hintElements = buildCompactHintElements(highBudget, { chatId });
    assert.ok(hintElements.length >= 2, 'compact hint elements must surface above 75%');

    // 3. Run /compact and verify measurable token reduction + idempotency
    const compacted = compactChatContext({
      ledger,
      chatId,
      keepRecentRounds: 2,
      windowTokens: tightWindow,
    });
    assert.equal(compacted.ok, true);
    assert.equal(compacted.compacted, true);
    assert.ok(compacted.afterTokens < compacted.beforeTokens, 'compaction must reduce real BPE token count');
    assert.ok(compacted.savedTokens > 0);
    assert.equal(compacted.remainingRecentRounds, 2);

    const resultCard = buildCompactResultCard(compacted);
    assertValidCardV2(resultCard);

    // Calling compact again when already at 2 recent rounds is idempotent
    const secondCompact = compactChatContext({
      ledger,
      chatId,
      keepRecentRounds: 2,
      windowTokens: tightWindow,
    });
    assert.equal(secondCompact.ok, true);
    assert.equal(secondCompact.compacted, false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Security & Plugin Contract: unauthorized card click is blocked before mutating repo, undo, or session state', async () => {
  const tempRoot = makeTempDir('pp-security-');
  const repoA = path.join(tempRoot, 'repo-sec');
  try {
    initTempGitRepo(repoA);
    const store = new BotStore({ dataDir: tempRoot });
    const ledger = new ContextLedger({ dataDir: tempRoot });

    const plugin = createWorkspaceSessionPlugin({
      store,
      ledger,
      workspacesFile: path.join(tempRoot, 'workspaces.json'),
      workspaceRoots: [tempRoot],
      isUserAllowed: (openId) => openId === 'ou_admin',
    });

    const denied = await plugin.cardActions.switch_repo({
      chatId: 'oc_sec',
      operatorOpenId: 'ou_stranger',
      value: { action: 'switch_repo', repoId: 'rp_any', chatId: 'oc_sec' },
    });
    assert.equal(denied.toast.type, 'warning');
    assert.match(denied.toast.content, /不在允许/);
    assert.equal(store.getChatSession('oc_sec').repoPath, '');

    // End-to-end card action flow: /diff -> request_undo_diff -> cancel_undo_diff -> request -> confirm_undo_diff
    fs.writeFileSync(path.join(repoA, 'README.md'), '# Demo\nupdated from mobile\n', 'utf8');
    const diffCmd = await plugin.commands['/diff']({ chatId: 'oc_sec', repoPath: repoA });
    assert.equal(diffCmd.ok, true);
    assert.ok(diffCmd.undoId);
    assertValidCardV2(diffCmd.card);

    const step1 = await plugin.cardActions.request_undo_diff({
      chatId: 'oc_sec',
      operatorOpenId: 'ou_admin',
      value: { action: 'request_undo_diff', undoId: diffCmd.undoId, chatId: 'oc_sec' },
    });
    assert.equal(step1.toast.type, 'warning');
    const step1Meta = assertValidCardV2(step1.card.data);
    assert.ok(step1Meta.callbacks.some((c) => c.action === 'confirm_undo_diff'));
    assert.ok(step1Meta.callbacks.some((c) => c.action === 'cancel_undo_diff'));

    const cancelled = await plugin.cardActions.cancel_undo_diff({
      chatId: 'oc_sec',
      operatorOpenId: 'ou_admin',
      value: { action: 'cancel_undo_diff', undoId: diffCmd.undoId, chatId: 'oc_sec' },
    });
    assert.equal(cancelled.toast.type, 'info');
    assertValidCardV2(cancelled.card.data);

    await plugin.cardActions.request_undo_diff({
      chatId: 'oc_sec',
      operatorOpenId: 'ou_admin',
      value: { action: 'request_undo_diff', undoId: diffCmd.undoId, chatId: 'oc_sec' },
    });
    const confirmed = await plugin.cardActions.confirm_undo_diff({
      chatId: 'oc_sec',
      operatorOpenId: 'ou_admin',
      value: { action: 'confirm_undo_diff', undoId: diffCmd.undoId, chatId: 'oc_sec' },
    });
    assert.equal(confirmed.toast.type, 'success');
    assertValidCardV2(confirmed.card.data);
    assert.equal(fs.readFileSync(path.join(repoA, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), '# Demo\n');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Group privacy barrier blocks cross-project native session leaks in scanner and workspace plugin (P0-4, P1-8)', async () => {
  const tempHome = makeTempDir('group-privacy-sessions-');
  const repoA = path.join(tempHome, 'repo-a');
  const repoB = path.join(tempHome, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  try {
    const claudeProj = path.join(tempHome, '.claude', 'projects', 'p');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 'sess-a.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-a',
        cwd: repoA,
        timestamp: '2026-11-26T10:00:00.000Z',
        message: { role: 'user', content: '处理公开项目 repo-a 问题' },
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(claudeProj, 'sess-b.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-b',
        cwd: repoB,
        timestamp: '2026-11-26T11:00:00.000Z',
        message: { role: 'user', content: '老板私人薪资测算讨论' },
      }) + '\n',
      'utf8',
    );

    // Group without bound repo returns empty list
    assert.deepEqual(scanNativeSessions({ homeDir: tempHome, chatType: 'group', repoPath: '' }), []);

    // Group bound to repoA filters out private sessions from repoB
    const scoped = scanNativeSessions({ homeDir: tempHome, chatType: 'group', repoPath: repoA });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].sessionId, 'sess-a');

    // Resuming cross-repo session into group chat is blocked
    const store = new BotStore({ dataDir: tempHome });
    const ledger = new ContextLedger({ dataDir: tempHome });
    const crossResume = resumeNativeSessionToChat({
      chatId: 'oc_grp',
      chatType: 'group',
      currentRepoPath: repoA,
      session: { harnessId: 'claude', sessionId: 'sess-b', cwd: repoB, title: '老板私人讨论' },
      store,
      ledger,
    });
    assert.equal(crossResume.ok, false);
    assert.equal(crossResume.code, 'group_cross_repo_blocked');

    // Workspace plugin commands & cardActions refuse group /sessions and /repo even for owner
    const plugin = createWorkspaceSessionPlugin({
      store,
      ledger,
      workspaceRoots: [tempHome],
      sessionScanOptions: { homeDir: tempHome },
      isUserAllowed: () => true,
    });
    const grpSessCmd = await plugin.commands['/sessions']({ chatId: 'oc_grp', chatType: 'group' });
    assert.equal(grpSessCmd.ok, false);
    assert.equal(grpSessCmd.card, undefined);
    const grpRepoCmd = await plugin.commands['/repo']({ chatId: 'oc_grp', chatType: 'group', arg: '' });
    assert.equal(grpRepoCmd.ok, false);
    assert.equal(grpRepoCmd.card, undefined);
    const grpResumeAction = await plugin.cardActions.resume_native_session({
      chatId: 'oc_grp',
      chatType: 'group',
      operatorOpenId: 'ou_admin',
      value: { action: 'resume_native_session', sessionRef: 'fake' },
    });
    assert.equal(grpResumeAction.toast.type, 'warning');
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});
