import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fdir } from 'fdir';

export const DEFAULT_MAX_SCAN_DEPTH = 3;
export const DEFAULT_MAX_REPOS = 60;
export const DEFAULT_PRIMARY_REPO_LIMIT = 5;

const SKIP_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.pnpm',
  '.yarn',
  '.npm',
  '.cache',
  '.turbo',
  '.parcel-cache',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  'vendor',
  'coverage',
  '.idea',
  '.vscode',
  '.gradle',
  'Pods',
  '$RECYCLE.BIN',
  'System Volume Information',
  'Windows',
  'Program Files',
  'Program Files (x86)',
  'AppData',
  'Library',
  '.Trash',
]);

export function normalizeRepoPathForCompare(rawPath) {
  const text = String(rawPath || '').trim();
  if (!text) return '';
  const resolved = path.resolve(text);
  const cleaned = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function makeRepoId(repoPath) {
  const key = normalizeRepoPathForCompare(repoPath);
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 10);
  return `rp_${digest}`;
}

function isDriveOrFilesystemRoot(dirPath) {
  const resolved = path.resolve(dirPath);
  return path.dirname(resolved) === resolved;
}

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

export function verifyDirectoryExists(dirPath) {
  const text = String(dirPath || '').trim();
  if (!text) return { ok: false, path: '', reason: 'empty_path' };
  const resolved = path.resolve(text);
  const stat = safeStat(resolved);
  if (!stat) return { ok: false, path: resolved, reason: 'not_found' };
  if (!stat.isDirectory()) return { ok: false, path: resolved, reason: 'not_directory' };
  return { ok: true, path: resolved, stat };
}

function resolveGitDir(repoPath) {
  const dotGitPath = path.join(repoPath, '.git');
  const stat = safeStat(dotGitPath);
  if (!stat) return null;

  if (stat.isDirectory()) {
    const headPath = path.join(dotGitPath, 'HEAD');
    if (!safeStat(headPath)?.isFile()) return null;
    return { gitDir: dotGitPath, isWorktree: false };
  }

  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(dotGitPath, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match) return null;
      const target = path.resolve(repoPath, match[1].trim());
      if (!safeStat(path.join(target, 'HEAD'))?.isFile()) return null;
      return { gitDir: target, isWorktree: true };
    } catch {
      return null;
    }
  }

  return null;
}

export function readGitBranchFast(repoPath) {
  const info = resolveGitDir(repoPath);
  if (!info) return { isGitRepo: false, branch: '', isWorktree: false };
  try {
    const headRaw = fs.readFileSync(path.join(info.gitDir, 'HEAD'), 'utf8').trim();
    if (headRaw.startsWith('ref:')) {
      const ref = headRaw.slice(4).trim();
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      return { isGitRepo: true, branch: branch || 'HEAD', isWorktree: info.isWorktree };
    }
    return {
      isGitRepo: true,
      branch: headRaw ? headRaw.slice(0, 7) : 'HEAD',
      isWorktree: info.isWorktree,
    };
  } catch {
    return { isGitRepo: true, branch: 'HEAD', isWorktree: info.isWorktree };
  }
}

export function inspectGitRepo(repoPath) {
  const check = verifyDirectoryExists(repoPath);
  if (!check.ok) {
    return {
      exists: false,
      isGitRepo: false,
      path: check.path,
      name: check.path ? path.basename(check.path) : '',
      branch: '',
      isWorktree: false,
    };
  }
  const git = readGitBranchFast(check.path);
  return {
    exists: true,
    isGitRepo: git.isGitRepo,
    path: check.path,
    name: path.basename(check.path) || check.path,
    branch: git.branch,
    isWorktree: git.isWorktree,
    mtimeMs: check.stat.mtimeMs,
  };
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EEXIST') {
      fs.writeFileSync(filePath, payload, 'utf8');
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore stale temp cleanup failure.
      }
      return;
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function createEmptyWorkspacesIndex() {
  return {
    version: 1,
    updatedAt: '',
    roots: [],
    repos: [],
  };
}

