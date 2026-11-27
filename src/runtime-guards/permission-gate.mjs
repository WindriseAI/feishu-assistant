import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CLIENT_METHODS } from '@agentclientprotocol/sdk';
import { createNoopLogger, redactSensitive } from '../logger.mjs';

export const DEFAULT_PERMISSION_TIMEOUT_MS = 5 * 60_000;
export const MAX_HOOK_BODY_BYTES = 128 * 1024;

export const PERMISSION_DECISIONS = Object.freeze({
  ALLOW_ONCE: 'allow_once',
  ALLOW_SESSION: 'allow_session',
  DENY: 'deny',
  TIMEOUT_DENY: 'timeout_deny',
});

const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'grep',
  'grep_search',
  'search',
  'glob',
  'find',
  'find_by_name',
  'ls',
  'list_dir',
  'list_files',
  'cat',
  'status',
  'diff',
]);

const HIGH_RISK_COMMAND_RULES = [
  {
    category: 'destructive_delete',
    code: 'rm_rf',
    reason: '包含递归强制删除命令',
    pattern: /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\b.*--force\b|--force\b.*--recursive\b)/i,
  },
  {
    category: 'destructive_delete',
    code: 'win_del_recursive',
    reason: '包含 Windows 强制递归删除命令',
    pattern: /(?:^|[;&|]\s*)(?:rmdir|rd)\s+[^\n]*\/s\b|(?:^|[;&|]\s*)del\s+[^\n]*\/[fsq]/i,
  },
  {
    category: 'destructive_delete',
    code: 'ps_remove_item',
    reason: '包含 PowerShell 强制递归删除命令',
    pattern: /\bRemove-Item\b[^\n]*(?:-Recurse|-Force)/i,
  },
  {
    category: 'git_destructive',
    code: 'git_push_force',
    reason: '包含危险的 git 强制推送命令',
    pattern: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|--force-if-includes\b|\s-f(?:\s|$)|\s\+[^\s]+)/i,
  },
  {
    category: 'git_destructive',
    code: 'git_reset_hard',
    reason: '包含 git reset --hard 会丢弃未提交改动',
    pattern: /\bgit\s+reset\b[^\n]*--hard\b/i,
  },
  {
    category: 'git_destructive',
    code: 'git_clean_force',
    reason: '包含 git clean 强制清除未跟踪文件',
    pattern: /\bgit\s+clean\b[^\n]*(?:--force\b|-[a-zA-Z]*f[a-zA-Z]*)/i,
  },
  {
    category: 'git_destructive',
    code: 'git_branch_force_delete',
    reason: '包含强制删除 git 分支命令',
    pattern: /\bgit\s+branch\b[^\n]*\s-D\b/i,
  },
  {
    category: 'git_destructive',
    code: 'git_history_rewrite',
    reason: '包含会改写或合并主干历史的 git 操作',
    pattern: /\bgit\s+(?:rebase|merge)\b[^\n]*\b(?:main|master|production|release)\b/i,
  },
  {
    category: 'database_destructive',
    code: 'sql_drop_truncate',
    reason: '包含破坏性数据库删库/删表/清表语句',
    pattern: /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i,
  },
  {
    category: 'remote_script_exec',
    code: 'pipe_to_shell',
    reason: '从网络直接下载并管道执行脚本',
    pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
  },
  {
    category: 'system_destructive',
    code: 'system_power_or_disk',
    reason: '包含高危系统磁盘格式化或关机重启操作',
    pattern: /(?:^|[;&|]\s*)(?:mkfs(?:\.[a-z0-9]+)?|format\s+[a-z]:|dd\s+if=|shutdown\b|reboot\b)/i,
  },
  {
    category: 'publish_or_prune',
    code: 'publish_or_docker_prune',
    reason: '包含对外发布包或批量清理容器数据命令',
    pattern: /\b(?:npm\s+publish|docker\s+system\s+prune|chmod\s+-R\s+777)\b/i,
  },
];

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|[\\/])\.env(?:\.(?!example$|sample$|template$)[^\\/]+)?$/i,
  /(?:^|[\\/])\.ssh(?:[\\/]|$)/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /(?:^|[\\/])credentials(?:\.json)?$/i,
  /^[a-z]:[\\/]windows(?:[\\/]|$)/i,
  /^\/(?:etc|usr|bin|sbin|boot|root)(?:\/|$)/i,
];

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(candidatePath, rootPath) {
  const rel = path.relative(normalizeForCompare(rootPath), normalizeForCompare(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function extractCommandPaths(command) {
  const out = [];
  const text = String(command || '');
  const tokens = text.match(/(?:"[^"]+"|'[^']+'|[^\s;&|]+)/g) || [];
  for (const raw of tokens) {
    const token = raw.replace(/^['"]|['"]$/g, '');
    if (!token || token.startsWith('-')) continue;
    if (
      token.includes('..') ||
      /^[a-zA-Z]:[\\/]/.test(token) ||
      token.startsWith('/') ||
      token.startsWith('~/') ||
      token.includes('.env') ||
      token.includes('.ssh')
    ) {
      out.push(token);
    }
  }
  return out;
}

function resolveCandidatePath(rawPath, workDir) {
  const str = String(rawPath || '').trim();
  if (!str) return '';
  if (str.startsWith('~/')) {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    return home ? path.resolve(home, str.slice(2)) : str;
  }
  return workDir ? path.resolve(workDir, str) : path.resolve(str);
}

function checkSensitivePath(rawPath, resolvedPath) {
  const normalizedRaw = String(rawPath || '').replace(/\\/g, '/');
  const normalizedResolved = String(resolvedPath || '').replace(/\\/g, '/');
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalizedRaw) || re.test(normalizedResolved));
}

export function assessToolRisk(input = {}) {
  const toolName = String(input.toolName || input.tool || '').trim().toLowerCase();
  const command = String(input.command || '').trim();
  const args = Array.isArray(input.args) ? input.args.map((x) => String(x)).join(' ') : '';
  const fullCommand = [command, args].filter(Boolean).join(' ').trim();
  const workDir = input.workDir ? path.resolve(String(input.workDir)) : '';
  const allowedRoots = Array.isArray(input.allowedRoots) && input.allowedRoots.length > 0
    ? input.allowedRoots.filter(Boolean).map((p) => path.resolve(String(p)))
    : workDir
      ? [workDir]
      : [];

  const targetPaths = [
    ...(Array.isArray(input.targetPaths) ? input.targetPaths : []),
    ...(input.filePath ? [input.filePath] : []),
    ...(fullCommand ? extractCommandPaths(fullCommand) : []),
  ].filter(Boolean);

  for (const rawPath of targetPaths) {
    const resolved = resolveCandidatePath(rawPath, workDir);
    if (checkSensitivePath(rawPath, resolved)) {
      return {
        risk: 'high',
        category: 'sensitive_path',
        code: 'sensitive_file_access',
        reason: `涉及敏感配置或系统路径：${path.basename(resolved) || rawPath}`,
        fingerprint: `high:sensitive_path:${path.basename(resolved).toLowerCase() || 'system'}`,
        summary: fullCommand || `${toolName || 'file'} ${rawPath}`,
      };
    }

    if (allowedRoots.length > 0 && resolved) {
      const withinAllowed = allowedRoots.some((root) => isPathInsideRoot(resolved, root));
      if (!withinAllowed) {
        return {
          risk: 'high',
          category: 'out_of_bounds_path',
          code: 'outside_workspace',
          reason: `操作路径超出授权工作目录范围：${rawPath}`,
          fingerprint: `high:out_of_bounds:${path.dirname(resolved).toLowerCase()}`,
          summary: fullCommand || `${toolName || 'file'} ${rawPath}`,
        };
      }
    }
  }

  if (fullCommand) {
    for (const rule of HIGH_RISK_COMMAND_RULES) {
      if (rule.pattern.test(fullCommand)) {
        return {
          risk: 'high',
          category: rule.category,
          code: rule.code,
          reason: rule.reason,
          fingerprint: `high:${rule.category}:${rule.code}`,
          summary: fullCommand,
        };
      }
    }
  }

  if (READ_ONLY_TOOL_NAMES.has(toolName)) {
    return {
      risk: 'safe',
      category: 'read_only',
      code: 'read_only_tool',
      reason: '常规只读工具，静默放行',
      fingerprint: `safe:read:${toolName}`,
      summary: fullCommand || toolName,
    };
  }

  return {
    risk: 'safe',
    category: 'routine_operation',
    code: 'routine',
    reason: '工作目录内常规操作，静默放行',
    fingerprint: `safe:routine:${toolName || 'exec'}`,
    summary: fullCommand || toolName || 'routine',
  };
}

function truncateText(text, maxLen = 280) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function buildPermissionCard(req) {
  const safeCommand = redactSensitive(truncateText(req.command || req.summary || req.toolName, 360));
  const safeWorkDir = redactSensitive(truncateText(req.workDir || '当前工作目录', 200));
  const safeReason = redactSensitive(truncateText(req.reason || '检测到高危操作，需要人工确认', 180));
  const timeoutMinutes = Math.max(1, Math.round((req.timeoutMs || DEFAULT_PERMISSION_TIMEOUT_MS) / 60_000));

  const makeBtn = (suffix, label, type, decision) => ({
    tag: 'button',
    element_id: `perm_${suffix}_${String(req.requestId || 'x').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 8)}`,
    type,
    text: { tag: 'plain_text', content: label },
    behaviors: [
      {
        type: 'callback',
        value: {
          action: 'perm_decide',
          requestId: req.requestId,
          decision,
        },
      },
    ],
  });

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: '高危操作确认 · 请审批' },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements: [
        {
          tag: 'markdown',
          content: [
            `**风险原因**：${safeReason}`,
            `**待执行操作**：\`${safeCommand}\``,
            `**工作目录**：\`${safeWorkDir}\``,
            `**安全提示**：仅任务发起人或管理员可审批；超过 ${timeoutMinutes} 分钟未操作将自动拒绝。`,
          ].join('\n'),
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: [
            { tag: 'column', width: 'auto', elements: [makeBtn('once', '本次允许', 'primary', PERMISSION_DECISIONS.ALLOW_ONCE)] },
            { tag: 'column', width: 'auto', elements: [makeBtn('sess', '本会话同类放行', 'default', PERMISSION_DECISIONS.ALLOW_SESSION)] },
            { tag: 'column', width: 'auto', elements: [makeBtn('deny', '拒绝', 'danger', PERMISSION_DECISIONS.DENY)] },
          ],
        },
      ],
    },
  };
}

export function buildPermissionResolvedCard(req, resolution) {
  const allowed = Boolean(resolution?.allowed);
  const labelMap = {
    [PERMISSION_DECISIONS.ALLOW_ONCE]: '已允许执行（本次有效）',
    [PERMISSION_DECISIONS.ALLOW_SESSION]: '已允许执行（本会话同类操作自动放行）',
    [PERMISSION_DECISIONS.DENY]: '已拒绝执行',
    [PERMISSION_DECISIONS.TIMEOUT_DENY]: '审批超时已自动安全拒绝',
  };
  const statusText = labelMap[resolution?.decision] || (allowed ? '已放行' : '已拒绝');
  const safeCommand = redactSensitive(truncateText(req.command || req.summary || req.toolName, 260));

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: allowed ? 'green' : 'grey',
      title: { tag: 'plain_text', content: `高危操作审批 · ${statusText}` },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'small',
      elements: [
        {
          tag: 'markdown',
          content: [
            `**处理结果**：${statusText}`,
            `**操作内容**：\`${safeCommand}\``,
            resolution?.decidedBy ? `**审批人**：\`${resolution.decidedBy}\`` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
  };
}

function selectAcpOption(options = [], allowed, allowSession) {
  const list = Array.isArray(options) ? options : [];
  const preferredKinds = allowed
    ? allowSession
      ? ['allow_always', 'allow_once']
      : ['allow_once', 'allow_always']
    : ['reject_once', 'reject_always'];

  for (const kind of preferredKinds) {
    const found = list.find((opt) => opt?.kind === kind && opt?.optionId);
    if (found) {
      return { outcome: 'selected', optionId: found.optionId };
    }
  }
  return { outcome: 'cancelled' };
}

function extractAcpToolRequest(params = {}, context = {}) {
  const toolCall = params?.toolCall || {};
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};
  const locations = Array.isArray(toolCall.locations)
    ? toolCall.locations.map((loc) => loc?.path).filter(Boolean)
    : [];

  const command =
    rawInput.command ||
    rawInput.cmd ||
    (Array.isArray(rawInput.args) ? rawInput.args.join(' ') : '') ||
    (toolCall.kind === 'execute' ? toolCall.title : '') ||
    '';

  const filePath = rawInput.path || rawInput.filePath || rawInput.file_path || '';

  return {
    sessionId: params.sessionId || context.sessionId || '',
    chatId: context.chatId || params.sessionId || 'default',
    requesterOpenId: context.requesterOpenId || '',
    toolName: toolCall.kind || toolCall.title || 'acp_tool',
    command: String(command || ''),
    filePath: String(filePath || ''),
    targetPaths: locations,
    workDir: context.workDir || rawInput.cwd || '',
    allowedRoots: context.allowedRoots || [],
  };
}

function timingSafeBearerMatch(authHeader, expectedToken) {
  const prefix = 'Bearer ';
  if (typeof authHeader !== 'string' || !authHeader.startsWith(prefix)) return false;
  const actual = Buffer.from(authHeader.slice(prefix.length), 'utf8');
  const expected = Buffer.from(String(expectedToken || ''), 'utf8');
  if (actual.length !== expected.length || expected.length === 0) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export class PermissionGateServer {
  constructor(options = {}) {
    this.timeoutMs = Math.max(50, Number(options.timeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS));
    this.auditFilePath = options.auditFilePath || path.resolve(process.cwd(), 'data', 'permissions-audit.jsonl');
    this.isUserAllowed = typeof options.isUserAllowed === 'function' ? options.isUserAllowed : () => true;
    this.adminUserIds = new Set((Array.isArray(options.adminUserIds) ? options.adminUserIds : []).filter(Boolean));
    this.ownerAccess = options.ownerAccess || null;
    this.isAdminUser = typeof options.isAdminUser === 'function' ? options.isAdminUser : null;
    this.allowAnyWhitelistedApprover = Boolean(options.allowAnyWhitelistedApprover);
    this.sendCard = typeof options.sendCard === 'function' ? options.sendCard : null;
    this.patchCard = typeof options.patchCard === 'function' ? options.patchCard : null;
    this.onTimeoutDeny = typeof options.onTimeoutDeny === 'function' ? options.onTimeoutDeny : null;
    this.logger = options.logger || createNoopLogger();
    this.host = options.host || '127.0.0.1';
    this.port = Number.isInteger(options.port) ? options.port : 0;
    this.token = options.token || crypto.randomBytes(24).toString('hex');

    this._pending = new Map();
    this._settled = new Map();
    this._sessionAllowFingerprints = new Map();
    this._server = null;
    this._address = null;
  }

  _appendAudit(record) {
    try {
      fs.mkdirSync(path.dirname(this.auditFilePath), { recursive: true });
      const safeRecord = redactSensitive({
        ts: new Date().toISOString(),
        ...record,
      });
      fs.appendFileSync(this.auditFilePath, `${JSON.stringify(safeRecord)}\n`, 'utf8');
    } catch (err) {
      this.logger.warn('写入权限审计日志失败', { error: redactSensitive(err?.message || String(err)) });
    }
  }

  _getSessionKey(req) {
    return String(req.sessionKey || req.chatId || req.sessionId || 'default');
  }

  _hasSessionAllow(sessionKey, fingerprint) {
    return Boolean(this._sessionAllowFingerprints.get(sessionKey)?.has(fingerprint));
  }

  _grantSessionAllow(sessionKey, fingerprint) {
    if (!fingerprint) return;
    let set = this._sessionAllowFingerprints.get(sessionKey);
    if (!set) {
      set = new Set();
      this._sessionAllowFingerprints.set(sessionKey, set);
    }
    set.add(fingerprint);
  }

  clearSessionApprovals(sessionKey) {
    this._sessionAllowFingerprints.delete(String(sessionKey || ''));
  }

  getPendingCount() {
    return this._pending.size;
  }

  canApprove(operatorOpenId, pendingReq) {
    const op = String(operatorOpenId || '').trim();
    if (!op) {
      return { ok: false, reason: 'missing_operator' };
    }
    if (!this.isUserAllowed(op)) {
      return { ok: false, reason: 'not_in_allowlist' };
    }
    if (
      this.adminUserIds.has(op) ||
      Boolean(this.isAdminUser?.(op)) ||
      Boolean(this.ownerAccess?.isCodeApprover?.(op)) ||
      Boolean(this.ownerAccess?.isOwner?.(op))
    ) {
      return { ok: true, reason: 'admin' };
    }
    if (pendingReq.requesterOpenId) {
      if (pendingReq.requesterOpenId === op) {
        return { ok: true, reason: 'requester' };
      }
      if (!this.allowAnyWhitelistedApprover) {
        return { ok: false, reason: 'not_requester' };
      }
    }
    return { ok: true, reason: 'allowlisted' };
  }

  async requestPermission(request = {}) {
    const assessment = assessToolRisk(request);
    const sessionKey = this._getSessionKey(request);

    if (assessment.risk === 'safe') {
      return {
        allowed: true,
        decision: 'auto_allow_safe',
        silent: true,
        assessment,
      };
    }

    if (this._hasSessionAllow(sessionKey, assessment.fingerprint)) {
      this._appendAudit({
        event: 'session_auto_allow',
        sessionKey,
        chatId: request.chatId || '',
        fingerprint: assessment.fingerprint,
        summary: assessment.summary,
      });
      return {
        allowed: true,
        decision: PERMISSION_DECISIONS.ALLOW_SESSION,
        silent: true,
        assessment,
      };
    }

    const requestId = `perm_${crypto.randomBytes(6).toString('hex')}`;
    const timeoutMs = Math.max(50, Number(request.timeoutMs ?? this.timeoutMs));
    const entry = {
      requestId,
      sessionKey,
      chatId: String(request.chatId || ''),
      requesterOpenId: String(request.requesterOpenId || ''),
      toolName: String(request.toolName || ''),
      command: String(request.command || ''),
      summary: assessment.summary,
      workDir: String(request.workDir || ''),
      reason: assessment.reason,
      category: assessment.category,
      fingerprint: assessment.fingerprint,
      timeoutMs,
      createdAt: Date.now(),
      messageId: '',
      timer: null,
      resolve: null,
    };

    const card = buildPermissionCard(entry);

    const decisionPromise = new Promise((resolve) => {
      entry.resolve = resolve;
    });

    this._pending.set(requestId, entry);

    entry.timer = setTimeout(() => {
      void this._settlePending(requestId, {
        allowed: false,
        decision: PERMISSION_DECISIONS.TIMEOUT_DENY,
        decidedBy: 'system:timeout',
        reason: `超过 ${timeoutMs}ms 未审批，已自动安全拒绝`,
      });
    }, timeoutMs);

    if (this.sendCard && entry.chatId) {
      try {
        const sent = await this.sendCard(entry.chatId, card, entry);
        entry.messageId = sent?.data?.message_id || sent?.message_id || '';
      } catch (err) {
        this.logger.error('发送飞书高危审批卡失败，自动安全拒绝', {
          requestId,
          chatId: entry.chatId,
          error: redactSensitive(err?.message || String(err)),
        });
        await this._settlePending(requestId, {
          allowed: false,
          decision: PERMISSION_DECISIONS.DENY,
          decidedBy: 'system:send_failed',
          reason: '审批卡片发送失败，已安全拒绝',
        });
      }
    }

    const resolution = await decisionPromise;
    return {
      ...resolution,
      requestId,
      silent: false,
      assessment,
    };
  }

  async _settlePending(requestId, resolution) {
    const entry = this._pending.get(requestId);
    if (!entry) return null;

    this._pending.delete(requestId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    if (resolution.decision === PERMISSION_DECISIONS.ALLOW_SESSION && resolution.allowed) {
      this._grantSessionAllow(entry.sessionKey, entry.fingerprint);
    }

    const finalResult = {
      requestId,
      allowed: Boolean(resolution.allowed),
      decision: resolution.decision,
      decidedBy: resolution.decidedBy || '',
      reason: resolution.reason || '',
      decidedAt: Date.now(),
    };

    this._settled.set(requestId, finalResult);
    if (this._settled.size > 500) {
      const oldestKey = this._settled.keys().next().value;
      if (oldestKey) this._settled.delete(oldestKey);
    }

    this._appendAudit({
      event: 'decision',
      requestId,
      chatId: entry.chatId,
      sessionKey: entry.sessionKey,
      requesterOpenId: entry.requesterOpenId,
      decidedBy: finalResult.decidedBy,
      decision: finalResult.decision,
      allowed: finalResult.allowed,
      fingerprint: entry.fingerprint,
      summary: entry.summary,
    });

    if (resolution.decision === PERMISSION_DECISIONS.TIMEOUT_DENY) {
      if (this.patchCard && entry.messageId) {
        await Promise.resolve(this.patchCard(entry.messageId, buildPermissionResolvedCard(entry, finalResult))).catch(
          () => {},
        );
      }
      if (this.onTimeoutDeny) {
        await Promise.resolve(this.onTimeoutDeny({ ...entry, resolution: finalResult })).catch(() => {});
      }
    }

    entry.resolve(finalResult);
    return { entry, resolution: finalResult };
  }

  handleCardAction(act = {}) {
    const value = act?.value || {};
    const requestId = String(value.requestId || '').trim();
    const decision = String(value.decision || '').trim();
    const operatorOpenId = String(act?.operatorOpenId || '').trim();

    if (!requestId) {
      return {
        ok: false,
        toast: { type: 'warning', content: '无效的审批请求标识' },
      };
    }

    const pending = this._pending.get(requestId);
    if (!pending) {
      const settled = this._settled.get(requestId);
      const hint =
        settled?.decision === PERMISSION_DECISIONS.TIMEOUT_DENY
          ? '该审批已超时并自动拒绝'
          : '该审批已处理完毕，请勿重复点击';
      return {
        ok: false,
        alreadySettled: true,
        toast: { type: 'info', content: hint },
      };
    }

    const auth = this.canApprove(operatorOpenId, pending);
    if (!auth.ok) {
      this._appendAudit({
        event: 'unauthorized_attempt',
        requestId,
        chatId: pending.chatId,
        requesterOpenId: pending.requesterOpenId,
        operatorOpenId,
        attemptedDecision: decision,
        denyReason: auth.reason,
        fingerprint: pending.fingerprint,
      });
      return {
        ok: false,
        denied: true,
        reason: auth.reason,
        toast: {
          type: 'warning',
          content:
            auth.reason === 'not_requester'
              ? '无权审批他人发起的高危操作（仅发起人或管理员可点击）'
              : '你不在允许审批的成员白名单中',
        },
      };
    }

    const validDecisions = new Set([
      PERMISSION_DECISIONS.ALLOW_ONCE,
      PERMISSION_DECISIONS.ALLOW_SESSION,
      PERMISSION_DECISIONS.DENY,
    ]);
    if (!validDecisions.has(decision)) {
      return {
        ok: false,
        toast: { type: 'warning', content: '不支持的审批动作' },
      };
    }

    const allowed = decision !== PERMISSION_DECISIONS.DENY;
    const finalResolution = {
      allowed,
      decision,
      decidedBy: operatorOpenId,
      reason: allowed ? '人工审批通过' : '人工审批拒绝',
    };

    void this._settlePending(requestId, finalResolution);

    const toastText =
      decision === PERMISSION_DECISIONS.ALLOW_SESSION
        ? '已允许，本会话同类操作将自动放行'
        : allowed
          ? '已允许本次执行'
          : '已拒绝该高危操作';

    return {
      ok: true,
      allowed,
      decision,
      toast: { type: allowed ? 'success' : 'info', content: toastText },
      card: {
        type: 'raw',
        data: buildPermissionResolvedCard(pending, finalResolution),
      },
    };
  }

  createAcpPermissionHandler(resolveContext = () => ({})) {
    return async (ctx) => {
      const params = ctx?.params || ctx || {};
      const resolvedCtx = typeof resolveContext === 'function' ? await resolveContext(params) : resolveContext || {};
      const normalizedReq = extractAcpToolRequest(params, resolvedCtx);
      const result = await this.requestPermission(normalizedReq);
      return {
        outcome: selectAcpOption(
          params.options,
          result.allowed,
          result.decision === PERMISSION_DECISIONS.ALLOW_SESSION,
        ),
      };
    };
  }

  attachToAcpClientApp(clientApp, resolveContext = () => ({})) {
    if (!clientApp || typeof clientApp.onRequest !== 'function') {
      throw new Error('attachToAcpClientApp 需要有效的 ACP ClientApp 实例');
    }
    clientApp.onRequest(CLIENT_METHODS.session_request_permission, this.createAcpPermissionHandler(resolveContext));
    return clientApp;
  }

  async start() {
    if (this._server) {
      return this.getHookConnectionInfo();
    }

    this._server = http.createServer((req, res) => {
      void this._handleHttpRequest(req, res);
    });

    await new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen(this.port, this.host, () => {
        this._server.off('error', reject);
        resolve();
      });
    });

    this._address = this._server.address();
    return this.getHookConnectionInfo();
  }

  getHookConnectionInfo() {
    const port = this._address && typeof this._address === 'object' ? this._address.port : this.port;
    return {
      host: this.host,
      port,
      url: `http://${this.host}:${port}/hook/pre-tool-use`,
      token: this.token,
    };
  }

  getHookEnv(baseEnv = process.env) {
    const info = this.getHookConnectionInfo();
    const existing = String(baseEnv?.NO_PROXY || baseEnv?.no_proxy || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const seen = new Set(existing.map((item) => item.toLowerCase()));
    for (const host of ['127.0.0.1', 'localhost', '::1', info.host]) {
      const clean = String(host || '').trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        existing.push(clean);
        seen.add(clean.toLowerCase());
      }
    }
    const mergedNoProxy = existing.join(',');
    return {
      FEISHU_PERM_HOOK_URL: info.url,
      FEISHU_PERM_HOOK_TOKEN: info.token,
      NO_PROXY: mergedNoProxy,
      no_proxy: mergedNoProxy,
    };
  }

  async _handleHttpRequest(req, res) {
    const sendJson = (status, body) => {
      const raw = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(raw),
      });
      res.end(raw);
    };

    if (req.method !== 'POST' || (req.url !== '/hook/pre-tool-use' && req.url !== '/permission')) {
      sendJson(404, { error: 'not_found' });
      return;
    }

    if (!timingSafeBearerMatch(req.headers.authorization, this.token)) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_HOOK_BODY_BYTES) {
          sendJson(413, { error: 'payload_too_large' });
          return;
        }
        chunks.push(chunk);
      }
    } catch {
      sendJson(400, { error: 'stream_error' });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      sendJson(400, { error: 'invalid_json' });
      return;
    }

    try {
      const result = await this.requestPermission(payload);
      sendJson(200, {
        decision: result.allowed ? 'allow' : 'deny',
        allowed: result.allowed,
        code: result.decision,
        silent: result.silent,
        requestId: result.requestId || '',
        reason: result.reason || result.assessment?.reason || '',
      });
    } catch (err) {
      sendJson(500, {
        decision: 'deny',
        allowed: false,
        error: redactSensitive(err?.message || String(err)),
      });
    }
  }

  async stop() {
    const pendingIds = Array.from(this._pending.keys());
    for (const id of pendingIds) {
      await this._settlePending(id, {
        allowed: false,
        decision: PERMISSION_DECISIONS.DENY,
        decidedBy: 'system:shutdown',
        reason: '审批服务关闭，待决请求已安全拒绝',
      });
    }

    if (this._server) {
      const server = this._server;
      this._server = null;
      this._address = null;
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
  }
}

export function createPermissionGatePlugin({ gate }) {
  return {
    commands: {},
    cardActions: {
      perm_decide: (act) => gate.handleCardAction(act),
    },
    hooks: {
      acpMethod: CLIENT_METHODS.session_request_permission,
      createAcpPermissionHandler: (resolveContext) => gate.createAcpPermissionHandler(resolveContext),
      attachToAcpClientApp: (clientApp, resolveContext) => gate.attachToAcpClientApp(clientApp, resolveContext),
      getHookEnv: () => gate.getHookEnv(),
    },
  };
}
