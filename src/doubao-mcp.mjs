import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { SUBMIT_FEEDBACK_TOOL_DEFINITION } from './feedback/bitable-poller.mjs';
import { createNoopLogger, redactSensitive } from './logger.mjs';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const SERVICE_NAME = 'feishu-harness-doubao-mcp';
export const SERVICE_VERSION = '1.0.0';

export function computeInstanceRootHash(projectRoot = process.cwd()) {
  const resolved = path.resolve(String(projectRoot || process.cwd()));
  return crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12);
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18920;
// 本机技能会把截图/文件原样随请求上传（base64），上限需能容纳多张截图；单文件与总量另有更严格的校验。
const DEFAULT_MAX_BODY_BYTES = 40 * 1024 * 1024;
export const MAX_ATTACHMENT_COUNT = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 28 * 1024 * 1024;
const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
const DEFAULT_MAX_SSE_SESSIONS = 64;
const DEFAULT_CLOCK_SKEW_SEC = 30;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MCP_PATH_TOKEN_RE = /^\/mcp\/([^/]+)\/?$/;

/**
 * 访问日志与诊断里打印 MCP 地址前必须脱敏：
 * `/mcp/<token>` -> `/mcp/[REDACTED]`，`?token=<token>` -> `?token=[REDACTED]`。
 */
