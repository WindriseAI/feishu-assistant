import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import parseDiff from 'parse-diff';
import { redactSensitive } from '../logger.mjs';

const PROTECTED_BRANCH_RE = /^(main|master|production|prod|release\/.+)$/i;

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'gemfile.lock',
  'composer.lock',
  'uv.lock',
]);

const LOCKFILE_SUFFIXES = ['.min.js', '.min.css', '.map'];

export function isLockOrGeneratedFile(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized);
  if (LOCKFILE_BASENAMES.has(base)) return true;
  return LOCKFILE_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

export function isSensitiveFilePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized);
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') {
    return false;
  }
  if (base === '.env' || base.startsWith('.env.')) return true;
  return /(\.pem|\.key|\.p12|\.pfx|credentials\.json|secrets?\.json|auth\.json)$/i.test(base);
}

export function assertSafeUndoGitArgs(args = []) {
  const list = (Array.isArray(args) ? args : []).map((a) => String(a));
  if (list.length === 0) {
    throw new Error('安全拦截：禁止空 git 参数');
  }
  const sub = list[0].toLowerCase();

  if (sub === 'reset' && list.includes('--hard')) {
    throw new Error('安全拦截：严禁执行 git reset --hard 破坏未提交改动');
  }

  if (sub === 'clean') {
    const hasForce = list.some((arg) => arg === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg));
    if (hasForce) {
      throw new Error('安全拦截：严禁执行 git clean -f 清理用户文件');
    }
  }

  if (sub === 'push') {
    const hasForce = list.some(
      (arg) =>
        arg === '--force' ||
        arg === '-f' ||
        arg.startsWith('--force-with-lease') ||
        (arg.startsWith('+') && arg.length > 1),
    );
    if (hasForce) {
      throw new Error('安全拦截：严禁强制推送');
    }
  }

  if (sub === 'merge' || sub === 'rebase') {
    throw new Error(`安全拦截：撤回流程禁止执行 git ${sub}`);
  }

  if (sub === 'branch' && (list.includes('-D') || list.includes('-d') || list.includes('--delete'))) {
    const branchArg = list.slice(1).find((token) => !token.startsWith('-')) || '';
    if (!branchArg || PROTECTED_BRANCH_RE.test(branchArg)) {
      throw new Error(`安全拦截：禁止删除受保护分支 (${branchArg || '空'})`);
    }
  }

  if (sub === 'checkout' || sub === 'switch') {
    for (const token of list.slice(1)) {
      if (!token.startsWith('-') && PROTECTED_BRANCH_RE.test(token)) {
        throw new Error(`安全拦截：禁止切换到受保护主分支 (${token})`);
      }
    }
  }
}

export function defaultExecGit(args, { cwd, input = '', timeoutMs = 20_000 } = {}) {
  assertSafeUndoGitArgs(args);
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill error.
      }
      resolve({ code: 124, stdout, stderr: `${stderr}\ngit timed out`.trim() });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });

    if (input) {
      child.stdin.write(input, 'utf8');
    }
    child.stdin.end();
  });
}

