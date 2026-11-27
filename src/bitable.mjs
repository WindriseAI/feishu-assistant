export const DEFAULT_FIELD_MAP = Object.freeze({
  bugId: 'Bug 编号',
  title: '标题',
  description: '问题描述',
  status: '状态',
  reporter: '反馈人',
  severity: '严重程度',
  rootCause: '根因摘要',
  fixPlan: '修改方案',
  files: '涉及文件',
  branch: '修复分支',
  updatedAt: '更新时间',
});

export const STATUS_LABELS = Object.freeze({
  pending_analysis: '待分析',
  confirmed_ready: '已确认待修',
  queued: '排队中',
  pending: '排队中',
  analyzing: '分析中',
  investigating: '分析中',
  in_analysis: '分析中',
  planned: '待审批',
  pending_approval: '待审批',
  awaiting_approval: '待审批',
  waiting_approval: '待审批',
  proposed: '待审批',
  reported: '已汇报',
  notified: '已汇报',
  summarized: '已汇报',
  approved: '已批准',
  fixing: '修改中',
  in_progress: '修改中',
  implementing: '修改中',
  coding: '修改中',
  fixed: '已修复',
  resolved: '已修复',
  done: '已修复',
  completed: '已修复',
  skipped: '已跳过',
  ignored: '已跳过',
  wontfix: '已跳过',
  rejected: '已跳过',
  failed: '失败',
  error: '失败',
});

export const BITABLE_SCHEMA_GUIDE = Object.freeze({
  tableName: 'Bug 台账',
  description: '推荐的飞书多维表格 Bug 追踪表结构；可通过 fieldMap 覆盖任意列名。',
  fields: Object.freeze([
    Object.freeze({
      key: 'bugId',
      columnName: DEFAULT_FIELD_MAP.bugId,
      fieldType: '多行文本',
      required: true,
      notes: '唯一 Bug 编号（如 BUG-20261125-001）',
    }),
    Object.freeze({
      key: 'title',
      columnName: DEFAULT_FIELD_MAP.title,
      fieldType: '多行文本',
      required: false,
      notes: 'Bug 简短标题（用于多维表格视图快速浏览）',
    }),
    Object.freeze({
      key: 'description',
      columnName: DEFAULT_FIELD_MAP.description,
      fieldType: '多行文本',
      required: true,
      notes: '完整问题描述、复现步骤与上下文',
    }),
    Object.freeze({
      key: 'status',
      columnName: DEFAULT_FIELD_MAP.status,
      fieldType: '单选',
      required: true,
      options: Object.freeze([
        '待分析',
        '排队中',
        '分析中',
        '待审批',
        '已汇报',
        '已批准',
        '修改中',
        '已修复',
        '已跳过',
        '失败',
      ]),
      notes: '支持传入英文内部状态码，写入时自动映射为中文',
    }),
    Object.freeze({
      key: 'reporter',
      columnName: DEFAULT_FIELD_MAP.reporter,
      fieldType: '文本/人员',
      required: false,
      notes: '反馈人姓名或飞书人员字段',
    }),
    Object.freeze({
      key: 'severity',
      columnName: DEFAULT_FIELD_MAP.severity,
      fieldType: '单选',
      required: false,
      options: Object.freeze(['P0', 'P1', 'P2', 'P3']),
      notes: '严重程度/优先级',
    }),
    Object.freeze({
      key: 'rootCause',
      columnName: DEFAULT_FIELD_MAP.rootCause,
      fieldType: '多行文本',
      required: false,
      notes: 'AI 分析产出的根因摘要',
    }),
    Object.freeze({
      key: 'fixPlan',
      columnName: DEFAULT_FIELD_MAP.fixPlan,
      fieldType: '多行文本',
      required: false,
      notes: '修改方案摘要',
    }),
    Object.freeze({
      key: 'files',
      columnName: DEFAULT_FIELD_MAP.files,
      fieldType: '多行文本',
      required: false,
      notes: '涉及修改的文件路径列表（多行换行分隔）',
    }),
    Object.freeze({
      key: 'branch',
      columnName: DEFAULT_FIELD_MAP.branch,
      fieldType: '多行文本',
      required: false,
      notes: '独立修复分支名',
    }),
    Object.freeze({
      key: 'updatedAt',
      columnName: DEFAULT_FIELD_MAP.updatedAt,
      fieldType: '日期',
      required: false,
      notes: '最后同步时间（Unix 毫秒时间戳）',
    }),
  ]),
});

