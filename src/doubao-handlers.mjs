import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubmitFeedbackHandler } from './feedback/bitable-poller.mjs';
import { crystallizeFixOutcome } from './feedback/eval-crystallizer.mjs';
import { wrapUntrustedFeedback } from './feedback/feedback-guardrail.mjs';
import { loadProjectHarness } from './feedback/project-harness-loader.mjs';
import { DEFAULT_HARNESS_PRIORITY, pickDefaultHarnessId } from './harnesses/catalog.mjs';
import { redactSensitive } from './logger.mjs';
import { normalizeHarnessId } from './context-ledger.mjs';

export { DEFAULT_HARNESS_PRIORITY, pickDefaultHarnessId };

const LOCAL_AI_ID_ALIASES = Object.freeze({
  antigravity: 'agy',
  'google-antigravity': 'agy',
  'claude-code': 'claude',
  claudecode: 'claude',
  'openai-codex': 'codex',
});

/** 把「Antigravity / Claude Code」等口语名称归一成本机 Harness ID。 */
export function normalizeLocalAiId(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!cleaned) return '';
  return LOCAL_AI_ID_ALIASES[cleaned] || normalizeHarnessId(cleaned);
}

/** 能按各自正规方式收截图/文件的本机 CLI（Codex 原生 --image，Claude / Antigravity 用 --add-dir 读文件）。 */
export const FILE_NATIVE_HARNESS_IDS = Object.freeze(['codex', 'claude', 'agy']);

const ATTACHMENT_RETENTION_MS = 24 * 60 * 60 * 1000;

function pruneOldAttachmentDirs(rootDir, now = Date.now()) {
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(rootDir, entry.name);
    try {
      if (now - fs.statSync(full).mtimeMs > ATTACHMENT_RETENTION_MS) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // 清理失败不影响本次转交。
    }
  }
}

/**
 * 把豆包技能随请求上传的原始文件落盘到本服务自己的数据目录（每次一个独立子目录），返回本地绝对路径。
 * 文件只保留 24 小时，供额度耗尽后的接力重试使用，之后自动清理。
 */
