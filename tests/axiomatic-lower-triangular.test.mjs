import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as infraProxy from '../src/infra/network-proxy.mjs';
import * as legacyProxy from '../src/onboarding/network-proxy-guard.mjs';
import * as accessModes from '../src/auth/access-modes.mjs';
import * as configCard from '../src/config-card.mjs';
import * as harnessCatalog from '../src/harnesses/catalog.mjs';
import * as doubaoHandlers from '../src/doubao-handlers.mjs';
import * as structuredOut from '../src/harnesses/structured-output.mjs';
import * as adapters from '../src/harnesses/adapters.mjs';
import * as harnessView from '../src/harness-cards-view.mjs';
import * as modelController from '../src/harnesses/model-action-controller.mjs';
import * as harnessCardsFacade from '../src/harness-cards.mjs';
import * as workspaceView from '../src/workspace/workspace-cards-view.mjs';
import * as workspacePlugin from '../src/workspace/workspace-plugin.mjs';
import * as workspaceCardsFacade from '../src/workspace/workspace-session-cards.mjs';
import { BotStore } from '../src/store.mjs';
import { FeishuAgyBot } from '../src/bot.mjs';
import { adaptDoctorTextForChannel, runHarnessDiagnostics } from '../src/harnesses/diagnostic-doctor.mjs';
import { createNoopLogger } from '../src/logger.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');

/**
 * MIT 公理设计（Axiomatic Design）严格下三角层级序：
 *   0: DP0 infra (零业务依赖的基础设施)
 *   1: DP2 auth/guards (鉴权、权限配置与运行期护栏)
 *   2: DP3 harnesses-domain (AI 发现、目录、词典、结构化输出与诊断)
 *   3: DP5 store/ledger/workspace-domain (持久化仓储、上下文账本、目录与撤回领域)
 *   4: DP4 runner/adapters (CLI / OpenAI 兼容执行引擎)
 *   5: DP6 pure-cards/streaming (纯飞书 Card 2.0 视图与流式渲染)
 *   6: DP8 doubao/bitable/feedback (豆包 MCP 与反馈闭环)
 *   7: DP7 feishu/bot/controllers (飞书事件网关、核心编排与卡片动作控制器)
 *   8: DP1 onboarding/index (本机引导服务、网页控制中心与主启动入口)
 */
const LAYER_NAMES = Object.freeze([
  'DP0 infra',
  'DP2 auth/guards',
  'DP3 harnesses-domain',
  'DP5 store/ledger/workspace-domain',
  'DP4 runner/adapters',
  'DP6 pure-cards/streaming',
  'DP8 doubao/bitable/feedback',
  'DP7 feishu/bot/controllers',
  'DP1 onboarding/index',
]);

function classifySrcModule(relPath) {
  const rel = relPath.replace(/\\/g, '/');

  // DP0 infra
  if (
    rel === 'src/logger.mjs' ||
    rel === 'src/attachments.mjs' ||
    rel === 'src/feishu/capability-guard.mjs' ||
    rel.startsWith('src/infra/') ||
    rel.startsWith('src/media/')
  ) {
    return 0;
  }

  // DP2 auth/guards
  if (
    rel === 'src/config.mjs' ||
    rel.startsWith('src/auth/') ||
    rel.startsWith('src/runtime-guards/')
  ) {
    return 1;
  }

  // DP4 runner/adapters (match specific execution modules before generic harnesses-domain)
  if (
    rel === 'src/agy-runner.mjs' ||
    rel === 'src/harnesses/adapters.mjs' ||
    rel === 'src/harnesses/openai-compat-runner.mjs'
  ) {
    return 4;
  }

  // DP7 controllers nested under harnesses/ or workspace/
  if (
    rel === 'src/harnesses/model-action-controller.mjs' ||
    rel === 'src/workspace/workspace-plugin.mjs' ||
    rel === 'src/harness-cards.mjs' ||
    rel === 'src/workspace/workspace-session-cards.mjs' ||
    rel === 'src/feishu.mjs' ||
    rel === 'src/bot.mjs' ||
    rel === 'src/scheduler.mjs'
  ) {
    return 7;
  }

  // DP3 harnesses-domain
  if (rel.startsWith('src/harnesses/')) {
    return 2;
  }

  // DP6 pure-cards/streaming (must precede workspace-domain for workspace-cards-view.mjs)
  if (
    rel === 'src/cards.mjs' ||
    rel === 'src/config-card.mjs' ||
    rel === 'src/harness-cards-view.mjs' ||
    rel === 'src/workspace/workspace-cards-view.mjs' ||
    rel.startsWith('src/streaming/')
  ) {
    return 5;
  }

  // DP5 store/ledger/workspace-domain
  if (
    rel === 'src/store.mjs' ||
    rel === 'src/context-ledger.mjs' ||
    rel.startsWith('src/sessions/') ||
    rel.startsWith('src/workspace/')
  ) {
    return 3;
  }

  // DP8 doubao/bitable/feedback
  if (
    rel === 'src/doubao-mcp.mjs' ||
    rel === 'src/doubao-handlers.mjs' ||
    rel === 'src/bitable.mjs' ||
    rel.startsWith('src/feedback/')
  ) {
    return 6;
  }

  // DP1 onboarding/index
  if (rel === 'src/index.mjs' || rel.startsWith('src/onboarding/')) {
    return 8;
  }

  return -1;
}

