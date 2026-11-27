import { discoverGitRepos, switchChatRepo } from './repo-discovery.mjs';
import {
  SafeUndoManager,
  collectRepoDiff,
  parseAndFormatMobileDiff,
} from './diff-and-undo.mjs';
import {
  compactChatContext,
  measurePromptBudget,
  resumeNativeSessionToChat,
  scanNativeSessions,
} from '../sessions/native-session-scanner.mjs';
import {
  buildCompactHintElements,
  buildCompactResultCard,
  buildDiffAndUndoCard,
  buildRepoSelectorCard,
  buildSessionResumeCard,
} from './workspace-cards-view.mjs';

/**
 * 工作目录、安全撤回与本机历史会话编排插件（DP7 控制器层）。
 * 单向依赖 DP5 领域层（repo-discovery / diff-and-undo / native-session-scanner）
 * 与 DP6 纯视图层（workspace-cards-view.mjs）。
 */
export function createWorkspaceSessionPlugin({
  store = null,
  ledger = null,
  workspacesFile = '',
  workspaceRoots,
  defaultRepoResolver = null,
  undoManager = null,
  isUserAllowed = () => true,
  execGit,
  sessionScanOptions = {},
  defaultWindowTokens = 0,
  compactThresholdRatio = 0.75,
} = {}) {
  const safeUndo = undoManager || new SafeUndoManager({ ...(execGit ? { execGit } : {}) });
  let cachedRepos = [];
  let cachedSessions = [];

  function resolveEffectiveCurrentRepo(chatId, explicitRepo = '') {
    return (
      String(explicitRepo || '').trim() ||
      store?.getChatSession?.(chatId)?.repoPath ||
      ledger?.getChatContext?.(chatId)?.activeRepoPath ||
      (typeof defaultRepoResolver === 'function' ? String(defaultRepoResolver(chatId) || '').trim() : '') ||
      ''
    );
  }

  async function refreshRepoList(currentRepoPath = '') {
    const result = await discoverGitRepos({
      roots: workspaceRoots,
      currentRepoPath,
      workspacesFile,
      includePlatformDefaults: workspaceRoots === undefined,
    });
    cachedRepos = result.repos;
    return result;
  }

  function refreshSessionList() {
    cachedSessions = scanNativeSessions(sessionScanOptions);
    return cachedSessions;
  }

  const commands = {
    async '/repo'({ chatId, arg = '', chatType = 'p2p' }) {
      if (chatType === 'group') {
        return {
          ok: false,
          text: '为保护电脑目录隐私，请回到与助手的私聊中使用 /repo 或「换目录」。',
        };
      }
      const trimmed = String(arg || '').trim();
      const currentRepo = resolveEffectiveCurrentRepo(chatId);

      if (!trimmed) {
        const discovered = await refreshRepoList(currentRepo);
        return {
          card: buildRepoSelectorCard({
            repos: discovered.repos,
            activeRepoPath: currentRepo,
            chatId,
          }),
        };
      }

      const switched = switchChatRepo({
        chatId,
        repoIdOrPath: trimmed,
        store,
        ledger,
        workspacesFile,
        discoveredRepos: cachedRepos,
      });
      if (!switched.ok) {
        return { text: switched.error, ok: false };
      }
      store?.setChatSession?.(chatId, { repoFollowsGlobal: false });
      const discovered = await refreshRepoList(switched.repo.path);
      return {
        ok: true,
        text: switched.message,
        card: buildRepoSelectorCard({
          repos: discovered.repos,
          activeRepoPath: switched.repo.path,
          chatId,
          statusNotice: switched.message,
        }),
      };
    },

    async '/diff'({ chatId, repoPath = '', baseRef = 'HEAD', intent = 'diff' }) {
      const targetRepo = resolveEffectiveCurrentRepo(chatId, repoPath);
      if (!targetRepo) {
        return { ok: false, text: '还没选代码目录，先发 /repo 选一个' };
      }
      const diffData = await collectRepoDiff(targetRepo, {
        ...(execGit ? { execGit } : {}),
        baseRef,
      });
      let undoId = '';
      if (!diffData.summary.isEmpty) {
        const rec = safeUndo.registerUndoTarget({
          mode: 'patch_snapshot',
          repoPath: targetRepo,
          branch: diffData.branch,
          patchText: diffData.rawDiff,
          summaryHeadline: diffData.summary.headline,
        });
        undoId = rec.undoId;
      }
      return {
        ok: true,
        diff: diffData,
        undoId,
        card: buildDiffAndUndoCard({
          summary: diffData.summary,
          branch: diffData.branch,
          undoId,
          undoState: 'ready',
          undoMode: 'patch_snapshot',
          chatId,
          intent,
        }),
      };
    },

    async '/sessions'({ chatId, chatType = 'p2p' }) {
      if (chatType === 'group') {
        return {
          ok: false,
          text: '为保护电脑上的私人对话与工作目录隐私，本机历史会话请在私聊中查看和接管。',
        };
      }
      const sessions = refreshSessionList();
      return {
        ok: true,
        sessions,
        card: buildSessionResumeCard({ sessions, chatId }),
      };
    },

    async '/resume'({ chatId, chatType = 'p2p' }) {
      if (chatType === 'group') {
        return {
          ok: false,
          text: '为保护电脑上的私人对话与工作目录隐私，本机历史会话请在私聊中查看和接管。',
        };
      }
      const sessions = refreshSessionList();
      return {
        ok: true,
        sessions,
        card: buildSessionResumeCard({ sessions, chatId }),
      };
    },

    async '/compact'({ chatId, keepRecentRounds = 2, harnessId = '', modelId = '' }) {
      const result = compactChatContext({
        ledger,
        chatId,
        keepRecentRounds,
        harnessId,
        modelId,
        windowTokens: defaultWindowTokens,
      });
      return {
        ok: result.ok,
        result,
        card: buildCompactResultCard(result),
      };
    },
  };

  function guardOperator(act) {
    if (act?.operatorOpenId && !isUserAllowed(act.operatorOpenId)) {
      return {
        toast: { type: 'warning', content: '你不在允许操作的成员名单中' },
      };
    }
    return null;
  }

  const cardActions = {
    async switch_repo(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      if (act?.chatType === 'group') {
        return { toast: { type: 'warning', content: '为保护电脑目录隐私，切换代码目录请在私聊卡片中操作' } };
      }
      const chatId = act?.chatId || act?.value?.chatId || '';
      const repoId = act?.value?.repoId || act?.value?.repoPath || act?.value?.path || act?.option || '';
      const switched = switchChatRepo({
        chatId,
        repoIdOrPath: repoId,
        store,
        ledger,
        workspacesFile,
        discoveredRepos: cachedRepos,
      });
      if (!switched.ok) {
        return { toast: { type: 'warning', content: switched.error } };
      }
      store?.setChatSession?.(chatId, { repoFollowsGlobal: false });
      const discovered = await refreshRepoList(switched.repo.path);
      return {
        toast: { type: 'success', content: switched.message },
        card: {
          type: 'raw',
          data: buildRepoSelectorCard({
            repos: discovered.repos,
            activeRepoPath: switched.repo.path,
            chatId,
            statusNotice: switched.message,
          }),
        },
      };
    },

    async refresh_repos(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      if (act?.chatType === 'group') {
        return { toast: { type: 'warning', content: '为保护电脑目录隐私，扫描代码目录请在私聊卡片中操作' } };
      }
      const chatId = act?.chatId || act?.value?.chatId || '';
      const currentRepo = resolveEffectiveCurrentRepo(chatId);
      const discovered = await refreshRepoList(currentRepo);
      return {
        toast: { type: 'info', content: `已重新扫描，找到 ${discovered.repos.length} 个代码目录` },
        card: {
          type: 'raw',
          data: buildRepoSelectorCard({
            repos: discovered.repos,
            activeRepoPath: currentRepo,
            chatId,
          }),
        },
      };
    },

    async request_undo_diff(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      const chatId = act?.chatId || act?.value?.chatId || '';
      const undoId = act?.value?.undoId || '';
      const res = safeUndo.requestUndo(undoId);
      if (!res.ok) {
        return { toast: { type: 'warning', content: res.message } };
      }
      const rec = res.record;
      const summary = parseAndFormatMobileDiff(rec.patchText);
      const effectiveSummary = summary.isEmpty
        ? { ...summary, headline: rec.summaryHeadline, isEmpty: false, totalFiles: 1 }
        : summary;
      return {
        toast: { type: 'warning', content: '再点一次「确认撤回」才会生效' },
        card: {
          type: 'raw',
          data: buildDiffAndUndoCard({
            summary: effectiveSummary,
            branch: rec.branch,
            undoId: rec.undoId,
            undoState: res.status,
            undoMode: rec.mode,
            chatId,
          }),
        },
      };
    },

    async cancel_undo_diff(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      const chatId = act?.chatId || act?.value?.chatId || '';
      const undoId = act?.value?.undoId || '';
      const res = safeUndo.cancelUndo(undoId);
      if (!res.ok) {
        return { toast: { type: 'warning', content: res.message } };
      }
      const rec = res.record;
      const summary = parseAndFormatMobileDiff(rec.patchText);
      const effectiveSummary = summary.isEmpty
        ? { ...summary, headline: rec.summaryHeadline, isEmpty: false, totalFiles: 1 }
        : summary;
      return {
        toast: { type: 'info', content: res.message },
        card: {
          type: 'raw',
          data: buildDiffAndUndoCard({
            summary: effectiveSummary,
            branch: rec.branch,
            undoId: rec.undoId,
            undoState: res.status,
            undoMode: rec.mode,
            statusNotice: res.message,
            chatId,
          }),
        },
      };
    },

    async confirm_undo_diff(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      const chatId = act?.chatId || act?.value?.chatId || '';
      const undoId = act?.value?.undoId || '';
      const res = await safeUndo.confirmUndo(undoId);
      const rec = res.record || safeUndo.getRecord(undoId);
      const parsedConflict = rec?.patchText ? parseAndFormatMobileDiff(rec.patchText) : null;
      const conflictSummary =
        parsedConflict && !parsedConflict.isEmpty
          ? parsedConflict
          : {
              headline: rec?.summaryHeadline || '本次代码改动',
              totalFiles: 1,
              shownFiles: 0,
              filteredLockfiles: [],
              totalAdditions: 0,
              totalDeletions: 0,
              files: [],
              isEmpty: false,
              truncated: false,
            };
      if (!res.ok) {
        return {
          toast: { type: 'warning', content: res.message },
          ...(rec
            ? {
                card: {
                  type: 'raw',
                  data: buildDiffAndUndoCard({
                    summary: conflictSummary,
                    branch: rec.branch,
                    undoId: rec.undoId,
                    undoState: rec.status,
                    undoMode: rec.mode,
                    statusNotice: res.message,
                    chatId,
                  }),
                },
              }
            : {}),
        };
      }
      return {
        toast: { type: 'success', content: res.message },
        card: {
          type: 'raw',
          data: buildDiffAndUndoCard({
            summary: {
              headline: rec?.summaryHeadline || '本次代码改动',
              totalFiles: 1,
              shownFiles: 0,
              filteredLockfiles: [],
              totalAdditions: 0,
              totalDeletions: 0,
              files: [],
              isEmpty: false,
              truncated: false,
            },
            branch: rec?.branch || '',
            undoId: rec?.undoId || undoId,
            undoState: 'undone',
            undoMode: rec?.mode || 'worktree',
            statusNotice: res.message,
            chatId,
          }),
        },
      };
    },

    async resume_native_session(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      if (act?.chatType === 'group') {
        return { toast: { type: 'warning', content: '为保护本机私人会话隐私，请在私聊中使用接续历史对话' } };
      }
      const chatId = act?.chatId || act?.value?.chatId || '';
      const sessionRef = act?.value?.sessionRef || act?.value?.sessionId || act?.option || '';
      if (cachedSessions.length === 0) refreshSessionList();
      const target = cachedSessions.find((s) => s.id === sessionRef);
      if (!target) {
        return { toast: { type: 'warning', content: '这条对话记录找不到了，发 /sessions 刷新一下' } };
      }
      const resumed = resumeNativeSessionToChat({ chatId, session: target, store, ledger });
      if (!resumed.ok) {
        return { toast: { type: 'warning', content: resumed.error } };
      }
      return {
        toast: { type: 'success', content: resumed.message },
        card: {
          type: 'raw',
          data: buildSessionResumeCard({
            sessions: cachedSessions,
            chatId,
            statusNotice: resumed.message,
          }),
        },
      };
    },

    async compact_context(act) {
      const denied = guardOperator(act);
      if (denied) return denied;
      const chatId = act?.chatId || act?.value?.chatId || '';
      const result = compactChatContext({
        ledger,
        chatId,
        windowTokens: defaultWindowTokens,
      });
      return {
        toast: { type: result.ok ? 'success' : 'warning', content: result.message || result.error || '压缩完成' },
        card: {
          type: 'raw',
          data: buildCompactResultCard(result),
        },
      };
    },
  };

  const hooks = {
    onBeforePrompt({ chatId, userText = '', harnessId = '', modelId = '', windowTokens = defaultWindowTokens }) {
      const budget = measurePromptBudget({
        ledger,
        chatId,
        pendingUserText: userText,
        harnessId,
        modelId,
        windowTokens,
        thresholdRatio: compactThresholdRatio,
      });
      return {
        budget,
        compactHintElements: buildCompactHintElements(budget, { chatId }),
      };
    },

    registerFixWorktreeUndo({ repoPath, worktreePath, branch, rawDiff = '', bugId = '', chatId = '' }) {
      let summary = parseAndFormatMobileDiff(rawDiff);
      if (summary.isEmpty && (worktreePath || branch)) {
        summary = {
          ...summary,
          headline: bugId ? `问题 ${bugId} 的独立目录代码修改` : '独立目录代码修改',
          isEmpty: false,
        };
      }
      const rec = safeUndo.registerUndoTarget({
        mode: 'worktree',
        repoPath,
        worktreePath,
        branch,
        patchText: rawDiff,
        summaryHeadline: summary.headline,
        bugId,
      });
      return {
        undoId: rec.undoId,
        summary,
        card: buildDiffAndUndoCard({
          summary,
          branch,
          undoId: rec.undoId,
          undoState: 'ready',
          undoMode: 'worktree',
          chatId,
        }),
      };
    },
  };

  return {
    commands,
    cardActions,
    hooks,
    undoManager: safeUndo,
  };
}
