import os from 'node:os';
import { createNoopLogger, redactSensitive } from '../logger.mjs';
import { wrapUntrustedFeedback } from './feedback-guardrail.mjs';
import { loadProjectHarness } from './project-harness-loader.mjs';

export const FEEDBACK_BITABLE_FIELDS = Object.freeze({
  bugId: 'Bug 编号',
  title: '标题',
  description: '问题描述',
  status: '状态',
  reporter: '反馈人',
  reporterRole: '员工角色',
  department: '所属部门',
  module: '所属模块',
  pageRoute: '页面位置',
  screenshots: '截图引用',
  source: '反馈来源',
  feedbackType: '反馈类型',
  severity: '严重程度',
  riskLevel: '注入风险',
  rootCause: '根因摘要',
  fixPlan: '修改方案',
  files: '涉及文件',
  branch: '修复分支',
  regressionCaseId: '验收用例编号',
  claimedBy: '处理节点',
  updatedAt: '更新时间',
});

export const FEEDBACK_POLL_STATUSES = Object.freeze({
  confirmedReady: '已确认待修',
  pendingAnalysis: '待分析',
  claimed: '已认领分析中',
  needsReview: '待人工复核',
  analyzed: '已出方案待确认',
  fixing: '修复中',
  fixed: '已修复待验收',
  failed: '处理失败',
});

export const SUBMIT_FEEDBACK_TOOL_DEFINITION = Object.freeze({
  name: 'submit_feedback',
  description:
    '接收飞书群或豆包工作伙伴整理后的员工反馈，执行防提示词注入检查与去重，写入多维表格并按风险等级标记状态（普通反馈默认进入「已确认待修」，高风险注入反馈自动降级为「待人工复核」）。',
  inputSchema: {
    type: 'object',
    required: ['title', 'description'],
    properties: {
      title: {
        type: 'string',
        description: '反馈简短标题，概括现象与涉及页面。',
      },
      description: {
        type: 'string',
        description: '完整问题描述、复现步骤或改进建议正文。',
      },
      type: {
        type: 'string',
        enum: ['bug', 'improvement'],
        description: '反馈类型：bug（功能缺陷）或 improvement（体验建议），默认 bug。',
      },
      source: {
        type: 'string',
        enum: ['employee', 'agent'],
        description: '反馈来源：employee（员工原话）或 agent（上游助手整理），默认 employee。',
      },
      reporterName: {
        type: 'string',
        description: '反馈人姓名。',
      },
      reporterRole: {
        type: 'string',
        description: '反馈人业务角色（例如 HRBP、薪资专员、部门主管）。',
      },
      department: {
        type: 'string',
        description: '反馈人所属部门。',
      },
      module: {
        type: 'string',
        description: '涉及的业务模块名称（例如 薪酬核算、考勤排班）。',
      },
      pageName: {
        type: 'string',
        description: '页面中文名称。',
      },
      pageRoute: {
        type: 'string',
        description: '页面路由或地址路径。',
      },
      action: {
        type: 'string',
        description: '触发该问题时的具体操作动作。',
      },
      screenshots: {
        type: 'array',
        items: { type: 'string' },
        description: '截图链接、文件令牌或本地路径列表。',
      },
      severity: {
        type: 'string',
        enum: ['P0', 'P1', 'P2', 'P3'],
        description: '严重程度，默认 P2。',
      },
      status: {
        type: 'string',
        description: '初始写入多维表格的状态，默认「已确认待修」。',
      },
      dedupeKey: {
        type: 'string',
        description: '可选外部去重键，避免同条群聊反馈被重复落表。',
      },
    },
    additionalProperties: false,
  },
});

function extractTextCell(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => extractTextCell(item))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text.trim();
    if (typeof value.name === 'string') return value.name.trim();
    if (typeof value.label === 'string') return value.label.trim();
    if (Array.isArray(value.value)) return extractTextCell(value.value);
    if (typeof value.value === 'string' || typeof value.value === 'number') return String(value.value);
  }
  return '';
}