const RATE_LIMIT_FEISHU_CODES = new Set([429, 99991400, 1254290, 1254291]);
const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const RETRYABLE_NET_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN']);
const FIELD_NOT_FOUND_CODE = 1254045;
const SCHEMA_CACHE_TTL_MS = 10 * 60_000;

const FEEDBACK_STATUS_FALLBACK_MAP = Object.freeze({
  已确认待修: '待分析',
  已认领分析中: '分析中',
  待人工复核: '待审批',
  已出方案待确认: '待审批',
  修复中: '修改中',
  已修复待验收: '已修复',
  处理失败: '失败',
});

/**
 * Map an internal status code or Chinese label into the canonical Chinese Bitable status label.
 *
 * @param {string | undefined | null} status
 * @returns {string | undefined}
 */
export function mapStatusToLabel(status) {
  if (status == null) return undefined;
  const raw = String(status).trim();
  if (!raw) return undefined;
  const normalized = raw.toLowerCase().replace(/[\s-]+/g, '_');
  return STATUS_LABELS[normalized] ?? raw;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractCellText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  if (Array.isArray(value)) {
    const isRichTextSegments =
      value.length > 0 &&
      value.every(
        (item) =>
          item != null &&
          typeof item === 'object' &&
          typeof item.text === 'string' &&
          !('name' in item)
      );
    const separator = isRichTextSegments ? '' : ', ';
    return value
      .map((item) => extractCellText(item))
      .filter((part) => part !== '')
      .join(separator);
  }

  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.name === 'string') return value.name;
    if (typeof value.en_name === 'string') return value.en_name;
    if (typeof value.label === 'string') return value.label;
    if (Array.isArray(value.value)) return extractCellText(value.value);
    if (typeof value.value === 'string' || typeof value.value === 'number') return String(value.value);
  }

  return '';
}

function escapeFilterValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.getTime();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

function formatFilesValue(files) {
  if (files == null) return undefined;
  if (Array.isArray(files)) {
    return files
      .map((f) => String(f ?? '').trim())
      .filter(Boolean)
      .join('\n');
  }
  return String(files);
}

function parseRetryAfterMs(errOrRes, maxDelayMs) {
  const headers = errOrRes?.response?.headers || errOrRes?.headers;
  if (!headers) return null;
  let raw = null;
  if (typeof headers.get === 'function') {
    raw = headers.get('retry-after') ?? headers.get('Retry-After');
  } else if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'retry-after') {
        raw = Array.isArray(v) ? v[0] : v;
        break;
      }
    }
  }
  if (raw == null || raw === '') return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000));
  }
  return null;
}

function getErrorStatusAndCode(errOrRes) {
  const httpStatus = Number(
    errOrRes?.response?.status ?? errOrRes?.status ?? errOrRes?.statusCode ?? NaN
  );
  const apiCode = Number(
    errOrRes?.response?.data?.code ?? errOrRes?.data?.code ?? errOrRes?.code ?? NaN
  );
  const netCode = typeof errOrRes?.code === 'string' ? errOrRes.code : '';
  const msg = String(
    errOrRes?.response?.data?.msg ?? errOrRes?.msg ?? errOrRes?.message ?? ''
  ).toLowerCase();

  return { httpStatus, apiCode, netCode, msg };
}

function isRetryableFailure(errOrRes) {
  const { httpStatus, apiCode, netCode, msg } = getErrorStatusAndCode(errOrRes);
  if (RETRYABLE_HTTP_STATUS.has(httpStatus)) return true;
  if (RATE_LIMIT_FEISHU_CODES.has(apiCode)) return true;
  if (RETRYABLE_NET_CODES.has(netCode)) return true;
  if (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('frequency limit')
  ) {
    return true;
  }
  return false;
}