export function loadWorkspacesIndex(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return createEmptyWorkspacesIndex();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return createEmptyWorkspacesIndex();
    }
    const repos = Array.isArray(parsed.repos)
      ? parsed.repos
          .filter((item) => item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim())
          .map((item) => {
            const resolved = path.resolve(item.path.trim());
            return {
              id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeRepoId(resolved),
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : path.basename(resolved),
              path: resolved,
              branch: typeof item.branch === 'string' ? item.branch : '',
              isWorktree: Boolean(item.isWorktree),
              lastUsedAt: typeof item.lastUsedAt === 'string' ? item.lastUsedAt : '',
              lastSeenAt: typeof item.lastSeenAt === 'string' ? item.lastSeenAt : '',
              useCount: Number.isFinite(Number(item.useCount)) && Number(item.useCount) >= 0 ? Number(item.useCount) : 0,
              source: item.source || 'history',
            };
          })
      : [];
    const roots = Array.isArray(parsed.roots)
      ? parsed.roots.map((r) => String(r || '').trim()).filter(Boolean)
      : [];
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      roots,
      repos,
    };
  } catch {
    return createEmptyWorkspacesIndex();
  }
}

export function saveWorkspacesIndex(filePath, indexData) {
  if (!filePath) return null;
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    roots: Array.isArray(indexData?.roots) ? indexData.roots : [],
    repos: Array.isArray(indexData?.repos) ? indexData.repos : [],
  };
  atomicWriteJson(filePath, payload);
  return payload;
}

const MACOS_TCC_PROTECTED_FOLDERS = ['Documents', 'Desktop', 'Downloads'];

function isInsideMacosTccDir(candidatePath, homeDir) {
  if (!candidatePath || !homeDir) return false;
  const normCandidate = normalizeRepoPathForCompare(candidatePath);
  for (const folder of MACOS_TCC_PROTECTED_FOLDERS) {
    const protectedRoot = normalizeRepoPathForCompare(path.join(homeDir, folder));
    if (
      normCandidate === protectedRoot ||
      normCandidate.startsWith(`${protectedRoot}/`) ||
      normCandidate.startsWith(`${protectedRoot}\\`)
    ) {
      return true;
    }
  }
  return false;
}

export function resolveDefaultWorkspaceRoots({
  roots = [],
  envRoots = process.env.WORKSPACE_ROOTS || '',
  currentRepoPath = '',
  cwd = process.cwd(),
  homeDir = os.homedir(),
  platform = process.platform,
  includePlatformDefaults = true,
} = {}) {
  const explicitCandidates = [];
  const implicitCandidates = [];

  for (const r of Array.isArray(roots) ? roots : []) {
    if (typeof r === 'string' && r.trim()) explicitCandidates.push(r.trim());
  }

  if (typeof envRoots === 'string' && envRoots.trim()) {
    for (const part of envRoots.split(/[;,\n]+/)) {
      if (part.trim()) explicitCandidates.push(part.trim());
    }
  }

  const hasExplicitRoots = Array.isArray(roots) && roots.some((r) => typeof r === 'string' && r.trim());

  if (currentRepoPath) {
    const parent = path.dirname(path.resolve(currentRepoPath));
    if (!isDriveOrFilesystemRoot(parent)) explicitCandidates.push(parent);
  }

  if (cwd && (includePlatformDefaults || !hasExplicitRoots)) {
    const parent = path.dirname(path.resolve(cwd));
    if (!isDriveOrFilesystemRoot(parent)) implicitCandidates.push(parent);
  }

  if (includePlatformDefaults) {
    if (platform === 'win32') {
      implicitCandidates.push(...['work', 'code', 'projects'].map((name) => `D:\\${name}`), 'C:\\work');
    }
    if (homeDir) {
      if (platform === 'darwin') {
        // Avoid macOS TCC privacy prompts (Documents / Desktop / Downloads) during background discovery.
        implicitCandidates.push(
          path.join(homeDir, 'code'),
          path.join(homeDir, 'projects'),
          path.join(homeDir, 'workspace'),
          path.join(homeDir, 'dev'),
          path.join(homeDir, 'src'),
          path.join(homeDir, 'git'),
          path.join(homeDir, 'worktrees'),
        );
      } else {
        implicitCandidates.push(
          path.join(homeDir, 'work'),
          path.join(homeDir, 'code'),
          path.join(homeDir, 'projects'),
          path.join(homeDir, 'workspace'),
          path.join(homeDir, 'dev'),
          path.join(homeDir, 'src'),
          path.join(homeDir, 'git'),
          path.join(homeDir, 'worktrees'),
          path.join(homeDir, 'Documents', 'GitHub'),
        );
      }
    }
  }

  const filteredImplicit =
    platform === 'darwin'
      ? implicitCandidates.filter((p) => !isInsideMacosTccDir(p, homeDir))
      : implicitCandidates;

  const candidates = [...explicitCandidates, ...filteredImplicit];
  const seen = new Set();
  const validRoots = [];
  for (const raw of candidates) {
    const check = verifyDirectoryExists(raw);
    if (!check.ok || isDriveOrFilesystemRoot(check.path)) continue;
    const key = normalizeRepoPathForCompare(check.path);
    if (seen.has(key)) continue;
    seen.add(key);
    validRoots.push(check.path);
  }
  return validRoots;
}