function walkMjsFiles(dir, acc = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMjsFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      acc.push(full);
    }
  }
  return acc;
}

function stripJsComments(source) {
  // Remove block comments and single-line comments without disturbing URLs inside quotes
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function extractRelativeModuleSpecifiers(source) {
  const cleaned = stripJsComments(source);
  const specifiers = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      if (match[1]) specifiers.add(match[1]);
    }
  }
  return Array.from(specifiers);
}

function collectSrcDependencyGraph() {
  const files = walkMjsFiles(SRC_ROOT);
  const nodes = new Map();
  const edges = [];

  for (const fullPath of files) {
    const rel = path.relative(PROJECT_ROOT, fullPath).replace(/\\/g, '/');
    const rank = classifySrcModule(rel);
    const source = fs.readFileSync(fullPath, 'utf8');
    const specs = extractRelativeModuleSpecifiers(source);
    const deps = [];

    for (const spec of specs) {
      const resolvedFull = path.resolve(path.dirname(fullPath), spec);
      const resolvedRel = path.relative(PROJECT_ROOT, resolvedFull).replace(/\\/g, '/');
      if (resolvedRel.startsWith('src/')) {
        deps.push(resolvedRel);
        edges.push({ from: rel, to: resolvedRel });
      }
    }

    nodes.set(rel, { rel, rank, deps });
  }

  return { nodes, edges };
}

function findDirectedCycles(nodes) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  const cycles = [];

  for (const key of nodes.keys()) color.set(key, WHITE);

  function dfs(u) {
    color.set(u, GRAY);
    stack.push(u);
    const node = nodes.get(u);
    for (const v of node?.deps || []) {
      if (!nodes.has(v)) continue;
      const st = color.get(v);
      if (st === GRAY) {
        const idx = stack.indexOf(v);
        cycles.push([...stack.slice(idx), v]);
      } else if (st === WHITE) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, BLACK);
  }

  for (const key of nodes.keys()) {
    if (color.get(key) === WHITE) dfs(key);
  }
  return cycles;
}