function parseScreenshotsCell(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          return {
            id: item.file_token || item.id || '',
            name: item.name || '',
            url: item.url || item.tmp_url || '',
            localPath: item.localPath || '',
            caption: item.caption || '',
          };
        }
        return null;
      })
      .filter(Boolean);
  }
  const text = extractTextCell(value);
  if (!text) return [];
  return text
    .split(/[\n,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function buildFeedbackFromBitableRow(row, fieldMap) {
  const rawFields = row?.rawFields && typeof row.rawFields === 'object' ? row.rawFields : {};
  const title = row?.title || extractTextCell(rawFields[fieldMap.title]);
  const description = row?.description || extractTextCell(rawFields[fieldMap.description]);
  const reporterName = row?.reporter || extractTextCell(rawFields[fieldMap.reporter]);
  const reporterRole = extractTextCell(rawFields[fieldMap.reporterRole]);
  const department = extractTextCell(rawFields[fieldMap.department]);
  const moduleName = extractTextCell(rawFields[fieldMap.module]);
  const pageRoute = extractTextCell(rawFields[fieldMap.pageRoute]);
  const screenshots = parseScreenshotsCell(rawFields[fieldMap.screenshots]);
  const source = extractTextCell(rawFields[fieldMap.source]) || 'employee';
  const feedbackType = extractTextCell(rawFields[fieldMap.feedbackType]) || 'bug';
  const severity = row?.severity || extractTextCell(rawFields[fieldMap.severity]) || 'P2';

  return {
    bitableRecordId: String(row?.recordId || '').trim(),
    ticketId: extractTextCell(rawFields[fieldMap.bugId]),
    title,
    description,
    source,
    type: feedbackType,
    severity,
    reporter: {
      name: reporterName,
      role: reporterRole,
      department,
    },
    pageContext: {
      module: moduleName,
      route: pageRoute,
    },
    screenshots,
  };
}

function formatRiskSummary(inspection) {
  if (!inspection?.flagged) return '低风险';
  const reasons = inspection.findings.map((f) => `${f.category}(${f.field})`).slice(0, 4);
  const prefix = inspection.riskLevel === 'high' ? '高风险' : '中风险';
  return `${prefix}：${reasons.join(', ')}`;
}

export function createSubmitFeedbackHandler({
  bitableSync,
  store,
  repoPath = '',
  fieldMap,
  statuses,
  logger,
} = {}) {
  const mergedFields = { ...FEEDBACK_BITABLE_FIELDS, ...(fieldMap || {}) };
  const mergedStatuses = { ...FEEDBACK_POLL_STATUSES, ...(statuses || {}) };
  const safeLogger = logger || createNoopLogger();
  const dedupeCache = new Map();

  return async function submit_feedback(args = {}, context = {}) {
    const title = String(args.title || '').trim();
    const description = String(args.description || '').trim();
    if (!title || !description) {
      return {
        ok: false,
        error: 'title 和 description 为必填字段',
      };
    }

    const dedupeKey = String(args.dedupeKey || '').trim();
    if (dedupeKey && dedupeCache.has(dedupeKey)) {
      const cached = dedupeCache.get(dedupeKey);
      return {
        ...cached,
        duplicate: true,
      };
    }

    const guardrailResult = wrapUntrustedFeedback({
      title,
      description,
      source: args.source || 'employee',
      type: args.type || 'bug',
      severity: args.severity || 'P2',
      reporter: {
        name: args.reporterName || context?.caller?.name || context?.caller?.employeeNo || '飞书反馈员工',
        role: args.reporterRole || '',
        department: args.department || '',
        employeeId: context?.caller?.employeeNo || context?.caller?.userId || '',
      },
      pageContext: {
        module: args.module || '',
        pageName: args.pageName || '',
        route: args.pageRoute || '',
        action: args.action || '',
      },
      screenshots: args.screenshots || [],
    });

    const { normalized, inspection } = guardrailResult;
    const requestedStatus = String(args.status || '').trim() || mergedStatuses.confirmedReady;
    const effectiveStatus = inspection.requiresHumanReview ? mergedStatuses.needsReview : requestedStatus;

    let bugId = '';
    let duplicate = false;
    let existingRecordId = '';

    const combinedText = `${normalized.title}\n${normalized.description}`.trim();
    if (store && typeof store.findSimilarBug === 'function') {
      const similar = store.findSimilarBug(combinedText, repoPath);
      if (similar?.bug) {
        duplicate = true;
        bugId = similar.bug.id;
        existingRecordId = similar.bug.bitableRecordId || '';
      }
    }

    let bitableSynced = false;
    let recordId = existingRecordId;

    if (!duplicate && bitableSync?.enabled && typeof bitableSync.upsertBugRecord === 'function') {
      const extraFields = {
        [mergedFields.reporterRole]: normalized.reporter.role,
        [mergedFields.department]: normalized.reporter.department,
        [mergedFields.module]: normalized.pageContext.module,
        [mergedFields.pageRoute]: normalized.pageContext.route,
        [mergedFields.screenshots]: normalized.screenshots
          .map((s) => s.url || s.localPath || s.id)
          .filter(Boolean)
          .join('\n'),
        [mergedFields.source]: normalized.source,
        [mergedFields.feedbackType]: normalized.type,
        [mergedFields.riskLevel]: formatRiskSummary(inspection),
      };

      const upsertResult = await bitableSync.upsertBugRecord({
        title: normalized.title,
        description: normalized.description,
        status: effectiveStatus,
        reporter: normalized.reporter.name,
        severity: normalized.severity || 'P2',
        extraFields,
      });

      if (upsertResult?.ok) {
        bitableSynced = true;
        recordId = upsertResult.recordId || '';
      } else {
        safeLogger.warn?.(`[feedback-submit] 写入多维表格失败: ${upsertResult?.error || 'unknown'}`);
      }
    }

    if (!duplicate && store && typeof store.addBug === 'function') {
      const added = store.addBug({
        sourceChatId: context?.defaultChatKey || 'doubao:feedback',
        reporterId: normalized.reporter.employeeId || normalized.reporter.name,
        rawText: combinedText,
        repoPath,
        bitableRecordId: recordId,
        source: normalized.source,
      });
      duplicate = Boolean(added.duplicate);
      bugId = added.bug?.id || '';
      if (!recordId && added.bug?.bitableRecordId) {
        recordId = added.bug.bitableRecordId;
      }
    }

    const result = {
      ok: true,
      duplicate,
      bugId,
      recordId,
      status: effectiveStatus,
      source: normalized.source,
      type: normalized.type,
      riskLevel: inspection.riskLevel,
      requiresHumanReview: inspection.requiresHumanReview,
      findings: inspection.findings,
      bitableSynced,
    };

    if (dedupeKey) {
      dedupeCache.set(dedupeKey, result);
    }

    return result;
  };
}

export function createBitableFeedbackPoller({
  bitableSync,
  store,
  repoPath = '',
  intervalMs = 30_000,
  readyStatus = [FEEDBACK_POLL_STATUSES.confirmedReady, FEEDBACK_POLL_STATUSES.pendingAnalysis],
  statuses,
  fieldMap,
  workerId = `local-${os.hostname()}`,
  loadHarness = true,
  harnessOptions = {},
  allowHighRiskAutoClaim = false,
  onFeedbackClaimed,
  onHighRiskFlagged,
  logger,
} = {}) {
  const safeLogger = logger || createNoopLogger();
  const mergedFields = { ...FEEDBACK_BITABLE_FIELDS, ...(fieldMap || {}) };
  const mergedStatuses = { ...FEEDBACK_POLL_STATUSES, ...(statuses || {}) };
  const effectiveReadyStatuses = Array.isArray(readyStatus)
    ? readyStatus.map((s) => String(s || '').trim()).filter(Boolean)
    : String(readyStatus || '').trim()
      ? [String(readyStatus).trim()]
      : [mergedStatuses.confirmedReady, mergedStatuses.pendingAnalysis];

  const claimedRecordIds = new Set();
  let timer = null;
  let polling = false;

  function findExistingBugForRecord(recordId) {
    if (!recordId || !store || typeof store.findBugByBitableRecordId !== 'function') {
      return null;
    }
    return store.findBugByBitableRecordId(recordId) || null;
  }

  function isRecordAlreadyClaimed(recordId) {
    if (!recordId) return true;
    if (claimedRecordIds.has(recordId)) return true;
    const existing = findExistingBugForRecord(recordId);
    if (existing && existing.status !== 'queued') {
      claimedRecordIds.add(recordId);
      return true;
    }
    return false;
  }

  async function safeUpdateBitable(recordId, fields) {
    if (!bitableSync?.enabled || typeof bitableSync.updateBugStatus !== 'function') {
      return { ok: false, skipped: true, recordId };
    }
    try {
      return await bitableSync.updateBugStatus(recordId, fields);
    } catch (err) {
      const summary = redactSensitive(String(err?.message || err));
      safeLogger.warn?.(`[bitable-poller] 回写多维表格失败 (${recordId}): ${summary}`);
      return { ok: false, error: summary, recordId };
    }
  }

  async function pollOnce() {
    if (polling) {
      return {
        ok: true,
        skipped: true,
        reason: 'poll_in_progress',
        fetched: 0,
        claimed: [],
        duplicates: [],
        flaggedForReview: [],
        errors: [],
      };
    }

    if (!bitableSync?.enabled || typeof bitableSync.fetchPendingBugs !== 'function') {
      return {
        ok: true,
        skipped: true,
        reason: 'bitable_disabled',
        fetched: 0,
        claimed: [],
        duplicates: [],
        flaggedForReview: [],
        errors: [],
      };
    }

    polling = true;
    const summary = {
      ok: true,
      skipped: false,
      fetched: 0,
      claimed: [],
      duplicates: [],
      flaggedForReview: [],
      errors: [],
    };

    try {
      const statusArg =
        effectiveReadyStatuses.length === 1 ? effectiveReadyStatuses[0] : effectiveReadyStatuses;
      const rows = await bitableSync.fetchPendingBugs({ statusValue: statusArg });
      const list = Array.isArray(rows) ? rows : [];
      summary.fetched = list.length;

      for (const row of list) {
        const recordId = String(row?.recordId || '').trim();
        if (!recordId) continue;

        if (isRecordAlreadyClaimed(recordId)) {
          summary.duplicates.push({ recordId, reason: 'already_claimed' });
          continue;
        }

        const feedback = buildFeedbackFromBitableRow(row, mergedFields);
        const guardrailResult = wrapUntrustedFeedback(feedback);
        const { normalized, inspection } = guardrailResult;

        if (inspection.requiresHumanReview && !allowHighRiskAutoClaim) {
          claimedRecordIds.add(recordId);
          await safeUpdateBitable(recordId, {
            status: mergedStatuses.needsReview,
            extraFields: {
              [mergedFields.riskLevel]: formatRiskSummary(inspection),
              [mergedFields.claimedBy]: workerId,
            },
          });

          const flaggedItem = {
            recordId,
            riskLevel: inspection.riskLevel,
            findings: inspection.findings,
            guardrailResult,
          };
          summary.flaggedForReview.push(flaggedItem);

          if (typeof onHighRiskFlagged === 'function') {
            try {
              await onHighRiskFlagged(flaggedItem);
            } catch (cbErr) {
              summary.errors.push({ recordId, error: redactSensitive(String(cbErr?.message || cbErr)) });
            }
          }
          continue;
        }

        const rawText = [normalized.title, normalized.description].filter(Boolean).join('\n');
        let bug = null;
        let isSemanticDuplicate = false;

        const queuedExisting = findExistingBugForRecord(recordId);
        if (queuedExisting && queuedExisting.status === 'queued') {
          bug = queuedExisting;
        } else if (store && typeof store.addBug === 'function') {
          const added = store.addBug({
            sourceChatId: 'bitable:poller',
            reporterId: normalized.reporter.name,
            rawText,
            repoPath,
            bitableRecordId: recordId,
            source: normalized.source,
          });
          bug = added.bug;
          isSemanticDuplicate = Boolean(added.duplicate);
        } else {
          bug = {
            id: normalized.ticketId || `FB-${recordId}`,
            bitableRecordId: recordId,
            rawText,
            repoPath,
            status: 'queued',
            source: normalized.source,
          };
        }

        claimedRecordIds.add(recordId);

        if (isSemanticDuplicate) {
          await safeUpdateBitable(recordId, {
            bugId: bug?.id,
            status: mergedStatuses.claimed,
            extraFields: {
              [mergedFields.claimedBy]: `${workerId} (关联已有单 ${bug?.id || ''})`.trim(),
            },
          });
          summary.duplicates.push({
            recordId,
            bugId: bug?.id || '',
            reason: 'semantic_duplicate',
          });
          continue;
        }

        if (store && typeof store.updateBug === 'function' && bug?.id) {
          store.updateBug(bug.id, { status: 'analyzing' });
        }

        await safeUpdateBitable(recordId, {
          bugId: bug?.id,
          status: mergedStatuses.claimed,
          extraFields: {
            [mergedFields.riskLevel]: formatRiskSummary(inspection),
            [mergedFields.claimedBy]: workerId,
          },
        });

        const harnessResult =
          loadHarness && repoPath
            ? loadProjectHarness(repoPath, {
                ...harnessOptions,
                feedbackContext: normalized,
              })
            : null;

        const claimedEnvelope = {
          recordId,
          bugId: bug?.id || '',
          bug,
          guardrailResult,
          harnessResult,
          combinedPrompt: [
            guardrailResult.wrappedPromptBlock,
            harnessResult?.promptContext || '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        };

        summary.claimed.push(claimedEnvelope);

        if (typeof onFeedbackClaimed === 'function') {
          try {
            await onFeedbackClaimed(claimedEnvelope);
          } catch (cbErr) {
            const errMsg = redactSensitive(String(cbErr?.message || cbErr));
            summary.errors.push({ recordId, bugId: bug?.id || '', error: errMsg });
            await reportProcessingFailed(recordId, { bugId: bug?.id, error: errMsg });
          }
        }
      }
    } catch (err) {
      summary.ok = false;
      summary.errors.push({ error: redactSensitive(String(err?.message || err)) });
    } finally {
      polling = false;
    }

    return summary;
  }

  async function reportAnalysisCompleted(recordId, payload = {}) {
    const bugId = payload.bugId || '';
    if (store && typeof store.updateBug === 'function' && bugId) {
      store.updateBug(bugId, {
        status: 'planned',
        plan: {
          summary: payload.summary || '',
          rootCause: payload.rootCause || '',
          fixPlan: payload.fixPlan || '',
          files: Array.isArray(payload.files) ? payload.files : [],
          risk: payload.risk || 'medium',
        },
      });
    }

    return safeUpdateBitable(recordId, {
      bugId: bugId || undefined,
      status: mergedStatuses.analyzed,
      rootCause: payload.rootCause,
      fixPlan: payload.fixPlan,
      files: payload.files,
    });
  }

  async function reportFixCompleted(recordId, payload = {}) {
    const bugId = payload.bugId || '';
    if (store && typeof store.updateBug === 'function' && bugId) {
      store.updateBug(bugId, {
        status: 'fixed',
        fixResult: {
          branch: payload.branch || '',
          files: Array.isArray(payload.files) ? payload.files : [],
          fixSummary: payload.fixSummary || '',
          regressionCaseId: payload.regressionCaseId || '',
        },
      });
    }

    const extraFields = {};
    if (payload.regressionCaseId) {
      extraFields[mergedFields.regressionCaseId] = payload.regressionCaseId;
    }

    return safeUpdateBitable(recordId, {
      bugId: bugId || undefined,
      status: mergedStatuses.fixed,
      branch: payload.branch,
      files: payload.files,
      fixPlan: payload.fixSummary,
      extraFields,
    });
  }

  async function reportProcessingFailed(recordId, payload = {}) {
    const bugId = payload.bugId || '';
    const safeError = redactSensitive(String(payload.error || '处理失败')).slice(0, 500);
    if (store && typeof store.updateBug === 'function' && bugId) {
      store.updateBug(bugId, { status: 'failed' });
    }

    return safeUpdateBitable(recordId, {
      bugId: bugId || undefined,
      status: mergedStatuses.failed,
      rootCause: safeError,
    });
  }

  function start({ immediate = false } = {}) {
    if (timer) return false;
    const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 500 ? Math.floor(intervalMs) : 30_000;
    timer = setInterval(() => {
      void pollOnce();
    }, safeInterval);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    if (immediate) {
      void pollOnce();
    }
    return true;
  }

  function stop() {
    if (!timer) return false;
    clearInterval(timer);
    timer = null;
    return true;
  }

  function isRunning() {
    return timer !== null;
  }

  return {
    pollOnce,
    reportAnalysisCompleted,
    reportFixCompleted,
    reportProcessingFailed,
    start,
    stop,
    isRunning,
  };
}