async function crawlRootForGitRepos(rootDir, { maxDepth = DEFAULT_MAX_SCAN_DEPTH, maxDirs = 2000 } = {}) {
  const foundDirs = await new fdir()
    .onlyDirs()
    .withBasePath()
    .withMaxDepth(maxDepth)
    .withMaxFiles(maxDirs)
    .exclude((dirName) => SKIP_DIR_NAMES.has(dirName))
    .crawl(rootDir)
    .withPromise();

  const candidates = [rootDir, ...foundDirs];
  const repos = [];
  const seen = new Set();

  for (const dir of candidates) {
    const cleaned = path.resolve(dir);
    const key = normalizeRepoPathForCompare(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    const info = inspectGitRepo(cleaned);
    if (info.exists && info.isGitRepo) {
      repos.push(info);
    }
  }
  return repos;
}

function compareRepos(a, b, activeKey) {
  const aActive = activeKey && normalizeRepoPathForCompare(a.path) === activeKey ? 1 : 0;
  const bActive = activeKey && normalizeRepoPathForCompare(b.path) === activeKey ? 1 : 0;
  if (aActive !== bActive) return bActive - aActive;

  const aUsed = a.lastUsedAt ? Date.parse(a.lastUsedAt) || 0 : 0;
  const bUsed = b.lastUsedAt ? Date.parse(b.lastUsedAt) || 0 : 0;
  if (aUsed !== bUsed) return bUsed - aUsed;

  const aCount = Number(a.useCount || 0);
  const bCount = Number(b.useCount || 0);
  if (aCount !== bCount) return bCount - aCount;

  return String(a.name || '').localeCompare(String(b.name || ''));
}

export async function discoverGitRepos({
  roots,
  historyPaths = [],
  currentRepoPath = '',
  workspacesFile = '',
  maxDepth = DEFAULT_MAX_SCAN_DEPTH,
  maxRepos = DEFAULT_MAX_REPOS,
  includePlatformDefaults = roots === undefined,
  persist = Boolean(workspacesFile),
} = {}) {
  const nowIso = new Date().toISOString();
  const cached = workspacesFile ? loadWorkspacesIndex(workspacesFile) : createEmptyWorkspacesIndex();
  const cachedByKey = new Map();
  for (const entry of cached.repos) {
    cachedByKey.set(normalizeRepoPathForCompare(entry.path), entry);
  }

  const scanRoots = resolveDefaultWorkspaceRoots({
    roots: roots ?? cached.roots,
    currentRepoPath,
    includePlatformDefaults,
  });

  const mergedByKey = new Map();

  function upsertRepo(info, source) {
    if (!info?.exists || !info?.isGitRepo) return;
    const key = normalizeRepoPathForCompare(info.path);
    const prev = cachedByKey.get(key) || mergedByKey.get(key);
    mergedByKey.set(key, {
      id: prev?.id || makeRepoId(info.path),
      name: info.name || path.basename(info.path),
      path: info.path,
      branch: info.branch || prev?.branch || 'HEAD',
      isWorktree: Boolean(info.isWorktree),
      lastUsedAt: prev?.lastUsedAt || '',
      lastSeenAt: nowIso,
      useCount: Number(prev?.useCount || 0),
      source: prev?.source === 'history' ? 'history' : source,
      exists: true,
    });
  }

  const explicitHistory = [
    ...(currentRepoPath ? [currentRepoPath] : []),
    ...(Array.isArray(historyPaths) ? historyPaths : []),
    ...cached.repos.map((r) => r.path),
  ];

  for (const rawPath of explicitHistory) {
    if (!rawPath) continue;
    const info = inspectGitRepo(rawPath);
    if (info.exists && info.isGitRepo) {
      upsertRepo(info, 'history');
    }
  }

  const crawlResults = await Promise.all(
    scanRoots.map(async (rootDir) => {
      try {
        return await crawlRootForGitRepos(rootDir, { maxDepth });
      } catch {
        return [];
      }
    }),
  );

  for (const list of crawlResults) {
    for (const info of list) {
      upsertRepo(info, 'discovered');
    }
  }

  const activeKey = normalizeRepoPathForCompare(currentRepoPath);
  const repos = Array.from(mergedByKey.values())
    .sort((a, b) => compareRepos(a, b, activeKey))
    .slice(0, maxRepos);

  if (persist && workspacesFile) {
    saveWorkspacesIndex(workspacesFile, {
      roots: scanRoots,
      repos: repos.map(({ exists: _exists, ...rest }) => rest),
    });
  }

  return {
    roots: scanRoots,
    repos,
    updatedAt: nowIso,
  };
}

export function partitionReposForCard(
  repos = [],
  { activeRepoPath = '', primaryLimit = DEFAULT_PRIMARY_REPO_LIMIT } = {},
) {
  const activeKey = normalizeRepoPathForCompare(activeRepoPath);
  const sorted = [...repos].sort((a, b) => compareRepos(a, b, activeKey));
  const limit = Math.max(1, Number(primaryLimit) || DEFAULT_PRIMARY_REPO_LIMIT);
  return {
    primary: sorted.slice(0, limit),
    overflow: sorted.slice(limit),
    total: sorted.length,
  };
}

export function resolveRepoCandidate(repoIdOrPath, { workspacesFile = '', discoveredRepos = [] } = {}) {
  const raw = String(repoIdOrPath || '').trim();
  if (!raw) return null;

  const index = workspacesFile ? loadWorkspacesIndex(workspacesFile) : createEmptyWorkspacesIndex();
  const pool = [...(Array.isArray(discoveredRepos) ? discoveredRepos : []), ...index.repos];

  const byId = pool.find((entry) => entry && entry.id === raw);
  if (byId) return byId;

  const targetKey = normalizeRepoPathForCompare(raw);
  const byPath = pool.find((entry) => entry && normalizeRepoPathForCompare(entry.path) === targetKey);
  if (byPath) return byPath;

  return {
    id: makeRepoId(raw),
    name: path.basename(path.resolve(raw)) || raw,
    path: path.resolve(raw),
    branch: '',
    isWorktree: false,
    lastUsedAt: '',
    lastSeenAt: '',
    useCount: 0,
    source: 'manual',
  };
}

export function recordRepoUsage(workspacesFile, repoEntry) {
  if (!workspacesFile || !repoEntry?.path) return null;
  const index = loadWorkspacesIndex(workspacesFile);
  const nowIso = new Date().toISOString();
  const targetKey = normalizeRepoPathForCompare(repoEntry.path);
  let updated = false;

  const nextRepos = index.repos.map((entry) => {
    if (normalizeRepoPathForCompare(entry.path) !== targetKey) return entry;
    updated = true;
    return {
      ...entry,
      name: repoEntry.name || entry.name,
      branch: repoEntry.branch || entry.branch,
      isWorktree: Boolean(repoEntry.isWorktree ?? entry.isWorktree),
      lastUsedAt: nowIso,
      lastSeenAt: nowIso,
      useCount: Number(entry.useCount || 0) + 1,
      source: 'history',
    };
  });

  if (!updated) {
    nextRepos.unshift({
      id: repoEntry.id || makeRepoId(repoEntry.path),
      name: repoEntry.name || path.basename(repoEntry.path),
      path: path.resolve(repoEntry.path),
      branch: repoEntry.branch || '',
      isWorktree: Boolean(repoEntry.isWorktree),
      lastUsedAt: nowIso,
      lastSeenAt: nowIso,
      useCount: 1,
      source: 'history',
    });
  }

  return saveWorkspacesIndex(workspacesFile, {
    roots: index.roots,
    repos: nextRepos.slice(0, DEFAULT_MAX_REPOS),
  });
}

/**
 * Safely switches a chat's active repository while clearing stale native session bindings
 * across both BotStore and ContextLedger so the agent never runs in the wrong directory.
 */
export function switchChatRepo({
  chatId,
  repoIdOrPath,
  store = null,
  ledger = null,
  workspacesFile = '',
  discoveredRepos = [],
  requireGitRepo = false,
} = {}) {
  const cleanChatId = String(chatId || '').trim();
  if (!cleanChatId) {
    return { ok: false, code: 'invalid_chat', error: '缺少会话标识，无法切换仓库' };
  }

  const candidate = resolveRepoCandidate(repoIdOrPath, { workspacesFile, discoveredRepos });
  if (!candidate) {
    return { ok: false, code: 'not_found', error: '未找到目标仓库，请重新刷新列表或输入正确路径' };
  }

  const dirCheck = verifyDirectoryExists(candidate.path);
  if (!dirCheck.ok) {
    return {
      ok: false,
      code: dirCheck.reason,
      error: `目录不存在或不是有效文件夹：${candidate.path}`,
    };
  }

  const gitInfo = readGitBranchFast(dirCheck.path);
  if (requireGitRepo && !gitInfo.isGitRepo) {
    return {
      ok: false,
      code: 'not_git_repo',
      error: `该目录不是 Git 仓库：${dirCheck.path}`,
    };
  }

  const prevSession = store?.getChatSession?.(cleanChatId) || {};
  const prevLedgerCtx = ledger?.getChatContext?.(cleanChatId) || null;
  const previousRepoPath = prevSession.repoPath || prevLedgerCtx?.activeRepoPath || '';
  const sameRepo =
    Boolean(previousRepoPath) &&
    normalizeRepoPathForCompare(previousRepoPath) === normalizeRepoPathForCompare(dirCheck.path);

  // Always clear stale native session bindings when switching repos (and clear mismatched ones even on re-select)
  const clearedNativeHarnesses = [];
  if (store?.setChatSession) {
    store.setChatSession(cleanChatId, {
      repoPath: dirCheck.path,
      conversationId: '',
    });
  } else if (store?.clearChatConversation) {
    store.clearChatConversation(cleanChatId);
  }

  if (ledger) {
    const existingNativeHarnesses = Object.keys(prevLedgerCtx?.nativeSessions || {});
    for (const harnessId of existingNativeHarnesses) {
      const entry = prevLedgerCtx.nativeSessions[harnessId];
      const entryMatchesTarget =
        sameRepo &&
        entry?.cwd &&
        normalizeRepoPathForCompare(entry.cwd) === normalizeRepoPathForCompare(dirCheck.path);
      if (!entryMatchesTarget && typeof ledger.invalidateNativeSession === 'function') {
        if (ledger.invalidateNativeSession(cleanChatId, harnessId)) {
          clearedNativeHarnesses.push(harnessId);
        }
      }
    }
    if (typeof ledger.setActiveRepoPath === 'function') {
      ledger.setActiveRepoPath(cleanChatId, dirCheck.path);
    }
  }

  const repoRecord = {
    id: candidate.id || makeRepoId(dirCheck.path),
    name: path.basename(dirCheck.path) || dirCheck.path,
    path: dirCheck.path,
    branch: gitInfo.branch || '',
    isWorktree: gitInfo.isWorktree,
    isGitRepo: gitInfo.isGitRepo,
  };

  if (workspacesFile) {
    recordRepoUsage(workspacesFile, repoRecord);
  }

  const stats = ledger?.getChatStats?.(cleanChatId) || null;

  return {
    ok: true,
    alreadyActive: sameRepo,
    repo: repoRecord,
    previousRepoPath,
    clearedNativeHarnesses,
    preservedRounds: Number(stats?.totalRounds || 0),
    message: sameRepo
      ? `当前已在仓库 ${repoRecord.name}${repoRecord.branch ? ` (${repoRecord.branch})` : ''}`
      : `已切换到仓库 ${repoRecord.name}${repoRecord.branch ? ` (${repoRecord.branch})` : ''}，已自动清理旧目录会话绑定，避免跑串目录`,
  };
}