export function redactMcpUrlTokens(target) {
  return String(target || '')
    .replace(/\/mcp\/[^/?#\s]+/gi, '/mcp/[REDACTED]')
    .replace(/([?&]token=)[^&#\s]*/gi, '$1[REDACTED]');
}

export const DOUBAO_MCP_TOOLS = Object.freeze([
  {
    name: 'list_local_harnesses',
    description:
      '列出本机已安装和已登录就绪的国内外 AI 编程 Harness（Antigravity agy、Codex、Claude Code、Gemini、OpenCode / 火山方舟豆包 Coding Plan、Qwen Code、Kimi、Qoder 等）及当前激活引擎。',
    inputSchema: {
      type: 'object',
      properties: {
        chatKey: {
          type: 'string',
          description: '可选会话标识，用于查看该会话当前绑定的 Harness 引擎。',
        },
        includeUnavailable: {
          type: 'boolean',
          description: '是否同时返回未安装或未登录的 Harness，默认 true。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'switch_harness',
    description:
      '切换指定会话或全局默认的本地 Harness 引擎（如当前引擎额度耗尽时无缝接力切换），自动保留本地跨模型上下文账本不断片。',
    inputSchema: {
      type: 'object',
      required: ['harnessId'],
      properties: {
        harnessId: {
          type: 'string',
          description: '目标 Harness ID（例如 agy、codex、claude、gemini、opencode、qwen、kimi、qoder）。',
        },
        chatKey: {
          type: 'string',
          description: '可选会话标识；留空时优先按调用者身份隔离，或配合 scope=global 切换全局默认引擎。',
        },
        scope: {
          type: 'string',
          enum: ['session', 'global'],
          description: '切换作用域：session（仅当前会话）或 global（全局默认），默认 session。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chat_with_harness',
    description:
      '向本机当前（或指定 harnessId）已登录的 Harness 发送消息并获取回复，自动携带本地跨模型上下文账本；若当前引擎额度耗尽，返回结果将包含 quotaExhausted: true 以便自动切换重试。',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: {
          type: 'string',
          description: '要发送给本机 Harness 的问题、需求或指令。',
        },
        harnessId: {
          type: 'string',
          description: '可选，显式指定本次调用的 Harness ID；留空使用当前激活引擎。',
        },
        chatKey: {
          type: 'string',
          description: '可选会话标识，用于保持跨模型多轮对话上下文不断片。',
        },
        cwd: {
          type: 'string',
          description: '可选，本次对话的工作目录本地绝对路径。',
        },
        allowEdits: {
          type: 'boolean',
          description: '是否允许本次对话修改本地文件，默认 false（只读安全模式）。',
        },
        readonlyGuarantee: {
          type: 'boolean',
          description: '可选，要求保证只读：只交给能强制只读的 Codex / Claude / Antigravity，其他引擎直接拒绝（豆包本机技能使用）。',
        },
        attachments: {
          type: 'array',
          maxItems: 10,
          description:
            '可选，原样转交给本机 AI 的截图或文件（内容以 base64 上传，服务端落盘后按各家 CLI 的正规方式交付：Codex 图片走 --image，Claude / Antigravity 走 --add-dir 读取）。',
          items: {
            type: 'object',
            required: ['name', 'dataBase64'],
            properties: {
              name: { type: 'string', description: '原始文件名（仅用于保留扩展名与可读性）。' },
              dataBase64: { type: 'string', description: '文件原始字节的 base64 编码。' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'analyze_bug_readonly',
    description:
      '输入 Bug 描述、上下文与可选代码库路径 repoPath，调用本机 Harness 以严格只读模式分析根因、修改方案、涉及文件和风险等级，登记入库返回 bugId 与方案详情（绝不修改任何文件）。',
    inputSchema: {
      type: 'object',
      required: ['description'],
      properties: {
        description: {
          type: 'string',
          description: 'Bug 现象描述、报错日志、复现步骤或用户反馈原文。',
        },
        context: {
          type: 'string',
          description: '可选补充上下文（如来源群聊、反馈人信息、文档链接、截图要点）。',
        },
        repoPath: {
          type: 'string',
          description: '可选目标代码仓库的本地绝对路径；留空时使用服务端默认仓库。',
        },
        harnessId: {
          type: 'string',
          description: '可选指定分析使用的 Harness ID。',
        },
        reporter: {
          type: 'string',
          description: '可选反馈人姓名或工号。',
        },
        source: {
          type: 'string',
          description: '可选问题来源标识（例如 feishu_group、feishu_dm、feishu_doc）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_pending_bug_plans',
    description:
      '查询当前所有「已出方案、待汇报或待确认」的 Bug 清单，专供豆包工作「自动任务 / 定时任务」定时拉取并整理汇报给领导审批。',
    inputSchema: {
      type: 'object',
      properties: {
        markReported: {
          type: 'boolean',
          description: '拉取后是否将这些记录标记为已汇报，避免定时任务重复刷屏，默认 false。',
        },
        includeAlreadyReported: {
          type: 'boolean',
          description: '是否同时返回之前已汇报但尚未审批确认的 Bug，默认 false。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '最多返回的条数，默认 50。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'apply_approved_bug_fix',
    description:
      '仅在领导或用户明确确认同意修改某条 bugId 后调用！在独立 Git worktree 新分支中执行代码修改，返回新分支名、修改文件与 diff 摘要（严禁直接修改主分支）。',
    inputSchema: {
      type: 'object',
      required: ['bugId'],
      properties: {
        bugId: {
          type: 'string',
          description: '已获领导明确同意修改的 Bug 编号（例如 BUG-001）。',
        },
        approvalNote: {
          type: 'string',
          description: '可选审批备注或领导补充要求。',
        },
        harnessId: {
          type: 'string',
          description: '可选指定执行修复所用的 Harness ID。',
        },
        confirmedByUser: {
          type: 'boolean',
          description: '二次确认标志，表明调用前已获得人类用户对具体 bugId 的明确同意。',
        },
      },
      additionalProperties: false,
    },
  },
  SUBMIT_FEEDBACK_TOOL_DEFINITION,
]);

const TOOL_MAP = new Map(DOUBAO_MCP_TOOLS.map((tool) => [tool.name, tool]));

function asTrimmedString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function timingSafeStringEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const bufA = Buffer.from(actual, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) {
    // 长度不同直接判否，但仍跑一次等长比较，避免长度差异形成明显时序侧信道。
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function decodeBase64UrlToBuffer(segment) {
  if (typeof segment !== 'string' || !segment || !BASE64URL_RE.test(segment)) {
    return null;
  }
  const remainder = segment.length % 4;
  if (remainder === 1) return null;
  const padded = segment + (remainder === 0 ? '' : '='.repeat(4 - remainder));
  const standard = padded.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(standard, 'base64');
}

function parseBase64UrlJson(segment) {
  const buf = decodeBase64UrlToBuffer(segment);
  if (!buf) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 严格校验飞书豆包工作 / Aily 下发的 `x-aily-jwt`（HS256）。
 *
 * @param {string} token - JWT 字符串
 * @param {string} secret - HS256 共享密钥
 * @param {{ nowSec?: number, clockSkewSec?: number }} [options]
 */
export function verifyAilyJwt(token, secret, options = {}) {
  const rawToken = asTrimmedString(token);
  const rawSecret = typeof secret === 'string' ? secret : '';

  if (!rawToken) {
    return { ok: false, valid: false, error: 'missing_jwt_token' };
  }
  if (!rawSecret) {
    return { ok: false, valid: false, error: 'missing_jwt_secret' };
  }

  const parts = rawToken.split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) {
    return { ok: false, valid: false, error: 'malformed_jwt' };
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = parseBase64UrlJson(encodedHeader);
  if (!header) {
    return { ok: false, valid: false, error: 'invalid_jwt_header' };
  }
  if (header.alg !== 'HS256') {
    return { ok: false, valid: false, error: 'unsupported_jwt_alg' };
  }

  const actualSig = decodeBase64UrlToBuffer(encodedSignature);
  if (!actualSig || actualSig.length !== 32) {
    return { ok: false, valid: false, error: 'invalid_jwt_signature_encoding' };
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = crypto.createHmac('sha256', rawSecret).update(signingInput, 'utf8').digest();

  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return { ok: false, valid: false, error: 'invalid_jwt_signature' };
  }

  const payload = parseBase64UrlJson(encodedPayload);
  if (!payload) {
    return { ok: false, valid: false, error: 'invalid_jwt_payload' };
  }

  const nowSec =
    typeof options.nowSec === 'number' && Number.isFinite(options.nowSec)
      ? options.nowSec
      : Math.floor(Date.now() / 1000);
  const clockSkewSec =
    typeof options.clockSkewSec === 'number' && Number.isFinite(options.clockSkewSec) && options.clockSkewSec >= 0
      ? options.clockSkewSec
      : DEFAULT_CLOCK_SKEW_SEC;

  if (payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, valid: false, error: 'invalid_jwt_exp' };
    }
    if (nowSec - clockSkewSec >= payload.exp) {
      return { ok: false, valid: false, error: 'jwt_expired' };
    }
  }

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      return { ok: false, valid: false, error: 'invalid_jwt_nbf' };
    }
    if (nowSec + clockSkewSec < payload.nbf) {
      return { ok: false, valid: false, error: 'jwt_not_active' };
    }
  }

  const caller = {
    userId: asTrimmedString(payload.user_id ?? payload.userId ?? payload.open_id ?? payload.sub),
    tenantId: asTrimmedString(payload.tenant_id ?? payload.tenantId ?? payload.tenant_key),
    email: asTrimmedString(payload.email),
    employeeNo: asTrimmedString(payload.employee_no ?? payload.employeeNo),
    agentId: asTrimmedString(payload.agent_id ?? payload.agentId),
  };

  return {
    ok: true,
    valid: true,
    caller,
    ...caller,
    header,
    payload,
  };
}

function extractRequestToken(headers, { pathToken = '', queryToken = '' } = {}) {
  const authHeader = headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  const apiKey = headers?.['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim();
  }
  if (typeof pathToken === 'string' && pathToken.trim()) {
    return pathToken.trim();
  }
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return '';
}

function buildDefaultChatKey(caller) {
  if (!caller) return 'doubao:default';
  if (caller.tenantId && caller.userId) {
    return `doubao:${caller.tenantId}:${caller.userId}`;
  }
  if (caller.userId) {
    return `doubao:${caller.userId}`;
  }
  if (caller.employeeNo) {
    return `doubao:emp:${caller.employeeNo}`;
  }
  return 'doubao:default';
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function makeRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function makeRpcError(id, code, message, data) {
  const error = { code, message: String(message) };
  if (data !== undefined) {
    error.data = data;
  }
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error,
  };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({ empty: true, data: null });
        return;
      }
      try {
        resolve({ empty: false, data: JSON.parse(raw) });
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        err.code = 'PARSE_ERROR';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * 校验并解码附件：只接受内容上传（不接受服务端本地路径，避免经公网通道读取任意本机文件），
 * 文件名只保留安全的基础名，数量与体积双重限额。
 */
export function validateAttachments(raw) {
  if (raw === undefined || raw === null) return { ok: true, attachments: [] };
  if (!Array.isArray(raw)) return { ok: false, message: 'Parameter "attachments" must be an array' };
  if (raw.length > MAX_ATTACHMENT_COUNT) {
    return { ok: false, message: `一次最多转交 ${MAX_ATTACHMENT_COUNT} 个文件` };
  }
  const attachments = [];
  let total = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) return { ok: false, message: `attachments[${i}] must be an object` };
    const data = String(item.dataBase64 ?? '').replace(/\s+/g, '');
    if (!data || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
      return { ok: false, message: `attachments[${i}].dataBase64 is not valid base64` };
    }
    const buffer = Buffer.from(data, 'base64');
    if (buffer.length === 0) return { ok: false, message: `attachments[${i}] is empty` };
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      return { ok: false, message: `第 ${i + 1} 个文件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB` };
    }
    total += buffer.length;
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
      return { ok: false, message: `这次附带的文件总共超过 ${Math.round(MAX_ATTACHMENT_TOTAL_BYTES / 1024 / 1024)}MB` };
    }
    attachments.push({ name: sanitizeAttachmentName(item.name, i), buffer });
  }
  return { ok: true, attachments };
}

export function sanitizeAttachmentName(rawName, index = 0) {
  const base = String(rawName ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(-120);
  return base || `attachment-${index + 1}`;
}

function validateToolArguments(toolName, rawArgs) {
  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return { ok: false, message: 'Tool arguments must be a JSON object' };
  }

  switch (toolName) {
    case 'list_local_harnesses': {
      return {
        ok: true,
        args: {
          chatKey: args.chatKey !== undefined ? asTrimmedString(args.chatKey) : undefined,
          includeUnavailable: args.includeUnavailable !== undefined ? Boolean(args.includeUnavailable) : true,
        },
      };
    }
    case 'switch_harness': {
      const harnessId = asTrimmedString(args.harnessId);
      if (!harnessId) {
        return { ok: false, message: 'Parameter "harnessId" is required and must be a non-empty string' };
      }
      const scope = args.scope === 'global' ? 'global' : 'session';
      return {
        ok: true,
        args: {
          harnessId,
          chatKey: args.chatKey !== undefined ? asTrimmedString(args.chatKey) : undefined,
          scope,
        },
      };
    }
    case 'chat_with_harness': {
      const message = asTrimmedString(args.message);
      if (!message) {
        return { ok: false, message: 'Parameter "message" is required and must be a non-empty string' };
      }
      const parsedAttachments = validateAttachments(args.attachments);
      if (!parsedAttachments.ok) {
        return { ok: false, message: parsedAttachments.message };
      }
      return {
        ok: true,
        args: {
          message,
          harnessId: args.harnessId !== undefined ? asTrimmedString(args.harnessId) : undefined,
          chatKey: args.chatKey !== undefined ? asTrimmedString(args.chatKey) : undefined,
          cwd: args.cwd !== undefined ? asTrimmedString(args.cwd) : undefined,
          allowEdits: Boolean(args.allowEdits),
          attachments: parsedAttachments.attachments,
          readonlyGuarantee: Boolean(args.readonlyGuarantee),
        },
      };
    }
    case 'analyze_bug_readonly': {
      const description = asTrimmedString(args.description);
      if (!description) {
        return { ok: false, message: 'Parameter "description" is required and must be a non-empty string' };
      }
      return {
        ok: true,
        args: {
          description,
          context: args.context !== undefined ? asTrimmedString(args.context) : '',
          repoPath: args.repoPath !== undefined ? asTrimmedString(args.repoPath) : undefined,
          harnessId: args.harnessId !== undefined ? asTrimmedString(args.harnessId) : undefined,
          reporter: args.reporter !== undefined ? asTrimmedString(args.reporter) : undefined,
          source: args.source !== undefined ? asTrimmedString(args.source) : 'doubao_work',
        },
      };
    }
    case 'list_pending_bug_plans': {
      let limit = 50;
      if (args.limit !== undefined) {
        const parsedLimit = Number(args.limit);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
          return { ok: false, message: 'Parameter "limit" must be an integer between 1 and 100' };
        }
        limit = parsedLimit;
      }
      return {
        ok: true,
        args: {
          markReported: Boolean(args.markReported),
          includeAlreadyReported: Boolean(args.includeAlreadyReported),
          limit,
        },
      };
    }
    case 'apply_approved_bug_fix': {
      const bugId = asTrimmedString(args.bugId);
      if (!bugId) {
        return { ok: false, message: 'Parameter "bugId" is required and must be a non-empty string' };
      }
      return {
        ok: true,
        args: {
          bugId,
          approvalNote: args.approvalNote !== undefined ? asTrimmedString(args.approvalNote) : '',
          harnessId: args.harnessId !== undefined ? asTrimmedString(args.harnessId) : undefined,
          confirmedByUser: args.confirmedByUser !== undefined ? Boolean(args.confirmedByUser) : true,
        },
      };
    }
    case 'submit_feedback': {
      const title = asTrimmedString(args.title);
      const description = asTrimmedString(args.description);
      if (!title || !description) {
        return {
          ok: false,
          message: 'Parameters "title" and "description" are required and must be non-empty strings',
        };
      }
      const type = args.type === 'improvement' ? 'improvement' : 'bug';
      const source = args.source === 'agent' ? 'agent' : 'employee';
      const allowedSeverities = new Set(['P0', 'P1', 'P2', 'P3']);
      const severityRaw = asTrimmedString(args.severity).toUpperCase();
      const severity = allowedSeverities.has(severityRaw) ? severityRaw : 'P2';
      const screenshots = Array.isArray(args.screenshots)
        ? args.screenshots.map((item) => asTrimmedString(item)).filter(Boolean)
        : [];
      return {
        ok: true,
        args: {
          title,
          description,
          type,
          source,
          reporterName: args.reporterName !== undefined ? asTrimmedString(args.reporterName) : undefined,
          reporterRole: args.reporterRole !== undefined ? asTrimmedString(args.reporterRole) : undefined,
          department: args.department !== undefined ? asTrimmedString(args.department) : undefined,
          module: args.module !== undefined ? asTrimmedString(args.module) : undefined,
          pageName: args.pageName !== undefined ? asTrimmedString(args.pageName) : undefined,
          pageRoute: args.pageRoute !== undefined ? asTrimmedString(args.pageRoute) : undefined,
          action: args.action !== undefined ? asTrimmedString(args.action) : undefined,
          screenshots,
          severity,
          status: args.status !== undefined ? asTrimmedString(args.status) : undefined,
          dedupeKey: args.dedupeKey !== undefined ? asTrimmedString(args.dedupeKey) : undefined,
        },
      };
    }
    default:
      return { ok: false, message: `Unknown tool: ${toolName}` };
  }
}

function formatToolResult(rawOutput, extraSecrets = []) {
  if (isPlainObject(rawOutput) && Array.isArray(rawOutput.content)) {
    const safeContent = rawOutput.content.map((item) => {
      if (isPlainObject(item) && item.type === 'text') {
        return {
          ...item,
          text: String(redactSensitive(String(item.text ?? ''), extraSecrets)),
        };
      }
      return redactSensitive(item, extraSecrets);
    });
    const out = {
      content: safeContent,
      isError: Boolean(rawOutput.isError),
    };
    if (isPlainObject(rawOutput.structuredContent)) {
      out.structuredContent = redactSensitive(rawOutput.structuredContent, extraSecrets);
    }
    return out;
  }

  if (typeof rawOutput === 'string') {
    return {
      content: [{ type: 'text', text: String(redactSensitive(rawOutput, extraSecrets)) }],
      isError: false,
    };
  }

  const sanitized = redactSensitive(rawOutput ?? { ok: true }, extraSecrets);
  const text = JSON.stringify(sanitized, null, 2);
  const result = {
    content: [{ type: 'text', text }],
    isError: false,
  };
  if (isPlainObject(sanitized)) {
    result.structuredContent = sanitized;
  }
  return result;
}

/**
 * 创建面向飞书「豆包工作 / 豆包工作伙伴」的零依赖双协议 MCP 服务端（Streamable HTTP + SSE）。
 */
export function createDoubaoMcpServer(options = {}) {
  const host = asTrimmedString(options.host ?? process.env.DOUBAO_MCP_HOST ?? DEFAULT_HOST) || DEFAULT_HOST;
  const rawPort = options.port !== undefined ? options.port : process.env.DOUBAO_MCP_PORT ?? DEFAULT_PORT;
  const port = Number.isInteger(Number(rawPort)) && Number(rawPort) >= 0 ? Number(rawPort) : DEFAULT_PORT;
  const bearerToken =
    options.bearerToken !== undefined
      ? asTrimmedString(options.bearerToken)
      : asTrimmedString(process.env.DOUBAO_MCP_TOKEN);
  const ailyJwtSecret =
    options.ailyJwtSecret !== undefined
      ? String(options.ailyJwtSecret)
      : String(process.env.DOUBAO_AILY_JWT_SECRET || '');
  const requireAilyJwt = Boolean(options.requireAilyJwt);
  const maxBodyBytes =
    typeof options.maxBodyBytes === 'number' && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES;
  const sseHeartbeatMs =
    typeof options.sseHeartbeatMs === 'number' && options.sseHeartbeatMs > 0
      ? options.sseHeartbeatMs
      : DEFAULT_SSE_HEARTBEAT_MS;
  const maxSseSessions =
    typeof options.maxSseSessions === 'number' && options.maxSseSessions > 0
      ? options.maxSseSessions
      : DEFAULT_MAX_SSE_SESSIONS;
  const clockSkewSec =
    typeof options.clockSkewSec === 'number' && options.clockSkewSec >= 0
      ? options.clockSkewSec
      : DEFAULT_CLOCK_SKEW_SEC;

  const handlers = isPlainObject(options.handlers) ? options.handlers : {};
  const getActivityState = typeof options.getActivityState === 'function' ? options.getActivityState : null;
  const projectRoot = path.resolve(String(options.projectRoot || process.cwd()));
  const instanceRootHash =
    typeof options.instanceRootHash === 'string' && options.instanceRootHash.trim()
      ? options.instanceRootHash.trim()
      : computeInstanceRootHash(projectRoot);
  const exposeInstanceMetaInHealthz = Boolean(
    options.projectRoot ||
      options.instanceRootHash ||
      options.includeInstanceIdentity ||
      getActivityState,
  );
  const logger = options.logger || createNoopLogger();
  const extraSecrets = [bearerToken, ailyJwtSecret].filter(Boolean);

  const sseSessions = new Map();

  function authenticateRequest(req, credentialSources = {}) {
    if (bearerToken) {
      const providedToken = extractRequestToken(req.headers, credentialSources);
      if (!providedToken || !timingSafeStringEqual(providedToken, bearerToken)) {
        return {
          ok: false,
          statusCode: 401,
          error: 'unauthorized',
          message: 'Invalid or missing bearer token',
        };
      }
    }

    const rawAilyJwt = req.headers?.['x-aily-jwt'];
    const ailyJwtHeader = Array.isArray(rawAilyJwt) ? rawAilyJwt[0] : rawAilyJwt;
    const hasAilyJwt = typeof ailyJwtHeader === 'string' && ailyJwtHeader.trim().length > 0;

    if (ailyJwtSecret) {
      if (hasAilyJwt) {
        const verified = verifyAilyJwt(ailyJwtHeader, ailyJwtSecret, { clockSkewSec });
        if (!verified.ok) {
          logger.warn('Doubao MCP x-aily-jwt verification failed', { reason: verified.error });
          return {
            ok: false,
            statusCode: 401,
            error: 'unauthorized',
            message: `Invalid x-aily-jwt: ${verified.error}`,
          };
        }
        return { ok: true, caller: verified.caller };
      }
      if (requireAilyJwt) {
        return {
          ok: false,
          statusCode: 401,
          error: 'unauthorized',
          message: 'Missing required x-aily-jwt header',
        };
      }
    } else if (hasAilyJwt) {
      logger.debug('Received x-aily-jwt header without DOUBAO_AILY_JWT_SECRET configured; ignoring unverified identity');
    }

    return { ok: true, caller: null };
  }

  async function dispatchRpcRequest(rpc, meta) {
    if (!isPlainObject(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || !rpc.method) {
      return {
        isNotification: false,
        response: makeRpcError(rpc?.id ?? null, -32600, 'Invalid Request'),
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
    const { method, params, id } = rpc;

    if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
      return { isNotification: true, response: null };
    }

    if (method === 'initialize') {
      const result = {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: SERVICE_NAME,
          version: SERVICE_VERSION,
        },
      };
      return {
        isNotification: !hasId,
        response: hasId ? makeRpcResult(id, result) : null,
      };
    }

    if (method === 'ping') {
      return {
        isNotification: !hasId,
        response: hasId ? makeRpcResult(id, {}) : null,
      };
    }

    if (method === 'tools/list') {
      return {
        isNotification: !hasId,
        response: hasId ? makeRpcResult(id, { tools: DOUBAO_MCP_TOOLS }) : null,
      };
    }

    if (method === 'tools/call') {
      if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
        return {
          isNotification: !hasId,
          response: hasId ? makeRpcError(id, -32602, 'Invalid params: "name" is required') : null,
        };
      }

      const toolName = params.name.trim();
      if (!TOOL_MAP.has(toolName)) {
        return {
          isNotification: !hasId,
          response: hasId ? makeRpcError(id, -32602, `Unknown tool: ${toolName}`) : null,
        };
      }

      const validated = validateToolArguments(toolName, params.arguments);
      if (!validated.ok) {
        return {
          isNotification: !hasId,
          response: hasId ? makeRpcError(id, -32602, validated.message) : null,
        };
      }

      const handler = handlers[toolName];
      if (typeof handler !== 'function') {
        const notReadyResult = {
          content: [{ type: 'text', text: `Tool "${toolName}" handler is not configured on this MCP server.` }],
          isError: true,
        };
        return {
          isNotification: !hasId,
          response: hasId ? makeRpcResult(id, notReadyResult) : null,
        };
      }

      const caller = meta.caller || null;
      const context = {
        caller,
        defaultChatKey: buildDefaultChatKey(caller),
        transport: meta.transport,
        sessionId: meta.sessionId || null,
        requestId: hasId ? id : null,
      };

      logger.info('Doubao MCP tools/call', {
        tool: toolName,
        transport: meta.transport,
        callerUserId: caller?.userId || '',
        callerTenantId: caller?.tenantId || '',
        callerEmployeeNo: caller?.employeeNo || '',
      });

      try {
        const rawOutput = await handler(validated.args, context);
        const toolResult = formatToolResult(rawOutput, extraSecrets);
        return {
          isNotification: !hasId,
          response: hasId ? makeRpcResult(id, toolResult) : null,
        };
      } catch (err) {
        const safeErrMsg = String(redactSensitive(err?.message || String(err), extraSecrets));
        logger.error('Doubao MCP tool execution failed', {
          tool: toolName,
          error: safeErrMsg,
        });
        const errorResult = {
          content: [{ type: 'text', text: `Tool "${toolName}" failed: ${safeErrMsg}` }],
          isError: true,
        };
        return {
          isNotification: !hasId,
          response: hasId ? makeRpcResult(id, errorResult) : null,
        };
      }
    }

    return {
      isNotification: !hasId,
      response: hasId ? makeRpcError(id, -32601, `Method not found: ${method}`) : null,
    };
  }

  function writeSseEvent(res, eventName, data) {
    if (res.writableEnded || res.destroyed) return false;
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const lines = payload.split(/\r?\n/).map((line) => `data: ${line}`);
    res.write(`event: ${eventName}\n${lines.join('\n')}\n\n`);
    return true;
  }

  function cleanupSseSession(sessionId) {
    const session = sseSessions.get(sessionId);
    if (!session) return;
    sseSessions.delete(sessionId);
    if (session.heartbeatTimer) {
      clearInterval(session.heartbeatTimer);
    }
  }

  function handleSseConnect(req, res, caller) {
    if (sseSessions.size >= maxSseSessions) {
      sendJson(res, 503, { error: 'too_many_sessions', message: 'Maximum concurrent SSE sessions reached' });
      return;
    }

    const sessionId = crypto.randomUUID();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const endpointUrl = `/messages?sessionId=${encodeURIComponent(sessionId)}`;
    writeSseEvent(res, 'endpoint', endpointUrl);

    const heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanupSseSession(sessionId);
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        cleanupSseSession(sessionId);
      }
    }, sseHeartbeatMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    sseSessions.set(sessionId, {
      id: sessionId,
      res,
      caller,
      heartbeatTimer,
      createdAt: Date.now(),
    });

    const onDisconnect = () => cleanupSseSession(sessionId);
    req.on('close', onDisconnect);
    res.on('close', onDisconnect);
    res.on('error', onDisconnect);
  }

  async function handleSseMessagePost(req, res, urlObj, caller) {
    const sessionId = asTrimmedString(urlObj.searchParams.get('sessionId'));
    if (!sessionId || !sseSessions.has(sessionId)) {
      sendJson(res, 404, { error: 'session_not_found', message: 'SSE session not found or already closed' });
      return;
    }

    let parsed;
    try {
      parsed = await readJsonBody(req, maxBodyBytes);
    } catch (err) {
      if (err.code === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { error: 'payload_too_large', message: err.message });
        return;
      }
      sendJson(res, 400, makeRpcError(null, -32700, 'Parse error'));
      return;
    }

    if (parsed.empty) {
      sendJson(res, 400, makeRpcError(null, -32600, 'Empty request body'));
      return;
    }

    const session = sseSessions.get(sessionId);
    if (!session) {
      sendJson(res, 404, { error: 'session_not_found', message: 'SSE session closed' });
      return;
    }

    const effectiveCaller = caller || session.caller || null;
    const items = Array.isArray(parsed.data) ? parsed.data : [parsed.data];

    if (items.length === 0) {
      sendJson(res, 400, makeRpcError(null, -32600, 'Empty batch request'));
      return;
    }

    for (const item of items) {
      const outcome = await dispatchRpcRequest(item, {
        caller: effectiveCaller,
        transport: 'sse',
        sessionId,
      });
      if (!outcome.isNotification && outcome.response) {
        const activeSession = sseSessions.get(sessionId);
        if (activeSession) {
          writeSseEvent(activeSession.res, 'message', outcome.response);
        }
      }
    }

    sendJson(res, 202, { ok: true, accepted: true });
  }

  async function handleStreamableHttpPost(req, res, caller) {
    let parsed;
    try {
      parsed = await readJsonBody(req, maxBodyBytes);
    } catch (err) {
      if (err.code === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { error: 'payload_too_large', message: err.message });
        return;
      }
      sendJson(res, 400, makeRpcError(null, -32700, 'Parse error'));
      return;
    }

    if (parsed.empty) {
      sendJson(res, 400, makeRpcError(null, -32600, 'Empty request body'));
      return;
    }

    const incomingSessionId = asTrimmedString(req.headers['mcp-session-id']) || crypto.randomUUID();
    const isBatch = Array.isArray(parsed.data);
    const items = isBatch ? parsed.data : [parsed.data];

    if (items.length === 0) {
      sendJson(res, 400, makeRpcError(null, -32600, 'Empty batch request'));
      return;
    }

    const responses = [];
    for (const item of items) {
      const outcome = await dispatchRpcRequest(item, {
        caller,
        transport: 'streamable-http',
        sessionId: incomingSessionId,
      });
      if (!outcome.isNotification && outcome.response) {
        responses.push(outcome.response);
      }
    }

    if (responses.length === 0) {
      res.writeHead(202, {
        'Mcp-Session-Id': incomingSessionId,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    const bodyPayload = isBatch ? responses : responses[0];
    sendJson(res, 200, bodyPayload, {
      'Mcp-Session-Id': incomingSessionId,
    });
  }

  const server = http.createServer(async (req, res) => {
    const safeRequestUrl = redactMcpUrlTokens(req.url || '/');
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;
      const method = String(req.method || 'GET').toUpperCase();

      // 兼容 `/mcp/<token>`：剥离尾部口令段后交给同一套 /mcp 路由，便于飞书自定义连接器只填一个地址。
      const pathTokenMatch = MCP_PATH_TOKEN_RE.exec(pathname);
      const routePathname = pathTokenMatch ? '/mcp' : pathname;
      let pathToken = '';
      if (pathTokenMatch) {
        try {
          pathToken = decodeURIComponent(pathTokenMatch[1]);
        } catch {
          pathToken = pathTokenMatch[1];
        }
      }
      const queryToken = routePathname === '/mcp' ? urlObj.searchParams.get('token') || '' : '';

      if (pathname === '/healthz') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
          return;
        }
        let activity = null;
        if (getActivityState) {
          try {
            activity = getActivityState();
          } catch {
            activity = null;
          }
        }
        const payload = {
          ok: true,
          service: SERVICE_NAME,
          ...(exposeInstanceMetaInHealthz ? { instanceRootHash, pid: process.pid } : {}),
          ...(activity && typeof activity === 'object' ? activity : {}),
        };
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Instance-Root-Hash': instanceRootHash,
          });
          res.end();
          return;
        }
        sendJson(res, 200, payload, { 'X-Instance-Root-Hash': instanceRootHash });
        return;
      }

      const auth = authenticateRequest(req, { pathToken, queryToken });
      if (!auth.ok) {
        sendJson(
          res,
          auth.statusCode || 401,
          { error: auth.error || 'unauthorized', message: auth.message || 'Unauthorized' },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }

      if (routePathname === '/mcp') {
        if (method === 'POST') {
          await handleStreamableHttpPost(req, res, auth.caller);
          return;
        }
        if (method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        sendJson(res, 405, { error: 'method_not_allowed', message: 'Use POST /mcp for Streamable HTTP' }, { Allow: 'POST, DELETE' });
        return;
      }

      if (pathname === '/sse') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'method_not_allowed', message: 'Use GET /sse for SSE transport' }, { Allow: 'GET' });
          return;
        }
        handleSseConnect(req, res, auth.caller);
        return;
      }

      if (pathname === '/messages') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'method_not_allowed', message: 'Use POST /messages?sessionId=...' }, { Allow: 'POST' });
          return;
        }
        await handleSseMessagePost(req, res, urlObj, auth.caller);
        return;
      }

      sendJson(res, 404, { error: 'not_found', message: 'Endpoint not found' });
    } catch (err) {
      const safeErr = String(redactSensitive(err?.message || String(err), extraSecrets));
      logger.error('Doubao MCP unhandled HTTP error', { error: safeErr, request: safeRequestUrl });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_server_error', message: 'Internal server error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  function getAddressInfo() {
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      return { host, port };
    }
    const resolvedHost = addr.address === '::' ? '127.0.0.1' : addr.address;
    const baseUrl = `http://${resolvedHost}:${addr.port}`;
    return {
      host: resolvedHost,
      port: addr.port,
      url: baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      sseUrl: `${baseUrl}/sse`,
      healthUrl: `${baseUrl}/healthz`,
    };
  }

  function start() {
    return new Promise((resolve, reject) => {
      if (server.listening) {
        resolve(getAddressInfo());
        return;
      }
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const info = getAddressInfo();
        logger.info('Doubao MCP server listening', {
          host: info.host,
          port: info.port,
          bearerAuthEnabled: Boolean(bearerToken),
          ailyJwtVerifyEnabled: Boolean(ailyJwtSecret),
        });
        resolve(info);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  function close() {
    return new Promise((resolve) => {
      for (const [sessionId, session] of sseSessions.entries()) {
        if (session.heartbeatTimer) {
          clearInterval(session.heartbeatTimer);
        }
        try {
          if (!session.res.writableEnded) {
            session.res.end();
          }
        } catch {
          // ignore close errors on already-broken sockets
        }
        sseSessions.delete(sessionId);
      }

      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  return {
    server,
    start,
    close,
    stop: close,
    address: getAddressInfo,
    getActiveSseCount: () => sseSessions.size,
    tools: DOUBAO_MCP_TOOLS,
  };
}