function cleanDiffPath(file) {
  const raw = file?.to && file.to !== '/dev/null' ? file.to : file?.from || '';
  return String(raw).replace(/^[ab]\//, '').trim() || '(unknown)';
}

function resolveFileStatus(file) {
  if (file?.new) return 'added';
  if (file?.deleted) return 'deleted';
  if (file?.from && file?.to && file.from !== file.to && file.from !== '/dev/null' && file.to !== '/dev/null') {
    return 'renamed';
  }
  return 'modified';
}

function formatNarrowLine(content, maxWidth) {
  const safe = redactSensitive(String(content || '').replace(/\r?\n/g, ''));
  if (safe.length <= maxWidth) return safe;
  return `${safe.slice(0, Math.max(8, maxWidth - 1))}…`;
}

/**
 * Pure parser and narrow-screen mobile formatter backed by parse-diff.
 */
export function parseAndFormatMobileDiff(
  rawDiff,
  {
    maxFiles = 6,
    maxHunksPerFile = 2,
    maxLinesPerHunk = 12,
    maxLineWidth = 58,
    filterLockfiles = true,
  } = {},
) {
  const text = String(rawDiff || '').trim();
  if (!text) {
    return {
      headline: '当前代码目录没有未提交的修改',
      totalFiles: 0,
      shownFiles: 0,
      filteredLockfiles: [],
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      isEmpty: true,
      truncated: false,
    };
  }

  const parsedFiles = parseDiff(text);
  const filteredLockfiles = [];
  const visibleEntries = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const file of parsedFiles) {
    const filePath = cleanDiffPath(file);
    const additions = Number(file.additions || 0);
    const deletions = Number(file.deletions || 0);
    totalAdditions += additions;
    totalDeletions += deletions;

    const lockfile = isLockOrGeneratedFile(filePath);
    if (filterLockfiles && lockfile) {
      filteredLockfiles.push(filePath);
      continue;
    }

    const sensitive = isSensitiveFilePath(filePath);
    const status = resolveFileStatus(file);
    const rawChunks = Array.isArray(file.chunks) ? file.chunks : [];

    let hunks = [];
    let omittedHunks = 0;

    if (sensitive) {
      hunks = [
        {
          header: '@@ 敏感文件已脱敏 @@',
          previewLines: ['[已隐藏敏感配置文件内容，仅保留变更统计]'],
          omittedLines: 0,
        },
      ];
    } else {
      const slicedChunks = rawChunks.slice(0, maxHunksPerFile);
      omittedHunks = Math.max(0, rawChunks.length - slicedChunks.length);
      hunks = slicedChunks.map((chunk) => {
        const changes = Array.isArray(chunk.changes) ? chunk.changes : [];
        const picked = changes.slice(0, maxLinesPerHunk);
        const previewLines = picked.map((chg) => formatNarrowLine(chg.content, maxLineWidth));
        return {
          header: formatNarrowLine(chunk.content || '@@ ... @@', maxLineWidth),
          previewLines,
          omittedLines: Math.max(0, changes.length - picked.length),
        };
      });
    }

    visibleEntries.push({
      path: filePath,
      status,
      additions,
      deletions,
      isLockfile: lockfile,
      isSensitive: sensitive,
      hunks,
      omittedHunks,
    });
  }

  const shownFilesList = visibleEntries.slice(0, maxFiles);
  const truncated = visibleEntries.length > shownFilesList.length;
  const totalFiles = parsedFiles.length;
  const headline = `改了 ${totalFiles} 个文件：+${totalAdditions} 行 / -${totalDeletions} 行`;

  return {
    headline,
    totalFiles,
    shownFiles: shownFilesList.length,
    filteredLockfiles,
    totalAdditions,
    totalDeletions,
    files: shownFilesList,
    isEmpty: totalFiles === 0,
    truncated,
  };
}

export function renderMobileDiffMarkdown(summary, { maxTotalChars = 3200 } = {}) {
  if (!summary || summary.isEmpty) {
    return '当前工作区没有可展示的代码改动。';
  }

  const blocks = [];
  for (const file of summary.files) {
    const statusTag =
      file.status === 'added'
        ? '新增'
        : file.status === 'deleted'
          ? '删除'
          : file.status === 'renamed'
            ? '改名'
            : '修改';

    const header = `**${file.path}**（${statusTag} +${file.additions} / -${file.deletions}）`;
    const hunkTexts = file.hunks.map((hunk) => {
      const bodyLines = [hunk.header, ...hunk.previewLines];
      if (hunk.omittedLines > 0) {
        bodyLines.push(`… 省略 ${hunk.omittedLines} 行`);
      }
      return `\`\`\`diff\n${bodyLines.join('\n')}\n\`\`\``;
    });
    if (file.omittedHunks > 0) {
      hunkTexts.push(`（其余 ${file.omittedHunks} 处片段已折叠）`);
    }
    blocks.push([header, ...hunkTexts].join('\n'));
  }

  if (summary.truncated) {
    blocks.push(`（仅展示前 ${summary.shownFiles} 个文件，共涉及 ${summary.totalFiles} 个文件）`);
  }
  if (summary.filteredLockfiles.length > 0) {
    blocks.push(`（已自动折叠 ${summary.filteredLockfiles.length} 个锁文件/压缩产物：${summary.filteredLockfiles.slice(0, 3).join('、')}）`);
  }

  let output = blocks.join('\n\n');
  if (output.length > maxTotalChars) {
    output = `${output.slice(0, Math.max(120, maxTotalChars - 24))}\n…（内容过长已截断）`;
  }
  return output;
}