function formatErrorSummary(errOrRes) {
  if (!errOrRes) return 'unknown error';
  if (typeof errOrRes === 'string') return errOrRes;
  const code = errOrRes?.response?.data?.code ?? errOrRes?.code;
  const msg = errOrRes?.response?.data?.msg ?? errOrRes?.msg ?? errOrRes?.message;
  if (code !== undefined && msg) return `code=${code}: ${msg}`;
  if (msg) return String(msg);
  return String(errOrRes);
}

/**
 * Create a Feishu Bitable Bug ledger synchronization client.
 * Returns a safe no-op instance (`enabled: false`) when `appToken` or `tableId` is empty.
 *
 * @param {object} [options]
 * @param {object} [options.client] - Injected Feishu SDK client instance
 * @param {string} [options.appToken] - Bitable app_token
 * @param {string} [options.tableId] - Bitable table_id
 * @param {Partial<typeof DEFAULT_FIELD_MAP>} [options.fieldMap] - Custom Chinese/localized column name overrides
 * @param {{ warn?: Function, info?: Function, error?: Function }} [options.logger]
 * @param {{ maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number, sleep?: (ms: number) => Promise<void> }} [options.retry]
 */
export function createBitableSync({
  client,
  appToken,
  tableId,
  fieldMap,
  logger,
  retry,
} = {}) {
  const normalizedAppToken = typeof appToken === 'string' ? appToken.trim() : '';
  const normalizedTableId = typeof tableId === 'string' ? tableId.trim() : '';
  const mergedFieldMap = Object.freeze({ ...DEFAULT_FIELD_MAP, ...(fieldMap || {}) });

  if (!normalizedAppToken || !normalizedTableId) {
    return {
      enabled: false,
      fieldMap: mergedFieldMap,
      async getAvailableFieldNames() {
        return null;
      },
      async fetchPendingBugs() {
        return [];
      },
      async upsertBugRecord() {
        return {
          ok: false,
          enabled: false,
          skipped: true,
          action: 'noop',
          recordId: null,
        };
      },
      async updateBugStatus(recordId) {
        return {
          ok: false,
          enabled: false,
          skipped: true,
          action: 'noop',
          recordId: recordId || null,
        };
      },
    };
  }

  const maxRetries =
    Number.isFinite(retry?.maxRetries) && retry.maxRetries >= 0 ? Math.floor(retry.maxRetries) : 3;
  const baseDelayMs =
    Number.isFinite(retry?.baseDelayMs) && retry.baseDelayMs >= 0 ? retry.baseDelayMs : 300;
  const maxDelayMs =
    Number.isFinite(retry?.maxDelayMs) && retry.maxDelayMs >= 0 ? retry.maxDelayMs : 5000;
  const sleep = typeof retry?.sleep === 'function' ? retry.sleep : defaultSleep;

  async function callWithRetry(operationName, fn) {
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const res = await fn();
        if (res && typeof res === 'object' && typeof res.code === 'number' && res.code !== 0) {
          if (attempt < maxRetries && isRetryableFailure(res)) {
            const delay =
              parseRetryAfterMs(res, maxDelayMs) ??
              Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
            logger?.warn?.(
              `[bitable] ${operationName} rate-limited (${formatErrorSummary(res)}), retrying in ${delay}ms (${attempt + 1}/${maxRetries})`
            );
            await sleep(delay);
            continue;
          }
          const apiErr = new Error(formatErrorSummary(res));
          apiErr.code = res.code;
          apiErr.response = { data: res };
          throw apiErr;
        }
        return res;
      } catch (err) {
        lastError = err;
        if (attempt < maxRetries && isRetryableFailure(err)) {
          const delay =
            parseRetryAfterMs(err, maxDelayMs) ??
            Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
          logger?.warn?.(
            `[bitable] ${operationName} failed (${formatErrorSummary(err)}), retrying in ${delay}ms (${attempt + 1}/${maxRetries})`
          );
          await sleep(delay);
          continue;
        }
        break;
      }
    }

    throw lastError || new Error(`${operationName} failed`);
  }

  function buildFieldsFromPayload(payload, { includeDefaultUpdatedAt = true } = {}) {
    const out = {};
    if (!payload || typeof payload !== 'object') return out;

    const assign = (colName, value) => {
      if (colName && value !== undefined) {
        out[colName] = value;
      }
    };

    const bugId = payload.bugId ?? payload.id;
    if (bugId !== undefined && bugId !== null && String(bugId).trim() !== '') {
      assign(mergedFieldMap.bugId, String(bugId));
    }

    if (payload.title !== undefined) {
      assign(mergedFieldMap.title, String(payload.title));
    }

    const description = payload.description ?? payload.summary ?? payload.content;
    if (description !== undefined) {
      assign(mergedFieldMap.description, String(description));
    }

    if (payload.status !== undefined) {
      assign(mergedFieldMap.status, mapStatusToLabel(payload.status));
    }

    if (payload.reporter !== undefined) {
      assign(mergedFieldMap.reporter, String(payload.reporter));
    }

    if (payload.severity !== undefined) {
      assign(mergedFieldMap.severity, String(payload.severity));
    }

    const rootCause = payload.rootCause ?? payload.rootCauseSummary;
    if (rootCause !== undefined) {
      assign(mergedFieldMap.rootCause, String(rootCause));
    }

    const fixPlan = payload.fixPlan ?? payload.plan ?? payload.proposal;
    if (fixPlan !== undefined) {
      assign(mergedFieldMap.fixPlan, String(fixPlan));
    }

    const files = payload.files ?? payload.involvedFiles;
    if (files !== undefined) {
      assign(mergedFieldMap.files, formatFilesValue(files));
    }

    const branch = payload.branch ?? payload.fixBranch;
    if (branch !== undefined) {
      assign(mergedFieldMap.branch, String(branch));
    }

    if (payload.updatedAt !== undefined) {
      assign(mergedFieldMap.updatedAt, toTimestampMs(payload.updatedAt));
    } else if (includeDefaultUpdatedAt) {
      assign(mergedFieldMap.updatedAt, Date.now());
    }

    if (payload.extraFields && typeof payload.extraFields === 'object') {
      for (const [col, val] of Object.entries(payload.extraFields)) {
        if (val !== undefined) {
          out[col] = val;
        }
      }
    }

    return out;
  }

  function getRecordApi() {
    return client?.bitable?.v1?.appTableRecord || null;
  }

  function getFieldApi() {
    return client?.bitable?.v1?.appTableField || null;
  }

  let cachedFieldNames = null;
  let cachedStatusOptions = null;
  let cachedSchemaAt = 0;

  async function loadTableSchema({ forceRefresh = false } = {}) {
    if (
      !forceRefresh &&
      cachedFieldNames instanceof Set &&
      Date.now() - cachedSchemaAt < SCHEMA_CACHE_TTL_MS
    ) {
      return { fieldNames: cachedFieldNames, statusOptions: cachedStatusOptions };
    }

    const fieldApi = getFieldApi();
    if (!fieldApi || typeof fieldApi.list !== 'function') {
      return { fieldNames: null, statusOptions: null };
    }

    const fieldNames = new Set();
    let statusOptions = null;
    const seenTokens = new Set();
    let pageToken = undefined;

    try {
      for (let page = 0; page < 10; page += 1) {
        const params = { page_size: 100 };
        if (pageToken) params.page_token = pageToken;
        const res = await callWithRetry('listTableFields', () =>
          fieldApi.list({
            path: { app_token: normalizedAppToken, table_id: normalizedTableId },
            params,
          })
        );
        const items = res?.data?.items ?? res?.items ?? [];
        for (const item of items) {
          const colName = String(item?.field_name || item?.name || '').trim();
          if (!colName) continue;
          fieldNames.add(colName);
          if (colName === mergedFieldMap.status && Array.isArray(item?.property?.options)) {
            statusOptions = new Set(
              item.property.options
                .map((opt) => String(opt?.name || '').trim())
                .filter(Boolean)
            );
          }
        }
        const hasMore = Boolean(res?.data?.has_more ?? res?.has_more);
        const nextToken = res?.data?.page_token ?? res?.page_token;
        if (!hasMore || !nextToken || seenTokens.has(nextToken)) {
          break;
        }
        seenTokens.add(nextToken);
        pageToken = nextToken;
      }

      if (fieldNames.size > 0) {
        cachedFieldNames = fieldNames;
        cachedStatusOptions = statusOptions;
        cachedSchemaAt = Date.now();
        return { fieldNames: cachedFieldNames, statusOptions: cachedStatusOptions };
      }
    } catch (err) {
      logger?.warn?.(`[bitable] 获取多维表格列定义失败，将保留原字段写入: ${formatErrorSummary(err)}`);
    }

    return { fieldNames: cachedFieldNames, statusOptions: cachedStatusOptions };
  }

  async function getAvailableFieldNames(options = {}) {
    const schema = await loadTableSchema(options);
    return schema.fieldNames ? new Set(schema.fieldNames) : null;
  }

  async function sanitizeFieldsForTable(rawFields, { forceRefresh = false } = {}) {
    const out = { ...(rawFields || {}) };
    const { fieldNames, statusOptions } = await loadTableSchema({ forceRefresh });

    if (fieldNames instanceof Set && fieldNames.size > 0) {
      const dropped = [];
      for (const colName of Object.keys(out)) {
        if (!fieldNames.has(colName)) {
          delete out[colName];
          dropped.push(colName);
        }
      }
      if (dropped.length > 0) {
        logger?.debug?.('[bitable] 已自动过滤多维表格中不存在的可选列', { dropped });
      }
    }

    const statusCol = mergedFieldMap.status;
    if (
      statusCol &&
      Object.prototype.hasOwnProperty.call(out, statusCol) &&
      statusOptions instanceof Set &&
      statusOptions.size > 0
    ) {
      const val = String(out[statusCol] || '').trim();
      if (val && !statusOptions.has(val)) {
        const mappedFallback = FEEDBACK_STATUS_FALLBACK_MAP[val];
        if (mappedFallback && statusOptions.has(mappedFallback)) {
          out[statusCol] = mappedFallback;
        }
      }
    }

    return out;
  }

  function isFieldNotFoundError(err) {
    const { code } = getErrorStatusAndCode(err);
    if (code === FIELD_NOT_FOUND_CODE) return true;
    return /1254045|FieldNameNotFound/i.test(String(err?.message || ''));
  }

  async function fetchPendingBugs({ statusValue = '待分析', pageSize = 50, maxPages = 20 } = {}) {
    const recordApi = getRecordApi();
    if (!recordApi || (typeof recordApi.list !== 'function' && typeof recordApi.search !== 'function')) {
      logger?.warn?.('[bitable] fetchPendingBugs skipped: Feishu bitable appTableRecord API not available');
      return [];
    }

    const safePageSize = Math.min(500, Math.max(1, Number.isFinite(pageSize) ? Math.floor(pageSize) : 50));
    const safeMaxPages = Math.max(1, Number.isFinite(maxPages) ? Math.floor(maxPages) : 20);

    const rawStatuses = Array.isArray(statusValue) ? statusValue : [statusValue];
    const targetStatuses = [];
    const seenStatus = new Set();
    for (const s of rawStatuses) {
      if (s == null || String(s).trim() === '') continue;
      const mapped = mapStatusToLabel(s);
      if (mapped && !seenStatus.has(mapped)) {
        seenStatus.add(mapped);
        targetStatuses.push(mapped);
      }
    }
    const queries = targetStatuses.length > 0 ? targetStatuses : [null];

    const results = [];
    const seenRecordIds = new Set();

    try {
      for (const targetStatus of queries) {
        const seenTokens = new Set();
        let pageToken = undefined;

        for (let page = 0; page < safeMaxPages; page += 1) {
          const res = await callWithRetry('fetchPendingBugs', () => {
            if (typeof recordApi.list === 'function') {
              const params = { page_size: safePageSize };
              if (pageToken) params.page_token = pageToken;
              if (targetStatus) {
                params.filter = `CurrentValue.[${mergedFieldMap.status}]="${escapeFilterValue(targetStatus)}"`;
              }
              return recordApi.list({
                path: { app_token: normalizedAppToken, table_id: normalizedTableId },
                params,
              });
            }

            const params = { page_size: safePageSize };
            if (pageToken) params.page_token = pageToken;
            const data = targetStatus
              ? {
                  filter: {
                    conjunction: 'and',
                    conditions: [
                      {
                        field_name: mergedFieldMap.status,
                        operator: 'is',
                        value: [targetStatus],
                      },
                    ],
                  },
                }
              : {};

            return recordApi.search({
              path: { app_token: normalizedAppToken, table_id: normalizedTableId },
              params,
              data,
            });
          });

          const items = res?.data?.items ?? res?.items ?? [];
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const recId = String(item.record_id || item.id || '');
            if (recId && seenRecordIds.has(recId)) continue;

            const rawFields = item.fields && typeof item.fields === 'object' ? item.fields : {};

            if (targetStatus && Object.prototype.hasOwnProperty.call(rawFields, mergedFieldMap.status)) {
              const rowStatus = mapStatusToLabel(extractCellText(rawFields[mergedFieldMap.status]));
              if (rowStatus !== targetStatus) {
                continue;
              }
            }

            if (recId) seenRecordIds.add(recId);
            results.push({
              recordId: recId,
              title: extractCellText(rawFields[mergedFieldMap.title]),
              description: extractCellText(rawFields[mergedFieldMap.description]),
              reporter: extractCellText(rawFields[mergedFieldMap.reporter]),
              severity: extractCellText(rawFields[mergedFieldMap.severity]),
              rawFields,
            });
          }

          const hasMore = Boolean(res?.data?.has_more ?? res?.has_more);
          const nextToken = res?.data?.page_token ?? res?.page_token;
          if (!hasMore || !nextToken || seenTokens.has(nextToken)) {
            break;
          }
          seenTokens.add(nextToken);
          pageToken = nextToken;
        }
      }

      return results;
    } catch (err) {
      logger?.warn?.(`[bitable] fetchPendingBugs failed: ${formatErrorSummary(err)}`);
      return results;
    }
  }

  async function upsertBugRecord(bug) {
    if (!bug || typeof bug !== 'object') {
      logger?.warn?.('[bitable] upsertBugRecord skipped: invalid bug payload');
      return {
        ok: false,
        enabled: true,
        action: 'failed',
        recordId: null,
        error: 'invalid_bug_payload',
      };
    }

    const recordApi = getRecordApi();
    const existingRecordId =
      typeof bug.bitableRecordId === 'string' && bug.bitableRecordId.trim() !== ''
        ? bug.bitableRecordId.trim()
        : typeof bug.recordId === 'string' && bug.recordId.trim() !== ''
          ? bug.recordId.trim()
          : null;

    const rawFields = buildFieldsFromPayload(bug, { includeDefaultUpdatedAt: true });

    const executeWrite = async (forceRefresh = false) => {
      const fields = await sanitizeFieldsForTable(rawFields, { forceRefresh });
      if (existingRecordId) {
        if (typeof recordApi?.update !== 'function') {
          throw new Error('Feishu bitable appTableRecord.update API not available');
        }
        const res = await callWithRetry('upsertBugRecord.update', () =>
          recordApi.update({
            path: {
              app_token: normalizedAppToken,
              table_id: normalizedTableId,
              record_id: existingRecordId,
            },
            data: { fields },
          })
        );
        const recordId = res?.data?.record?.record_id ?? res?.record?.record_id ?? existingRecordId;
        return {
          ok: true,
          enabled: true,
          action: 'updated',
          recordId,
        };
      }

      if (typeof recordApi?.create !== 'function') {
        throw new Error('Feishu bitable appTableRecord.create API not available');
      }
      const res = await callWithRetry('upsertBugRecord.create', () =>
        recordApi.create({
          path: {
            app_token: normalizedAppToken,
            table_id: normalizedTableId,
          },
          data: { fields },
        })
      );
      const recordId = res?.data?.record?.record_id ?? res?.record?.record_id ?? null;
      return {
        ok: true,
        enabled: true,
        action: 'created',
        recordId,
      };
    };

    try {
      return await executeWrite(false);
    } catch (err) {
      if (isFieldNotFoundError(err) && typeof getFieldApi()?.list === 'function') {
        try {
          return await executeWrite(true);
        } catch (retryErr) {
          const error = formatErrorSummary(retryErr);
          logger?.warn?.(`[bitable] upsertBugRecord failed after schema refresh: ${error}`);
          return {
            ok: false,
            enabled: true,
            action: 'failed',
            recordId: existingRecordId,
            error,
          };
        }
      }
      const error = formatErrorSummary(err);
      logger?.warn?.(`[bitable] upsertBugRecord failed: ${error}`);
      return {
        ok: false,
        enabled: true,
        action: 'failed',
        recordId: existingRecordId,
        error,
      };
    }
  }

  async function updateBugStatus(recordId, fields = {}) {
    const normalizedRecordId = typeof recordId === 'string' ? recordId.trim() : '';
    if (!normalizedRecordId) {
      logger?.warn?.('[bitable] updateBugStatus skipped: missing recordId');
      return {
        ok: false,
        enabled: true,
        action: 'failed',
        recordId: null,
        error: 'missing_record_id',
      };
    }

    const recordApi = getRecordApi();
    if (typeof recordApi?.update !== 'function') {
      logger?.warn?.('[bitable] updateBugStatus skipped: Feishu bitable appTableRecord.update API not available');
      return {
        ok: false,
        enabled: true,
        action: 'failed',
        recordId: normalizedRecordId,
        error: 'missing_update_api',
      };
    }

    const mappedFields = buildFieldsFromPayload(fields, { includeDefaultUpdatedAt: true });

    // Preserve any raw column names passed directly in fields that are not known canonical keys
    const canonicalKeys = new Set([
      'bugId',
      'id',
      'title',
      'description',
      'summary',
      'content',
      'status',
      'reporter',
      'severity',
      'rootCause',
      'rootCauseSummary',
      'fixPlan',
      'plan',
      'proposal',
      'files',
      'involvedFiles',
      'branch',
      'fixBranch',
      'updatedAt',
      'extraFields',
    ]);
    if (fields && typeof fields === 'object') {
      for (const [k, v] of Object.entries(fields)) {
        if (!canonicalKeys.has(k) && v !== undefined && !(k in mappedFields)) {
          mappedFields[k] = v;
        }
      }
    }

    const executeUpdate = async (forceRefresh = false) => {
      const safeFields = await sanitizeFieldsForTable(mappedFields, { forceRefresh });
      const res = await callWithRetry('updateBugStatus', () =>
        recordApi.update({
          path: {
            app_token: normalizedAppToken,
            table_id: normalizedTableId,
            record_id: normalizedRecordId,
          },
          data: { fields: safeFields },
        })
      );
      const updatedRecordId = res?.data?.record?.record_id ?? res?.record?.record_id ?? normalizedRecordId;
      return {
        ok: true,
        enabled: true,
        action: 'updated',
        recordId: updatedRecordId,
      };
    };

    try {
      return await executeUpdate(false);
    } catch (err) {
      if (isFieldNotFoundError(err) && typeof getFieldApi()?.list === 'function') {
        try {
          return await executeUpdate(true);
        } catch (retryErr) {
          const error = formatErrorSummary(retryErr);
          logger?.warn?.(`[bitable] updateBugStatus failed after schema refresh (recordId=${normalizedRecordId}): ${error}`);
          return {
            ok: false,
            enabled: true,
            action: 'failed',
            recordId: normalizedRecordId,
            error,
          };
        }
      }
      const error = formatErrorSummary(err);
      logger?.warn?.(`[bitable] updateBugStatus failed (recordId=${normalizedRecordId}): ${error}`);
      return {
        ok: false,
        enabled: true,
        action: 'failed',
        recordId: normalizedRecordId,
        error,
      };
    }
  }

  return {
    enabled: true,
    fieldMap: mergedFieldMap,
    getAvailableFieldNames,
    fetchPendingBugs,
    upsertBugRecord,
    updateBugStatus,
  };
}