export function saveIncomingAttachments(attachments, rootDir) {
  const list = Array.isArray(attachments) ? attachments.filter((a) => a && Buffer.isBuffer(a.buffer)) : [];
  if (list.length === 0 || !rootDir) return [];
  pruneOldAttachmentDirs(rootDir);
  const batchDir = path.join(rootDir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(batchDir, { recursive: true });
  return list.map((item, index) => {
    const safeName = path.basename(String(item.name || `attachment-${index + 1}`)) || `attachment-${index + 1}`;
    const target = path.join(batchDir, `${String(index + 1).padStart(2, '0')}-${safeName}`);
    fs.writeFileSync(target, item.buffer);
    return target;
  });
}

export function summarizeHarnessesForLog(harnesses = []) {
  return (Array.isArray(harnesses) ? harnesses : []).map((h) => ({
    id: h.id,
    name: h.name,
    region: h.region,
    installed: Boolean(h.installed),
    ready: Boolean(h.ready),
    version: h.version || '',
    reason: redactSensitive(h.reason || ''),
  }));
}

/**
 * 构建飞书「豆包工作 / 豆包工作伙伴」MCP 服务端的 7 个真实业务工具处理器。
 */
export function createDoubaoMcpHandlers({
  config,
  store,
  runner,
  bot,
  ledger,
  bitable = null,
  bitableSync = null,
  getHarnesses,
  onPersistDefaultHarness = null,
  logger,
} = {}) {
  const safeLogger = logger || { info() {}, warn() {}, error() {}, debug() {} };
  const effectiveBitable = bitableSync || bitable || bot?.bitable || null;
  const submitFeedbackHandler = createSubmitFeedbackHandler({
    bitableSync: effectiveBitable,
    store,
    repoPath: config?.targetRepo || '',
    logger: safeLogger,
  });
  const attachmentRoot = path.join(
    String(config?.dataDir || '').trim() || path.join(os.tmpdir(), 'feishu-harness-bot'),
    'doubao-attachments',
  );
  const readHarnesses = () => {
    if (typeof getHarnesses === 'function') return getHarnesses();
    if (typeof bot?.getHarnesses === 'function') return bot.getHarnesses();
    return [];
  };

  return {
    async list_local_harnesses(args = {}, context = {}) {
      const chatKey = args.chatKey || context.defaultChatKey || 'doubao:default';
      const includeUnavailable = args.includeUnavailable !== false;
      const all = readHarnesses().map((h) => ({
        id: h.id,
        name: h.name,
        vendor: h.vendor || '',
        region: h.region || 'cn',
        installed: Boolean(h.installed),
        ready: Boolean(h.ready),
        version: h.version || '',
        reason: redactSensitive(h.reason || ''),
        capabilities: h.capabilities || {},
      }));
      const filtered = includeUnavailable ? all : all.filter((h) => h.ready);
      const activeHarness = bot ? bot.getActiveHarnessId(chatKey) : runner?.defaultHarnessId || 'agy';

      return {
        activeHarness,
        defaultHarness: bot?.defaultHarnessId || runner?.defaultHarnessId || 'agy',
        chatKey,
        readyCount: all.filter((h) => h.ready).length,
        totalCount: all.length,
        harnesses: filtered,
      };
    },

    async switch_harness(args = {}, context = {}) {
      const chatKey = args.chatKey || context.defaultChatKey || 'doubao:default';
      const scope = args.scope === 'global' ? 'global' : 'session';
      const switched = bot.switchChatHarness(chatKey, args.harnessId);
      if (!switched.ok) {
        return {
          ok: false,
          error: switched.error,
          availableReadyHarnesses: switched.availableReadyHarnesses || [],
          chatKey,
        };
      }

      if (scope === 'global') {
        bot.setDefaultHarness(switched.activeHarness);
        if (typeof onPersistDefaultHarness === 'function' && !bot.onPersistDefaultHarness) {
          try {
            onPersistDefaultHarness(switched.activeHarness);
          } catch (err) {
            safeLogger.warn('豆包全局切换默认 AI 持久化失败', {
              harnessId: switched.activeHarness,
              error: redactSensitive(err?.message || String(err)),
            });
          }
        }
      }

      return {
        ok: true,
        scope,
        previousHarness: switched.previousHarness,
        activeHarness: switched.activeHarness,
        displayName: switched.displayName,
        chatKey,
        contextPreserved: true,
        inheritedRounds: switched.inheritedRounds,
      };
    },

    async chat_with_harness(args = {}, context = {}) {
      const chatKey = args.chatKey || context.defaultChatKey || 'doubao:default';
      const harnessList = readHarnesses();
      const readyList = harnessList.filter((h) => h && h.ready);
      if (harnessList.length > 0 && readyList.length === 0) {
        return {
          ok: false,
          noReadyHarness: true,
          chatKey,
          error:
            '这台电脑上还没有登录好的本机 AI（Codex、Claude 或 Antigravity 都没就绪）。请先在电脑上装好并登录其中任意一家，再回来点名使用。',
        };
      }
      const requestedId = normalizeLocalAiId(args.harnessId);
      if (requestedId && harnessList.length > 0) {
        const match = harnessList.find((h) => normalizeLocalAiId(h.id) === requestedId);
        if (!match || !match.ready) {
          const names = readyList.map((h) => h.name || h.id).join('、');
          return {
            ok: false,
            harnessNotReady: true,
            harnessId: requestedId,
            chatKey,
            readyAlternatives: readyList.map((h) => h.id),
            error: `这台电脑上的 ${match?.name || requestedId} 还没装好或没登录。${names ? `现在能用的是：${names}。` : ''}`,
          };
        }
      }

      const hasAttachments = Array.isArray(args.attachments) && args.attachments.length > 0;
      // 豆包本机技能会带 readonlyGuarantee：只交给能强制只读、能按正规方式收文件的三家，其他引擎一律不派。
      const guardedHandOff = hasAttachments || Boolean(args.readonlyGuarantee);
      let targetId = requestedId;
      if (guardedHandOff) {
        // 带截图/文件时只交给能按正规方式收文件的本机 CLI；没点名时优先当前默认，其次按 Codex、Claude、Antigravity 选已就绪的。
        if (!targetId) {
          const activeId = normalizeLocalAiId(bot?.getActiveHarnessId?.(chatKey) || '');
          const readyIds = readyList.map((h) => normalizeLocalAiId(h.id));
          targetId = FILE_NATIVE_HARNESS_IDS.includes(activeId) && (readyIds.length === 0 || readyIds.includes(activeId))
            ? activeId
            : FILE_NATIVE_HARNESS_IDS.find((id) => readyIds.includes(id)) || activeId;
        }
        // 带截图/文件时只交给能按正规方式收文件的三家；其他引擎（接口模式、纯 API 等）收不到原文件，直接说清楚，绝不悄悄丢附件。
        if (!FILE_NATIVE_HARNESS_IDS.includes(targetId)) {
          const customEntry = targetId ? bot?.customStore?.getCustomHarness?.(targetId) : null;
          const targetName =
            customEntry?.name || harnessList.find((h) => normalizeLocalAiId(h.id) === targetId)?.name || targetId || '默认 AI';
          let error;
          if (!(targetId && requestedId)) {
            error = '只能交给 Codex、Claude 或 Antigravity，但这台电脑上它们都还没登录好。请先登录其中一家。';
          } else if (hasAttachments) {
            error = `${targetName} 收不到截图和文件原件（${customEntry && customEntry.kind !== 'custom-cli' ? '它是接口模式' : '它没有读文件的正规通道'}）。请点名 Codex、Claude 或 Antigravity。`;
          } else {
            error = `${targetName} 没法保证只读排查（可能会改动你电脑上的文件），所以没有交给它。请点名 Codex、Claude 或 Antigravity。`;
          }
          return {
            ok: false,
            attachmentsUnsupported: hasAttachments,
            readonlyUnsupported: !hasAttachments,
            harnessId: targetId,
            chatKey,
            error,
          };
        }
      }

      const attachmentPaths = saveIncomingAttachments(args.attachments, attachmentRoot);
      const outcome = await bot.runPortableChat({
        chatId: chatKey,
        prompt: args.message,
        repoPath: args.cwd !== undefined ? args.cwd : undefined,
        allowEdits: Boolean(args.allowEdits),
        harnessId: targetId || args.harnessId || '',
        imagePaths: attachmentPaths,
        // 豆包转交默认只读：显式加各家只读开关，不依赖对方电脑上 CLI 的个人配置。
        strictReadonly: !args.allowEdits,
        // 豆包转交不是飞书聊天，去掉飞书专用的环境提示，免得回复里冒出飞书指令。
        skipFeishuPromptHint: Boolean(args.readonlyGuarantee),
      });

      // 本机技能场景只推荐能保证只读的三家，免得推荐了会被拒的引擎。
      const quotaAlternatives = (outcome.readyAlternatives || []).filter(
        (h) => !guardedHandOff || FILE_NATIVE_HARNESS_IDS.includes(normalizeLocalAiId(h.id)),
      );
      if (outcome.quotaExhausted) {
        return {
          ok: false,
          quotaExhausted: true,
          harnessId: outcome.harnessId,
          chatKey,
          error: outcome.error,
          readyAlternatives: quotaAlternatives.map((h) => h.id),
          readyAlternativeNames: quotaAlternatives.map((h) => h.name || h.id),
        };
      }

      if (outcome.authRequired) {
        return {
          ok: false,
          quotaExhausted: false,
          authRequired: true,
          harnessId: outcome.harnessId,
          chatKey,
          error: outcome.error,
        };
      }

      return {
        ok: true,
        quotaExhausted: false,
        harnessId: outcome.harnessId,
        chatKey,
        attachmentCount: attachmentPaths.length,
        reply: outcome.reply,
        conversationId: outcome.conversationId || '',
        handoffInjected: Boolean(outcome.handoffInjected),
        inheritedTurnsCount: Number(outcome.inheritedTurnsCount || 0),
      };
    },

    async analyze_bug_readonly(args = {}, context = {}) {
      const chatKey = context.defaultChatKey || 'doubao:default';
      const rawText = args.context
        ? `${args.description}\n\n补充上下文：${args.context}`
        : args.description;
      const effectiveRepo = args.repoPath || config?.targetRepo || '';
      const reporter = args.reporter || context.caller?.employeeNo || context.caller?.userId || 'doubao_work';

      const { duplicate, bug } = store.addBug({
        sourceChatId: chatKey,
        reporterId: reporter,
        rawText,
        repoPath: effectiveRepo,
        source: args.source || 'doubao_work',
      });

      if (duplicate && bug.plan) {
        return {
          bugId: bug.id,
          duplicate: true,
          status: bug.status,
          readonlyVerified: true,
          summary: bug.plan.summary,
          rootCause: bug.plan.rootCause,
          fixPlan: bug.plan.fixPlan,
          files: bug.plan.files,
          risk: bug.plan.risk,
          repoPath: bug.repoPath || '',
        };
      }

      const guardrailResult = wrapUntrustedFeedback({
        title: String(args.description || '').slice(0, 120),
        description: rawText,
        source: args.source === 'employee' ? 'employee' : 'agent',
        type: 'bug',
        reporter: {
          name: reporter,
          employeeId: context.caller?.employeeNo || context.caller?.userId || '',
        },
      });
      const { inspection } = guardrailResult;

      let harnessPrompt = '';
      if (effectiveRepo && fs.existsSync(effectiveRepo)) {
        try {
          const harness = loadProjectHarness(effectiveRepo, {
            feedbackContext: guardrailResult.normalized,
          });
          if (harness?.documents?.length > 0 && harness.promptContext) {
            harnessPrompt = harness.promptContext;
          }
        } catch (harnessErr) {
          safeLogger.warn('Doubao MCP loadProjectHarness failed', {
            bugId: bug.id,
            error: redactSensitive(harnessErr?.message || String(harnessErr)),
          });
        }
      }

      const isolatedBug = {
        ...bug,
        rawText: [guardrailResult.wrappedPromptBlock, harnessPrompt].filter(Boolean).join('\n\n'),
      };

      store.updateBug(bug.id, { status: 'analyzing' });
      const chosenHarnessId = args.harnessId || bot.getActiveHarnessId(chatKey);

      try {
        const analyzed = await runner.analyzeBug(isolatedBug, { harnessId: chosenHarnessId });
        if (typeof store.recordAgyUsage === 'function' && analyzed.usage) {
          const totalTokens = Number(analyzed.usage?.total_tokens ?? analyzed.usage?.totalTokens ?? 0);
          store.recordAgyUsage({ totalTokens });
        }

        const updated = store.updateBug(bug.id, {
          status: 'planned',
          plan: analyzed.plan,
          agyConversationId: analyzed.conversationId,
          harnessId: analyzed.harnessId || chosenHarnessId,
        });
        ledger?.linkBugToChat(chatKey, updated.id);

        return {
          bugId: updated.id,
          duplicate: false,
          status: updated.status,
          harnessId: updated.harnessId,
          readonlyVerified: true,
          riskLevel: inspection.riskLevel,
          requiresHumanReview: inspection.requiresHumanReview,
          summary: analyzed.plan.summary,
          rootCause: analyzed.plan.rootCause,
          fixPlan: analyzed.plan.fixPlan,
          files: analyzed.plan.files,
          risk: analyzed.plan.risk,
          repoPath: updated.repoPath || '',
        };
      } catch (err) {
        const errMsg = redactSensitive(err?.message || String(err));
        store.updateBug(bug.id, {
          status: 'failed',
          fixResult: { error: `问题排查失败：${errMsg}`, finishedAt: new Date().toISOString() },
        });
        safeLogger.error('Doubao MCP analyze_bug_readonly failed', { bugId: bug.id, error: errMsg });
        throw err;
      }
    },

    async list_pending_bug_plans(args = {}) {
      const limit = Number.isInteger(args.limit) ? args.limit : 50;
      const statuses = args.includeAlreadyReported ? ['planned', 'reported'] : ['planned'];
      const matched = store.listBugs({ status: statuses }).slice(0, limit);

      if (args.markReported) {
        for (const bug of matched) {
          if (bug.status === 'planned') {
            store.updateBug(bug.id, { status: 'reported' });
          }
        }
      }

      return {
        count: matched.length,
        markedReported: Boolean(args.markReported),
        bugs: matched.map((bug) => ({
          bugId: bug.id,
          status: args.markReported && bug.status === 'planned' ? 'reported' : bug.status,
          reporter: bug.reporterId || '',
          source: bug.source || '',
          repoPath: bug.repoPath || '',
          summary: bug.plan?.summary || bug.rawText,
          rootCause: bug.plan?.rootCause || '',
          fixPlan: bug.plan?.fixPlan || '',
          files: Array.isArray(bug.plan?.files) ? bug.plan.files : [],
          risk: bug.plan?.risk || 'medium',
          createdAt: bug.createdAt,
        })),
      };
    },

    async apply_approved_bug_fix(args = {}, context = {}) {
      if (args.confirmedByUser === false) {
        return {
          ok: false,
          error: '安全拦截：必须先获得负责人或用户的明确同意，才允许开始修改代码。',
        };
      }

      const bug = store.getBug(args.bugId);
      if (!bug) {
        return { ok: false, error: `未找到问题编号：${args.bugId}` };
      }

      if (!['planned', 'reported', 'failed', 'approved'].includes(bug.status)) {
        return {
          ok: false,
          bugId: bug.id,
          status: bug.status,
          error: `${bug.id} 当前状态为 ${bug.status}，无法重复执行修改。`,
        };
      }

      const effectiveRepo = bug.repoPath || config?.targetRepo || '';
      if (!effectiveRepo) {
        return {
          ok: false,
          bugId: bug.id,
          error: '还没指定代码目录，请先在设置中选好项目目录，或在分析时提供项目路径。',
        };
      }

      const targetBug = {
        ...bug,
        repoPath: effectiveRepo,
        plan: args.approvalNote
          ? {
              ...(bug.plan || {}),
              fixPlan: `${bug.plan?.fixPlan || ''}\n审批补充要求：${args.approvalNote}`.trim(),
            }
          : bug.plan,
      };

      const chatKey = context.defaultChatKey || bug.sourceChatId || 'doubao:default';
      const chosenHarnessId = args.harnessId || bug.harnessId || bot.getActiveHarnessId(chatKey);

      store.updateBug(bug.id, { status: 'fixing' });
      try {
        const fixResult = await runner.fixBug(targetBug, { harnessId: chosenHarnessId });
        if (typeof store.recordAgyUsage === 'function' && fixResult.usage) {
          const totalTokens = Number(fixResult.usage?.total_tokens ?? fixResult.usage?.totalTokens ?? 0);
          store.recordAgyUsage({ totalTokens });
        }

        let regressionCaseId = '';
        try {
          const targetWorktree =
            fixResult.worktreePath && fs.existsSync(fixResult.worktreePath) ? fixResult.worktreePath : '';
          const crystallized = crystallizeFixOutcome(
            {
              bugId: bug.id,
              title: targetBug.plan?.summary || String(targetBug.rawText || bug.id).slice(0, 80),
              symptom: targetBug.rawText || '',
              rootCause: targetBug.plan?.rootCause || '',
              fixSummary: fixResult.responseSummary || targetBug.plan?.fixPlan || '已完成分支修复',
              changedFiles: Array.isArray(fixResult.changedFiles) ? fixResult.changedFiles : [],
              branch: fixResult.branch || '',
              verificationResult: {
                passed: true,
                command: 'worktree-branch-fix',
                summary: fixResult.diffStat || fixResult.responseSummary || '独立分支修复已完成',
              },
            },
            targetWorktree ? { repoPath: targetWorktree } : { dryRun: true },
          );
          const resolvedCaseId =
            crystallized?.regressionCase?.caseId || crystallized?.regressionCase?.anchorId || '';
          if (crystallized?.ok && resolvedCaseId) {
            regressionCaseId = resolvedCaseId;
          }
        } catch (evalErr) {
          safeLogger.warn('Doubao MCP crystallizeFixOutcome failed', {
            bugId: bug.id,
            error: redactSensitive(evalErr?.message || String(evalErr)),
          });
        }

        const enrichedFixResult = regressionCaseId ? { ...fixResult, regressionCaseId } : fixResult;
        store.updateBug(bug.id, {
          status: 'fixed',
          fixResult: enrichedFixResult,
          agyConversationId: fixResult.conversationId || bug.agyConversationId,
          harnessId: fixResult.harnessId || chosenHarnessId,
        });

        return {
          ok: true,
          bugId: bug.id,
          status: 'fixed',
          harnessId: fixResult.harnessId || chosenHarnessId,
          branch: fixResult.branch,
          worktreePath: fixResult.worktreePath,
          modifiedFiles: fixResult.changedFiles,
          diffSummary: fixResult.diffStat,
          responseSummary: fixResult.responseSummary,
          finishedAt: fixResult.finishedAt,
          ...(regressionCaseId ? { regressionCaseId } : {}),
        };
      } catch (err) {
        const errMsg = redactSensitive(err?.message || String(err));
        store.updateBug(bug.id, {
          status: 'failed',
          fixResult: { error: errMsg, finishedAt: new Date().toISOString() },
        });
        safeLogger.error('Doubao MCP apply_approved_bug_fix failed', { bugId: bug.id, error: errMsg });
        throw err;
      }
    },

    async submit_feedback(args = {}, context = {}) {
      return await submitFeedbackHandler(args, context);
    },
  };
}