export async function collectRepoDiff(
  targetPath,
  { execGit = defaultExecGit, baseRef = 'HEAD', files = [], formatOptions = {} } = {},
) {
  const resolved = path.resolve(String(targetPath || ''));
  const cleanFiles = (Array.isArray(files) ? files : [])
    .map((f) => String(f || '').trim())
    .filter((f) => f && !f.startsWith('-') && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(f));

  const headCheck = await execGit(['rev-parse', '--verify', baseRef], { cwd: resolved });
  const diffArgs = headCheck.code === 0 ? ['diff', baseRef, '--unified=2'] : ['diff', '--unified=2'];
  if (cleanFiles.length > 0) {
    diffArgs.push('--', ...cleanFiles);
  }
  const [diffRes, statusRes, branchRes] = await Promise.all([
    execGit(diffArgs, { cwd: resolved }),
    execGit(['status', '--porcelain'], { cwd: resolved }),
    execGit(['branch', '--show-current'], { cwd: resolved }),
  ]);

  const rawDiff = diffRes.code === 0 ? diffRes.stdout : '';
  const summary = parseAndFormatMobileDiff(rawDiff, formatOptions);
  const untrackedFiles = (statusRes.code === 0 ? statusRes.stdout : '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3).trim())
    .filter(Boolean);

  return {
    ok: diffRes.code === 0,
    repoPath: resolved,
    branch: branchRes.code === 0 ? branchRes.stdout.trim() : '',
    rawDiff,
    summary,
    untrackedFiles,
  };
}

function normalizeForCompare(p) {
  let resolved = path.resolve(String(p || ''));
  // git 报出来的是解开软链接后的真实路径（macOS 的 /var、/tmp 都指向 /private），比较前两边都解开
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // 路径已不存在时按字面比较
  }
  resolved = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function parseWorktreeListPorcelain(stdout) {
  const entries = [];
  let current = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: '' };
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Worktree-level & patch-snapshot safe undo state machine.
 * States: ready -> pending_confirm -> undone (and pending_confirm -> ready on cancel).
 * Never executes `git reset --hard` or `git clean -f`.
 */
export class SafeUndoManager {
  constructor({ execGit = defaultExecGit, allowedWorktreesRoot = '' } = {}) {
    this.execGit = execGit;
    this.allowedWorktreesRoot = allowedWorktreesRoot ? path.resolve(allowedWorktreesRoot) : '';
    this.records = new Map();
  }

  registerUndoTarget({
    undoId = '',
    mode = 'worktree',
    repoPath = '',
    worktreePath = '',
    branch = '',
    patchText = '',
    summaryHeadline = '',
    bugId = '',
  } = {}) {
    const id =
      String(undoId || '').trim() ||
      `undo_${crypto.randomBytes(5).toString('hex')}`;
    const resolvedRepo = repoPath ? path.resolve(repoPath) : '';
    const resolvedWorktree = worktreePath ? path.resolve(worktreePath) : '';
    const record = {
      undoId: id,
      mode: mode === 'patch_snapshot' ? 'patch_snapshot' : 'worktree',
      repoPath: resolvedRepo,
      worktreePath: resolvedWorktree,
      branch: String(branch || '').trim(),
      patchText: String(patchText || ''),
      summaryHeadline: String(summaryHeadline || '本次代码修改'),
      bugId: String(bugId || '').trim(),
      status: 'ready',
      createdAt: new Date().toISOString(),
      undoneAt: '',
    };
    this.records.set(id, record);
    return { ...record };
  }

  getRecord(undoId) {
    const rec = this.records.get(String(undoId || '').trim());
    return rec ? { ...rec } : null;
  }

  requestUndo(undoId) {
    const rec = this.records.get(String(undoId || '').trim());
    if (!rec) {
      return { ok: false, code: 'not_found', message: '未找到对应的撤回记录（可能已过期）' };
    }
    if (rec.status === 'undone') {
      return { ok: true, status: 'undone', alreadyUndone: true, record: { ...rec }, message: '该修改此前已安全撤回，无需重复操作' };
    }
    rec.status = 'pending_confirm';
    return {
      ok: true,
      status: 'pending_confirm',
      record: { ...rec },
      message:
        rec.mode === 'worktree'
          ? `确认要移除独立分支 ${rec.branch || '（临时分支）'} 与对应 worktree 吗？主仓库未提交内容不受影响。`
          : '确认要逆向还原刚才的补丁修改吗？若你之后改过同一位置会自动中止以保护你的改动。',
    };
  }

  cancelUndo(undoId) {
    const rec = this.records.get(String(undoId || '').trim());
    if (!rec) {
      return { ok: false, code: 'not_found', message: '未找到对应的撤回记录' };
    }
    if (rec.status === 'undone') {
      return { ok: true, status: 'undone', record: { ...rec }, message: '该修改已经完成撤回' };
    }
    rec.status = 'ready';
    return {
      ok: true,
      status: 'ready',
      record: { ...rec },
      message: '已取消撤回，代码改动原样保留',
    };
  }

  async confirmUndo(undoId, { requirePendingConfirm = true } = {}) {
    const rec = this.records.get(String(undoId || '').trim());
    if (!rec) {
      return { ok: false, code: 'not_found', message: '未找到对应的撤回记录（可能已过期）' };
    }
    if (rec.status === 'undone') {
      return { ok: true, status: 'undone', alreadyUndone: true, record: { ...rec }, message: '该修改此前已安全撤回' };
    }
    if (requirePendingConfirm && rec.status !== 'pending_confirm') {
      return {
        ok: false,
        code: 'confirmation_required',
        status: rec.status,
        record: { ...rec },
        message: '高危撤回需要二次确认，请先点击「撤回本次修改」再确认',
      };
    }

    if (rec.mode === 'worktree') {
      return this._executeWorktreeUndo(rec);
    }
    return this._executePatchReverseUndo(rec);
  }

  async _executeWorktreeUndo(rec) {
    if (!rec.repoPath || !rec.worktreePath) {
      return { ok: false, code: 'invalid_target', message: '缺少主仓库或独立 worktree 路径，已中止撤回' };
    }

    const repoNorm = normalizeForCompare(rec.repoPath);
    const wtNorm = normalizeForCompare(rec.worktreePath);
    if (repoNorm === wtNorm) {
      return {
        ok: false,
        code: 'refuse_main_repo',
        message: '安全拦截：目标路径指向主仓库本身，严禁直接移除主仓库',
      };
    }

    if (rec.branch && PROTECTED_BRANCH_RE.test(rec.branch)) {
      return {
        ok: false,
        code: 'protected_branch',
        message: `安全拦截：禁止删除受保护分支 ${rec.branch}`,
      };
    }

    if (this.allowedWorktreesRoot) {
      const rel = path.relative(this.allowedWorktreesRoot, rec.worktreePath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return {
          ok: false,
          code: 'worktree_out_of_bounds',
          message: '安全拦截：worktree 路径不在允许隔离目录内，已中止撤回',
        };
      }
    }

    const listRes = await this.execGit(['worktree', 'list', '--porcelain'], { cwd: rec.repoPath });
    if (listRes.code !== 0) {
      return {
        ok: false,
        code: 'git_error',
        message: `检查 worktree 列表失败：${redactSensitive(listRes.stderr || listRes.stdout)}`,
      };
    }

    const worktrees = parseWorktreeListPorcelain(listRes.stdout);
    const mainWorktreeNorm = worktrees[0] ? normalizeForCompare(worktrees[0].path) : repoNorm;
    if (wtNorm === mainWorktreeNorm) {
      return {
        ok: false,
        code: 'refuse_main_worktree',
        message: '安全拦截：拒绝移除主工作树，保护本地未提交代码',
      };
    }

    const matchedWt = worktrees.find((item) => normalizeForCompare(item.path) === wtNorm);
    const wtExists = fs.existsSync(rec.worktreePath);

    let backupPatch = '';
    if (matchedWt && wtExists) {
      const backupRes = await this.execGit(['diff', 'HEAD'], { cwd: rec.worktreePath });
      if (backupRes.code === 0) backupPatch = backupRes.stdout;

      const rmRes = await this.execGit(['worktree', 'remove', '--force', rec.worktreePath], {
        cwd: rec.repoPath,
      });
      if (rmRes.code !== 0) {
        return {
          ok: false,
          code: 'remove_failed',
          message: `移除独立 worktree 失败：${redactSensitive(rmRes.stderr || rmRes.stdout)}`,
        };
      }
    } else if (!wtExists) {
      await this.execGit(['worktree', 'prune'], { cwd: rec.repoPath });
    }

    let branchDeleted = false;
    if (rec.branch && !PROTECTED_BRANCH_RE.test(rec.branch)) {
      const checkBranch = await this.execGit(['rev-parse', '--verify', `refs/heads/${rec.branch}`], {
        cwd: rec.repoPath,
      });
      if (checkBranch.code === 0) {
        const delRes = await this.execGit(['branch', '-D', rec.branch], { cwd: rec.repoPath });
        branchDeleted = delRes.code === 0;
      }
    }

    rec.status = 'undone';
    rec.undoneAt = new Date().toISOString();

    return {
      ok: true,
      status: 'undone',
      mode: 'worktree',
      branchDeleted,
      hasBackupPatch: Boolean(backupPatch),
      record: { ...rec },
      message: `已安全撤回：独立 worktree${branchDeleted ? ` 与分支 ${rec.branch}` : ''} 已清理，主仓库不受影响`,
    };
  }

  async _executePatchReverseUndo(rec) {
    if (!rec.repoPath || !fs.existsSync(rec.repoPath)) {
      return { ok: false, code: 'invalid_repo', message: '目标仓库目录不存在，无法执行补丁撤回' };
    }
    if (!rec.patchText.trim()) {
      rec.status = 'undone';
      rec.undoneAt = new Date().toISOString();
      return { ok: true, status: 'undone', mode: 'patch_snapshot', record: { ...rec }, message: '补丁为空，无需还原' };
    }

    const tmpPatch = path.join(
      os.tmpdir(),
      `feishu-undo-${rec.undoId}-${Date.now()}.patch`,
    );
    try {
      fs.writeFileSync(tmpPatch, rec.patchText, 'utf8');
      const checkRes = await this.execGit(['apply', '--reverse', '--check', tmpPatch], {
        cwd: rec.repoPath,
      });
      if (checkRes.code !== 0) {
        rec.status = 'ready';
        return {
          ok: false,
          code: 'conflict',
          status: 'ready',
          record: { ...rec },
          message:
            '检测到该文件之后有新的未提交改动，为避免覆盖你的心血已安全中止撤回（未执行任何破坏性重置）',
        };
      }

      const applyRes = await this.execGit(['apply', '--reverse', tmpPatch], {
        cwd: rec.repoPath,
      });
      if (applyRes.code !== 0) {
        rec.status = 'ready';
        return {
          ok: false,
          code: 'apply_failed',
          status: 'ready',
          record: { ...rec },
          message: `逆向补丁应用失败：${redactSensitive(applyRes.stderr || applyRes.stdout)}`,
        };
      }

      rec.status = 'undone';
      rec.undoneAt = new Date().toISOString();
      return {
        ok: true,
        status: 'undone',
        mode: 'patch_snapshot',
        record: { ...rec },
        message: '已通过逆向补丁安全撤回本次修改，其他未提交代码完好无损',
      };
    } finally {
      try {
        if (fs.existsSync(tmpPatch)) fs.unlinkSync(tmpPatch);
      } catch {
        // Ignore temp patch cleanup failure.
      }
    }
  }
}