test('MIT Axiomatic Design Gate: src/ dependency matrix is strictly lower-triangular with zero cycles', () => {
  const { nodes, edges } = collectSrcDependencyGraph();
  assert.ok(nodes.size >= 50, `Expected full src/ scan, got only ${nodes.size} modules`);

  const unclassified = Array.from(nodes.values())
    .filter((n) => n.rank < 0)
    .map((n) => n.rel);
  assert.deepEqual(unclassified, [], `Unclassified src/ modules must be assigned to a DP layer: ${unclassified.join(', ')}`);

  const upperTriangularViolations = [];
  for (const edge of edges) {
    const fromNode = nodes.get(edge.from);
    const toNode = nodes.get(edge.to);
    assert.ok(toNode, `Broken relative import: ${edge.from} -> ${edge.to}`);
    if (fromNode.rank < toNode.rank) {
      upperTriangularViolations.push(
        `${edge.from} [${LAYER_NAMES[fromNode.rank]}] -> ${edge.to} [${LAYER_NAMES[toNode.rank]}]`,
      );
    }
  }
  assert.deepEqual(
    upperTriangularViolations,
    [],
    `Upper-triangular cross-layer dependencies detected:\n${upperTriangularViolations.join('\n')}`,
  );

  const cycles = findDirectedCycles(nodes);
  assert.deepEqual(
    cycles,
    [],
    `Cyclic module dependencies detected:\n${cycles.map((c) => c.join(' -> ')).join('\n')}`,
  );

  // Explicit C1 / C2 / C3 structural decoupling checks
  const depsOf = (rel) => new Set(nodes.get(rel)?.deps || []);

  // C1: DP4 & DP7 import DP0 infra/network-proxy.mjs, never onboarding; adapters <-> openai-compat-runner cycle eliminated
  assert.equal(depsOf('src/harnesses/adapters.mjs').has('src/infra/network-proxy.mjs'), true);
  assert.equal(depsOf('src/harnesses/adapters.mjs').has('src/onboarding/network-proxy-guard.mjs'), false);
  assert.equal(depsOf('src/agy-runner.mjs').has('src/infra/network-proxy.mjs'), true);
  assert.equal(depsOf('src/agy-runner.mjs').has('src/onboarding/network-proxy-guard.mjs'), false);
  assert.equal(depsOf('src/feishu.mjs').has('src/infra/network-proxy.mjs'), true);
  assert.equal(depsOf('src/harnesses/openai-compat-runner.mjs').has('src/harnesses/adapters.mjs'), false);
  assert.equal(depsOf('src/harnesses/openai-compat-runner.mjs').has('src/harnesses/structured-output.mjs'), true);

  // C2: onboarding no longer reaches into Feishu card views, doubao-handlers, or raw state.json mutations
  assert.equal(depsOf('src/onboarding/ui-page.mjs').has('src/config-card.mjs'), false);
  assert.equal(depsOf('src/onboarding/ui-page.mjs').has('src/harness-cards.mjs'), false);
  assert.equal(depsOf('src/onboarding/ui-page.mjs').has('src/auth/access-modes.mjs'), true);
  assert.equal(depsOf('src/onboarding/ui-page.mjs').has('src/harnesses/catalog.mjs'), true);
  assert.equal(depsOf('src/onboarding/web-server.mjs').has('src/doubao-handlers.mjs'), false);
  assert.equal(depsOf('src/onboarding/web-server.mjs').has('src/harnesses/catalog.mjs'), true);
  assert.equal(depsOf('src/onboarding/web-server.mjs').has('src/store.mjs'), true);

  // C3: pure Card 2.0 views have zero controller imports; bot imports controllers directly
  assert.equal(depsOf('src/harness-cards-view.mjs').has('src/harnesses/model-action-controller.mjs'), false);
  assert.equal(depsOf('src/workspace/workspace-cards-view.mjs').has('src/workspace/workspace-plugin.mjs'), false);
  assert.equal(depsOf('src/bot.mjs').has('src/harnesses/model-action-controller.mjs'), true);
  assert.equal(depsOf('src/bot.mjs').has('src/workspace/workspace-plugin.mjs'), true);
});

test('Axiomatic Refactor Contracts: compat re-exports, BotStore.syncGlobalTargetRepoFile, and 1.4 polish', async () => {
  // 1. Thin re-exports keep exact symbol identity for zero test/caller breakage
  assert.equal(legacyProxy.buildOverseasCliProxyEnv, infraProxy.buildOverseasCliProxyEnv);
  assert.equal(legacyProxy.applyFeishuNoProxyEnv, infraProxy.applyFeishuNoProxyEnv);
  assert.equal(configCard.ACCESS_MODE_OPTIONS, accessModes.ACCESS_MODE_OPTIONS);
  assert.equal(configCard.DEFAULT_ACCESS_MODE, accessModes.DEFAULT_ACCESS_MODE);
  assert.equal(configCard.normalizeAccessMode, accessModes.normalizeAccessMode);
  assert.equal(doubaoHandlers.pickDefaultHarnessId, harnessCatalog.pickDefaultHarnessId);
  assert.equal(adapters.extractStructuredFromText, structuredOut.extractStructuredFromText);
  assert.equal(harnessCardsFacade.HARNESS_CATALOG, harnessCatalog.HARNESS_CATALOG);
  assert.equal(harnessCardsFacade.buildHarnessSelectorCard, harnessView.buildHarnessSelectorCard);
  assert.equal(harnessCardsFacade.handleModelCardAction, modelController.handleModelCardAction);
  assert.equal(workspaceCardsFacade.buildRepoSelectorCard, workspaceView.buildRepoSelectorCard);
  assert.equal(workspaceCardsFacade.createWorkspaceSessionPlugin, workspacePlugin.createWorkspaceSessionPlugin);

  // 2. BotStore.syncGlobalTargetRepoFile offline sync updates global-following sessions and keeps pinned sessions intact
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiomatic-store-sync-'));
  try {
    const statePath = path.join(tmpDir, 'state.json');
    const repoA = path.join(tmpDir, 'repo-a');
    const repoB = path.join(tmpDir, 'repo-b');
    const pinnedRepo = path.join(tmpDir, 'repo-pinned');
    fs.writeFileSync(
      statePath,
      JSON.stringify(
        {
          version: 1,
          chatSessions: {
            c_follow: { repoPath: repoA, repoFollowsGlobal: true, conversationId: 'conv-1' },
            c_legacy_match: { repoPath: repoA, conversationId: 'conv-2' },
            c_pinned: { repoPath: pinnedRepo, repoFollowsGlobal: false, conversationId: 'conv-keep' },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const res = BotStore.syncGlobalTargetRepoFile(statePath, repoA, repoB);
    assert.equal(res.changed, true);
    assert.equal(res.updatedChats, 2);

    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(saved.chatSessions.c_follow.repoPath, path.resolve(repoB));
    assert.equal(saved.chatSessions.c_follow.conversationId, '');
    assert.equal(saved.chatSessions.c_legacy_match.repoPath, path.resolve(repoB));
    assert.equal(saved.chatSessions.c_legacy_match.repoFollowsGlobal, true);
    assert.equal(saved.chatSessions.c_legacy_match.conversationId, '');
    assert.equal(saved.chatSessions.c_pinned.repoPath, pinnedRepo);
    assert.equal(saved.chatSessions.c_pinned.conversationId, 'conv-keep');

    // Also verify web-server.mjs does not directly read/write state.json anymore
    const webServerSource = fs.readFileSync(path.join(SRC_ROOT, 'onboarding', 'web-server.mjs'), 'utf8');
    assert.equal(webServerSource.includes('BotStore.syncGlobalTargetRepoFile'), true);
    assert.equal(webServerSource.includes('parsed.chatSessions'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Report 1.4 item 1 & 3: Feishu doctor copy matches new card button labels & _getHarnessDisplayLabel uses label
  const feishuAdaptedBind = adaptDoctorTextForChannel('直接点击下方「绑定 Codex 路径并启用」', 'feishu');
  assert.equal(feishuAdaptedBind.includes('「启用 Codex」'), true);
  const feishuAdaptedTab = adaptDoctorTextForChannel('点「用接口密钥」或「填程序位置」然后点「重新检测」', 'feishu');
  assert.equal(feishuAdaptedTab.includes('「重新检查」'), true);
  assert.equal(feishuAdaptedTab.includes('用接口密钥'), false);
  assert.equal(feishuAdaptedTab.includes('填程序位置'), false);

  const diagRes = await runHarnessDiagnostics({
    targetQuery: 'deepseek',
    registryHarnesses: [],
    channel: 'feishu',
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32' },
    homeDir: os.tmpdir(),
    existsSync: () => false,
    readdirSync: () => [],
    probePortFn: async () => false,
  });
  assert.equal(diagRes.findings[0].message.includes('「重新检查」'), true);

  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_owner', accessMode: 'solo', defaultHarness: 'custom-deepseek' },
    store: { getChatSession: () => ({}), getReportChatId: () => '' },
    feishu: { getConnectionState: () => '已连接' },
    harnesses: [{ id: 'custom-deepseek', label: '我的深度求索', name: 'custom-deepseek', ready: true }],
    logger: createNoopLogger(),
  });
  assert.equal(bot._getHarnessDisplayLabel('custom-deepseek'), '我的深度求索');
});
