import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { redactSensitive } from '../logger.mjs';
import { buildOverseasCliProxyEnv } from '../infra/network-proxy.mjs';
import { getHarnessLabel } from './labels.mjs';
import { extractStructuredFromText } from './structured-output.mjs';
import {
  assertSafeCliToken,
  canonicalizeHarnessId,
  resolveModelExecutionSpec,
} from './model-catalog.mjs';
import {
  buildSanitizedProbeEnv,
  DIRECT_API_PROVIDER_SPECS,
  getExpandedSearchDirs,
  getHarnessDescriptor,
  hasEnvVar,
  isZhipuEndpointUrl,
  loadCustomHarnessesConfig,
  resolveBinaryFromPath,
  sanitizeDeadLocalProxyEnv,
} from './registry.mjs';

const VALID_MODES = new Set(['chat', 'plan', 'edit']);

const QUOTA_EXHAUSTED_RE =
  /(?:\b429\b|quota|rate[\s_-]?limit|rate[\s_-]?limit[\s_-]?exceeded|usage[\s_-]?limit|hit\s+your\s+[^\n.]{0,40}limit|plan[\s_-]?limit|spending[\s_-]?limit|resource[\s_-]?exhausted|exhausted|insufficient[\s_-]?(?:quota|balance|funds|credits?)|insufficient|too\s+many\s+requests|account[\s_-]?overdue|credit[\s_-]?(?:limit|exhausted|depleted|insufficient)|billing[\s_-]?(?:limit|hard[\s_-]?limit|exceeded)|额度|配额|余额不足|欠费|限流|频率限制|超出限制)/i;

const AUTH_REQUIRED_RE =
  /(?:\b401\b|unauthorized|unauthenticated|not\s+authenticated|authentication[\s_-]*(?:required|failed|error)|failed\s+to\s+authenticate|login\s+reached\s+its\s+time\s+limit|sign\s+in\s+again|auth\s+login|opening\s+authentication\s+page|manual\s+authorization\s+is\s+required|authorization\s+is\s+required|interactive\s+terminal\s+to\s+log\s*in|please\s+run\s+[^\n.]{0,60}to\s+log\s*in|not\s+logged\s+in|please\s+log\s*in|login\s+required|sign\s+in\s+required|re-?authenticate|invalid[\s_-]*api[\s_-]*key|missing[\s_-]*api[\s_-]*key|api[\s_-]*key[\s\S]{0,40}(?:missing|invalid|required|not\s+set|not\s+found)|token\s+expired|expired\s+token|invalid\s+token|credentials?\s+(?:not\s+found|missing|expired|invalid)|未登录|请先登录|需要登录|登录已过期|认证失败|鉴权失败|未配置.*(?:key|密钥)|无效.*(?:key|密钥))/i;

const UNSUPPORTED_FLAG_RE =
  /(?:unknown\s+option|unrecognized\s+(?:option|argument|flag)|unexpected\s+argument|no\s+such\s+option|invalid\s+option|cannot\s+be\s+used\s+with|flag\s+provided\s+but\s+not\s+defined|not\s+recognized)/i;

const RESUME_MODEL_CONFLICT_RE =
  /(?:cannot\s+(?:change|override|switch)\s+model|model\s+(?:cannot|can't)\s+be\s+changed|resume[\s\S]{0,40}model|model[\s\S]{0,40}resume|incompatible\s+model\s+for\s+session)/i;

const READONLY_GUARD_PREFIX =
  '[严格只读模式：禁止修改、创建或删除目标目录中的任何文件，禁止执行写入/提交/重置类命令，仅读取分析并输出结论]\n\n';

const NATIVE_PLAN_MODE_IDS = new Set([
  'agy',
  'codex',
  'claude',
  'gemini',
  'opencode',
  'qwen',
  'cursor-agent',
  'cline',
  'roo',
  'cn',
  'codebuff',
  'zcode',
  'comate',
]);

const PURE_API_PROVIDER_IDS = new Set([
  'siliconflow',
  'dashscope',
  'moonshot',
  'minimax',
  'hunyuan',
  'stepfun',
  'openrouter',
  'bl',
]);

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

const STDERR_NOISE_LINE_RE =
  /(?:TERM=dumb|256-color|Ripgrep is not available|MCP server .* failed to connect|DeprecationWarning|node --trace-deprecation|Basic terminal detected|Passing args to a child process with shell option true)/i;

function formatCleanErrorSummary(rawText, maxChars = 500) {
  const stripped = stripAnsi(String(rawText || '')).trim();
  if (!stripped) return '';
  const rawLines = stripped.split(/\r?\n/);
  const filteredLines = rawLines.filter((line) => {
    const t = line.trim();
    if (!t) return false;
    return !STDERR_NOISE_LINE_RE.test(t);
  });
  const effective = (filteredLines.length > 0 ? filteredLines.join('\n') : stripped).trim();
  if (effective.length <= maxChars) return effective;
  const headLen = Math.min(200, Math.floor(maxChars * 0.4));
  const tailLen = Math.max(100, maxChars - headLen - 5);
  return `${effective.slice(0, headLen)}\n...\n${effective.slice(-tailLen)}`;
}

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;

export function buildSanitizedChildEnv(baseEnv = process.env) {
  return buildSanitizedProbeEnv(baseEnv);
}

export { sanitizeDeadLocalProxyEnv };

export function isWindowsBatchPath(filePath) {
  return /\.(?:cmd|bat)$/i.test(String(filePath || '').trim());
}

export function escapeWindowsCmdArg(arg) {
  const str = String(arg ?? '');
  if (/[\0\r\n]/.test(str)) {
    throw new Error('安全拦截：Windows 批处理调用参数包含非法换行或空字节');
  }
  if (str === '') return '""';
  if (/^[A-Za-z0-9._:/\\=@-]+$/.test(str)) return str;

  const msvcQuoted = `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  if (/[&|<>()%!^]/.test(str)) {
    return msvcQuoted.replace(/[()!^"<>&|%]/g, '^$&');
  }
  return msvcQuoted;
}

export function killProcessTree(pid, options = {}) {
  const platform = options.platform || process.platform;
  const spawnFn = options.spawnImpl || spawn;

  return new Promise((resolve) => {
    if (!pid || pid <= 0) {
      resolve();
      return;
    }
    if (platform === 'win32') {
      try {
        const killer = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        if (!killer || typeof killer.on !== 'function') {
          resolve();
          return;
        }
        killer.on('error', () => resolve());
        killer.on('close', () => resolve());
      } catch {
        resolve();
      }
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
    resolve();
  });
}

export function detectQuotaExhausted(text) {
  return QUOTA_EXHAUSTED_RE.test(String(text || ''));
}

export function detectAuthRequired(text) {
  return AUTH_REQUIRED_RE.test(String(text || ''));
}

export function tokenizeCommandTemplate(template) {
  const raw = String(template || '').trim();
  if (!raw) return [];
  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length && raw[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function getBinaryStem(binaryPathOrName) {
  const base = path.basename(String(binaryPathOrName || '').replace(/\\/g, '/')).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/i, '');
}

function detectStructuredJsonArgs(args = []) {
  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] || '');
    if (tok === '--json' || tok === '--mode=json') return true;
    if (
      (tok === '--output-format' || tok === '-o' || tok === '--mode' || tok === '--format' || tok === '--output') &&
      /^(?:json|stream-json|streaming-json|json-stream|ndjson)$/i.test(String(args[i + 1] || ''))
    ) {
      return true;
    }
    if (/^--(?:output-format|format|output)=(?:json|stream-json|streaming-json)$/i.test(tok)) {
      return true;
    }
  }
  return false;
}

function buildCustomCliSpec({
  defaultBin,
  argTokens,
  normalizedMode,
  finalPrompt,
  mdl,
  eff,
  sid,
  stdinPrompt = false,
  specMeta,
}) {
  let hasPlaceholder = false;
  let promptArgIndex = -1;
  const args = [];

  for (const token of argTokens) {
    let replaced = token;
    if (replaced.includes('{mode}')) {
      replaced = replaced.split('{mode}').join(normalizedMode);
    }
    if (replaced.includes('{model}')) {
      replaced = replaced.split('{model}').join(mdl);
    }
    if (replaced.includes('{effort}')) {
      replaced = replaced.split('{effort}').join(eff);
    }
    if (replaced.includes('{session}')) {
      replaced = replaced.split('{session}').join(sid);
    }
    if (replaced.includes('{prompt}')) {
      hasPlaceholder = true;
      if (replaced === '{prompt}') {
        promptArgIndex = args.length;
      }
      replaced = replaced.split('{prompt}').join(finalPrompt);
    }
    args.push(replaced);
  }

  if (stdinPrompt && !hasPlaceholder) {
    return {
      defaultBin,
      args,
      promptArgIndex: -1,
      promptTransport: 'stdin',
      effectivePrompt: finalPrompt,
      hasExplicitPromptPlaceholder: false,
      structuredJsonStdout: detectStructuredJsonArgs(args),
      ...specMeta,
    };
  }

  if (!hasPlaceholder) {
    promptArgIndex = args.length;
    args.push(finalPrompt);
  }

  return {
    defaultBin,
    args,
    promptArgIndex,
    promptTransport: 'arg',
    effectivePrompt: finalPrompt,
    hasExplicitPromptPlaceholder: hasPlaceholder,
    structuredJsonStdout: detectStructuredJsonArgs(args),
    ...specMeta,
  };
}

const ATTACHMENT_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/**
 * 规整附件本地绝对路径：去空、去重、拒绝含换行或控制字符的路径（防命令行注入）。
 */
export function normalizeAttachmentPaths(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const p = String(raw ?? '').trim();
    if (!p || /[\u0000-\u001f]/.test(p)) continue;
    if (!path.isAbsolute(p)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

export function isImageAttachmentPath(filePath) {
  return ATTACHMENT_IMAGE_EXT_RE.test(String(filePath || ''));
}

/**
 * 按各家 CLI 的正规方式挂附件：
 * - Codex：图片走原生 `--image <FILE>`（必须放在其余 flag 之前，避免可变参数吞掉提示词）；非图片靠提示词里的路径 + 只读沙箱读取。
 * - Claude Code / Antigravity：没有图片参数，用 `--add-dir <附件所在目录>` 放行读取，模型再用自带读文件工具看图读文件。
 */
function applyAttachmentArgs(id, args, promptArgIndex, attachments) {
  const files = normalizeAttachmentPaths(attachments);
  if (files.length === 0) return { args, promptArgIndex };
  if (id === 'codex') {
    const images = files.filter(isImageAttachmentPath);
    if (images.length === 0) return { args, promptArgIndex };
    const execIdx = args.indexOf('exec');
    if (execIdx < 0) return { args, promptArgIndex };
    // `exec resume <sid>` 时插在 sid 之后；否则紧跟 exec。
    const insertAt = args[execIdx + 1] === 'resume' ? execIdx + 3 : execIdx + 1;
    const imageArgs = images.flatMap((p) => ['--image', p]);
    const next = [...args.slice(0, insertAt), ...imageArgs, ...args.slice(insertAt)];
    const shifted = promptArgIndex >= insertAt ? promptArgIndex + imageArgs.length : promptArgIndex;
    return { args: next, promptArgIndex: shifted };
  }
  if (id === 'claude' || id === 'agy') {
    const dirs = [...new Set(files.map((p) => path.dirname(p)))];
    const dirArgs = dirs.flatMap((d) => ['--add-dir', d]);
    // 追加在末尾：prompt 位置不变，且 Claude 的 `--add-dir <dirs...>` 可变参数后面不会再有位置参数。
    return { args: [...args, ...dirArgs], promptArgIndex };
  }
  return { args, promptArgIndex };
}

/**
 * Build canonical non-interactive command & argument list for a harness + mode.
 */
export function buildHarnessArgs(options = {}) {
  const spec = buildHarnessArgsBase(options);
  const attachments = normalizeAttachmentPaths(options.attachments);
  if (attachments.length === 0 || !spec || !Array.isArray(spec.args)) return spec;
  const effectiveId = canonicalizeHarnessId(spec.effectiveHarnessId || options.harnessId);
  if (options.customHarnessEntry && options.customHarnessEntry.kind === 'custom-cli') return spec;
  const applied = applyAttachmentArgs(effectiveId, spec.args, spec.promptArgIndex, attachments);
  return { ...spec, args: applied.args, promptArgIndex: applied.promptArgIndex };
}

function buildHarnessArgsBase({
  harnessId,
  mode = 'chat',
  prompt = '',
  nativeSessionId = '',
  model = '',
  effort = '',
  schemaPath = '',
  customCmd = '',
  customHarnessEntry = null,
  carrier = '',
  discoveredModels = null,
  useFallback = false,
  preferJsonMode = false,
  binaryHint = '',
  isGroup = false,
  allowEdits = undefined,
  strictReadonly = false,
} = {}) {
  const rawId = canonicalizeHarnessId(harnessId);
  const id = rawId === 'cursor' ? 'cursor-agent' : rawId;
  const normalizedMode = String(mode || 'chat').trim().toLowerCase();
  if (!VALID_MODES.has(normalizedMode)) {
    throw new Error(`不支持的运行模式：${mode}（仅支持 chat / plan / edit）`);
  }
  // 群聊只读，或豆包本机技能转交（strictReadonly）：不依赖用户自己的 CLI 配置，显式加各家只读开关。
  const enforceGroupReadonly = Boolean((isGroup || strictReadonly) && allowEdits === false && normalizedMode !== 'edit');

  const textPrompt = String(prompt ?? '');
  const sid = assertSafeCliToken(nativeSessionId, '会话 ID');
  const rawModel = assertSafeCliToken(model, '模型名称');
  const rawEffort = assertSafeCliToken(effort, '思考档位');
  const schema = String(schemaPath || '').trim();
  const binStem = getBinaryStem(binaryHint);

  if (id === 'ark-coding-plan') {
    const selectedCarrier = String(carrier || 'opencode').trim().toLowerCase();
    const allowedCarriers = new Set(['arkcli', 'opencode', 'claude', 'codex']);
    const effectiveCarrier = allowedCarriers.has(selectedCarrier) ? selectedCarrier : 'opencode';
    const effectiveModel = rawModel || 'ark-code-latest';
    const delegated = buildHarnessArgs({
      harnessId: effectiveCarrier,
      mode: normalizedMode,
      prompt: textPrompt,
      nativeSessionId: sid,
      model: effectiveModel,
      effort: rawEffort,
      schemaPath: schema,
      discoveredModels,
      useFallback,
      preferJsonMode,
      binaryHint,
      isGroup,
      allowEdits,
      strictReadonly,
    });
    return {
      ...delegated,
      effectiveHarnessId: effectiveCarrier,
      carrier: effectiveCarrier,
      resolvedModel: delegated.resolvedModel || effectiveModel,
    };
  }

  const modelSpec = resolveModelExecutionSpec(id, {
    model: rawModel,
    effort: rawEffort,
    discoveredModels,
  });
  const mdl = modelSpec.cliModel;
  const eff = modelSpec.cliEffort;
  const rawEffortLower = rawEffort.toLowerCase();
  const directEffort = eff || (['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(rawEffortLower) ? rawEffortLower : '');
  const specMeta = {
    resolvedModel: mdl,
    resolvedEffort: eff,
    effortDegraded: Boolean(modelSpec.effortDegraded),
    supportsModelChangeOnResume: Boolean(modelSpec.supportsModelChangeOnResume),
  };

  const withJsonFlag = (ret) => ({
    ...ret,
    structuredJsonStdout:
      ret.structuredJsonStdout !== undefined ? ret.structuredJsonStdout : detectStructuredJsonArgs(ret.args),
  });

  if (customHarnessEntry && customHarnessEntry.kind === 'custom-cli') {
    const templateTokens = tokenizeCommandTemplate(customHarnessEntry.argsTemplate);
    const defaultBin = customHarnessEntry.binPath || templateTokens[0] || id;
    const argTokens = customHarnessEntry.binPath ? templateTokens : templateTokens.slice(1);
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    return buildCustomCliSpec({
      defaultBin,
      argTokens,
      normalizedMode,
      finalPrompt,
      mdl: mdl || customHarnessEntry.defaultModel || '',
      eff,
      sid,
      stdinPrompt: Boolean(customHarnessEntry.stdinPrompt),
      specMeta,
    });
  }

  if (id === 'arkcli') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    if (useFallback) {
      const args = ['-p', finalPrompt];
      if (mdl) args.push('--model', mdl);
      return withJsonFlag({
        defaultBin: 'arkcli',
        args,
        promptArgIndex: 1,
        promptTransport: 'arg',
        effectivePrompt: finalPrompt,
        ...specMeta,
      });
    }
    if (normalizedMode === 'plan') {
      const args = ['-p', finalPrompt, '--mode', 'plan', '--output-format', 'json'];
      if (mdl) args.push('--model', mdl);
      return withJsonFlag({
        defaultBin: 'arkcli',
        args,
        promptArgIndex: 1,
        promptTransport: 'arg',
        effectivePrompt: finalPrompt,
        canFallback: true,
        ...specMeta,
      });
    }
    if (normalizedMode === 'edit') {
      const args = [];
      if (sid) args.push('--resume', sid);
      const promptIdx = args.length + 1;
      args.push('-p', textPrompt, '--mode', 'accept-edits', '--output-format', 'json');
      if (mdl) args.push('--model', mdl);
      return withJsonFlag({
        defaultBin: 'arkcli',
        args,
        promptArgIndex: promptIdx,
        promptTransport: 'arg',
        canFallback: true,
        ...specMeta,
      });
    }
    const args = [];
    if (sid) args.push('--resume', sid);
    const promptIdx = args.length + 1;
    args.push('-p', textPrompt, '--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'arkcli',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      canFallback: true,
      ...specMeta,
    });
  }

  if (id === 'agy') {
    // 只读（chat / plan）必须靠 --mode plan 生效。实测 agy 同时带 --disable-slash-commands 时会提示
    // "--mode plan has no effect while slash command expansion is disabled"，并真的去改文件，所以只读模式绝不能加它。
    // 为防止以 / 开头的原话被当成斜杠命令，给这类提示词加一句前缀。
    const readonlyPrompt = /^\s*\//.test(textPrompt) ? `（以下是用户原话，不是斜杠命令）\n${textPrompt}` : textPrompt;
    if (normalizedMode === 'plan') {
      const args = ['--print', readonlyPrompt, '--mode', 'plan', '--output-format', 'json'];
      if (schema) args.push('--json-schema', schema);
      if (mdl) args.push('--model', mdl);
      if (eff) args.push('--effort', eff);
      return withJsonFlag({ defaultBin: 'agy', args, promptArgIndex: 1, promptTransport: 'arg', ...specMeta });
    }
    if (normalizedMode === 'edit') {
      const args = [];
      if (sid) args.push('--conversation', sid);
      const promptIdx = args.length + 1;
      args.push('--print', textPrompt, '--mode', 'accept-edits', '--output-format', 'json');
      if (mdl) args.push('--model', mdl);
      if (eff) args.push('--effort', eff);
      return withJsonFlag({ defaultBin: 'agy', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
    }
    const args = [];
    if (sid) args.push('--conversation', sid);
    const promptIdx = args.length + 1;
    args.push('--print', readonlyPrompt, '--mode', 'plan', '--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    if (eff) args.push('--effort', eff);
    return withJsonFlag({ defaultBin: 'agy', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'codex') {
    if (normalizedMode === 'plan') {
      const args = ['exec', '--json', '--skip-git-repo-check'];
      if (mdl) args.push('-m', mdl);
      if (eff) args.push('-c', `model_reasoning_effort=${eff}`);
      const promptIdx = args.length;
      args.push(textPrompt);
      return withJsonFlag({ defaultBin: 'codex', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
    }
    if (normalizedMode === 'edit') {
      const args = sid
        ? ['exec', 'resume', sid, '--json']
        : ['exec', '--json', '--sandbox', 'workspace-write'];
      if (mdl) args.push('-m', mdl);
      if (eff) args.push('-c', `model_reasoning_effort=${eff}`);
      const promptIdx = args.length;
      args.push(textPrompt);
      return withJsonFlag({ defaultBin: 'codex', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
    }
    const args = sid
      ? ['exec', 'resume', sid, '--json', '--skip-git-repo-check']
      : ['exec', '--json', '--skip-git-repo-check'];
    if (enforceGroupReadonly && !sid) args.push('--sandbox', 'read-only');
    if (mdl) args.push('-m', mdl);
    if (eff) args.push('-c', `model_reasoning_effort=${eff}`);
    const promptIdx = args.length;
    args.push(textPrompt);
    return withJsonFlag({ defaultBin: 'codex', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'claude') {
    const formatArgs = useFallback ? ['--output-format', 'json'] : ['--output-format', 'stream-json', '--verbose'];
    if (normalizedMode === 'plan') {
      const args = ['-p', textPrompt, '--permission-mode', 'plan', ...formatArgs];
      if (mdl) args.push('--model', mdl);
      if (eff) args.push('--effort', eff);
      return withJsonFlag({
        defaultBin: 'claude',
        args,
        promptArgIndex: 1,
        promptTransport: 'arg',
        canFallback: !useFallback,
        ...specMeta,
      });
    }
    if (normalizedMode === 'edit') {
      const args = ['-p', textPrompt];
      if (sid) args.push('--resume', sid);
      args.push('--permission-mode', 'acceptEdits', ...formatArgs);
      if (mdl) args.push('--model', mdl);
      if (eff) args.push('--effort', eff);
      return withJsonFlag({
        defaultBin: 'claude',
        args,
        promptArgIndex: 1,
        promptTransport: 'arg',
        canFallback: !useFallback,
        ...specMeta,
      });
    }
    const args = ['-p', textPrompt];
    if (sid) args.push('--resume', sid);
    if (enforceGroupReadonly) args.push('--permission-mode', 'plan');
    args.push(...formatArgs);
    if (mdl) args.push('--model', mdl);
    if (eff) args.push('--effort', eff);
    return withJsonFlag({
      defaultBin: 'claude',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      canFallback: !useFallback,
      ...specMeta,
    });
  }

  if (id === 'gemini') {
    if (normalizedMode === 'plan') {
      const args = ['-p', textPrompt, '--approval-mode=plan', '--skip-trust', '--output-format', 'json'];
      if (mdl) args.push('-m', mdl);
      return withJsonFlag({ defaultBin: 'gemini', args, promptArgIndex: 1, promptTransport: 'arg', ...specMeta });
    }
    if (normalizedMode === 'edit') {
      const args = [];
      if (sid) args.push('-r', sid);
      const promptIdx = args.length + 1;
      args.push('-p', textPrompt, '--approval-mode=auto_edit', '--skip-trust', '--output-format', 'json');
      if (mdl) args.push('-m', mdl);
      return withJsonFlag({ defaultBin: 'gemini', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
    }
    const args = [];
    if (sid) args.push('-r', sid);
    const promptIdx = args.length + 1;
    args.push('-p', textPrompt);
    if (enforceGroupReadonly) args.push('--approval-mode=plan');
    args.push('--skip-trust', '--output-format', 'json');
    if (mdl) args.push('-m', mdl);
    return withJsonFlag({ defaultBin: 'gemini', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'pi') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = useFallback ? ['--print'] : ['--print', '--mode=json'];
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'pi',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: !useFallback,
      ...specMeta,
    });
  }

  if (id === 'omp') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = [];
    if (sid && normalizedMode !== 'plan' && !useFallback) args.push('-r', sid);
    args.push('-p');
    if (preferJsonMode && !useFallback) args.push('--mode=json');
    if (!useFallback) {
      if (normalizedMode === 'edit') {
        args.push('--approval-mode=write');
      } else if (normalizedMode === 'plan' || enforceGroupReadonly) {
        args.push('--approval-mode=always-ask');
      }
      if (directEffort) {
        args.push(`--thinking=${directEffort}`);
      }
    }
    const promptIdx = args.length;
    args.push(finalPrompt);
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'omp',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: Boolean((preferJsonMode || sid || directEffort || normalizedMode !== 'chat') && !useFallback),
      ...specMeta,
      resolvedEffort: directEffort || specMeta.resolvedEffort,
    });
  }

  if (id === 'hermes') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['chat'];
    if (mdl) args.push('-m', mdl);
    const promptIdx = args.length + 1;
    args.push(useFallback ? '-q' : '-Q', finalPrompt);
    return withJsonFlag({
      defaultBin: 'hermes',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: !useFallback,
      ...specMeta,
    });
  }

  if (id === 'grok') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = [];
    if (sid && normalizedMode !== 'plan') args.push('-r', sid);
    const promptIdx = args.length + 1;
    args.push('-p', finalPrompt);
    if (normalizedMode === 'edit') args.push('--always-approve');
    args.push('--no-auto-update', '--output-format', 'json');
    if (mdl) args.push('-m', mdl);
    if (eff) args.push('--effort', eff);
    return withJsonFlag({
      defaultBin: 'grok',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'cursor-agent') {
    if (normalizedMode === 'plan') {
      const args = ['-p', textPrompt, '--mode', 'plan', '--trust', '--output-format', 'json'];
      if (mdl) args.push('--model', mdl);
      return withJsonFlag({ defaultBin: 'cursor-agent', args, promptArgIndex: 1, promptTransport: 'arg', ...specMeta });
    }
    const args = [];
    if (sid) args.push('--resume', sid);
    const promptIdx = args.length + 1;
    args.push('-p', textPrompt);
    if (normalizedMode === 'edit') args.push('--force');
    args.push('--trust', '--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({ defaultBin: 'cursor-agent', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'copilot') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = [];
    if (sid && normalizedMode !== 'plan') args.push(`--resume=${sid}`);
    const promptIdx = args.length + 1;
    args.push('-p', finalPrompt);
    if (normalizedMode === 'edit') {
      args.push('--allow-all-tools');
    } else {
      args.push('-s');
    }
    args.push('--no-ask-user', '--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'copilot',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'aider') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['--message', finalPrompt, '--yes-always', '--no-pretty'];
    if (mdl) args.push('--model', mdl);
    if (eff) args.push('--reasoning-effort', eff);
    return withJsonFlag({
      defaultBin: 'aider',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'goose') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = sid && normalizedMode !== 'plan' ? ['run', '--resume', '-n', sid] : ['run', '--no-session'];
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length + 1;
    args.push('-t', finalPrompt);
    return withJsonFlag({
      defaultBin: 'goose',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'cline') {
    const args = normalizedMode === 'plan' ? ['--plan', '-y', '--json'] : ['-y', '--json'];
    if (mdl) args.push('-m', mdl);
    if (eff) args.push('--thinking', eff);
    const promptIdx = args.length;
    args.push(textPrompt);
    return withJsonFlag({ defaultBin: 'cline', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'roo') {
    const args = ['--print'];
    if (sid && normalizedMode !== 'plan') args.push('--session-id', sid);
    if (normalizedMode === 'plan') args.push('--mode', 'ask');
    args.push('--output-format', 'json');
    if (mdl) args.push('-m', mdl);
    if (eff) args.push('-r', eff);
    const promptIdx = args.length;
    args.push(textPrompt);
    return withJsonFlag({ defaultBin: 'roo', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'kilocode') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const isKiloShort = binStem === 'kilo';
    const args = isKiloShort ? ['run', '--auto'] : ['--auto', '--json'];
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: isKiloShort ? 'kilo' : 'kilocode',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'openhands') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['--headless', '--json', '-t', finalPrompt];
    return withJsonFlag({
      defaultBin: 'openhands',
      args,
      promptArgIndex: 3,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'auggie') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = useFallback ? ['--print'] : ['--print', '--mode', 'json'];
    if (mdl) args.push('--model', mdl);
    if (eff && !useFallback) args.push('--thinking', eff);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'auggie',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: !useFallback,
      ...specMeta,
    });
  }

  if (id === 'droid') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['exec'];
    if (sid && normalizedMode !== 'plan') args.push('-s', sid);
    if (normalizedMode === 'edit') args.push('--auto', 'medium');
    args.push('--output-format', 'json');
    if (mdl) args.push('-m', mdl);
    if (eff) args.push('--reasoning-effort', eff);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'droid',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'amp') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = sid && normalizedMode !== 'plan' ? ['threads', 'continue', sid, '-x'] : ['-x'];
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'amp',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'crush') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['run', '--quiet'];
    if (sid && normalizedMode !== 'plan') args.push('--session', sid);
    if (mdl) args.push('-m', mdl);
    if (eff) args.push('--reasoning-effort', eff);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'crush',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'cn') {
    const args = ['-p', textPrompt];
    if (normalizedMode === 'plan') args.push('--readonly');
    else if (normalizedMode === 'edit') args.push('--auto');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({ defaultBin: 'cn', args, promptArgIndex: 1, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'vibe') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt];
    if (normalizedMode === 'edit') args.push('--auto-approve');
    args.push('--output', 'json');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'vibe',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'kiro') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['chat', '--no-interactive'];
    if (!useFallback) args.push('--output-format', 'stream-json');
    if (normalizedMode === 'edit') args.push('--trust-all-tools');
    else if (normalizedMode === 'plan' || enforceGroupReadonly) args.push('--trust-tools=');
    if (sid && normalizedMode !== 'plan') args.push('--resume-id', sid);
    if (mdl) args.push('--model', mdl);
    if (eff) args.push('--effort', eff);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'kiro-cli',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: !useFallback,
      ...specMeta,
    });
  }

  if (id === 'junie') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = [];
    if (sid && normalizedMode !== 'plan') args.push('--session-id', sid, '--resume');
    args.push('--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length + 1;
    args.push('--task', finalPrompt);
    return withJsonFlag({
      defaultBin: 'junie',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'jules') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['remote', 'new', '--session', finalPrompt];
    return withJsonFlag({
      defaultBin: 'jules',
      args,
      promptArgIndex: 3,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'devin') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt, '--respect-workspace-trust', 'false'];
    return withJsonFlag({
      defaultBin: 'devin',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'rovodev') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const isAcli = binStem === 'acli';
    const args = isAcli ? ['rovodev', 'run'] : ['run'];
    if (normalizedMode === 'edit') args.push('--yolo');
    if (sid && normalizedMode !== 'plan') args.push('--restore', sid);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: isAcli ? 'acli' : 'rovodev',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'autohand') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt];
    if (normalizedMode === 'edit') args.push('-y');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'autohand',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'codebuff') {
    const args = [];
    if (normalizedMode === 'plan') args.push('--plan');
    if (sid && normalizedMode !== 'plan') args.push('--continue', sid);
    const promptIdx = args.length;
    args.push(textPrompt);
    return withJsonFlag({
      defaultBin: 'codebuff',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      ...specMeta,
    });
  }

  if (id === 'letta') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt];
    if (sid && normalizedMode !== 'plan') args.push('--conversation', sid);
    else args.push('--ephemeral');
    if (normalizedMode === 'edit') args.push('--permission-mode', 'acceptEdits');
    args.push('--output-format', 'json');
    return withJsonFlag({
      defaultBin: 'letta',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'plandex') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['tell', finalPrompt, '--no-stream'];
    return withJsonFlag({
      defaultBin: 'plandex',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'openclaw') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    if (useFallback) {
      return withJsonFlag({
        defaultBin: 'openclaw',
        args: ['-p', finalPrompt],
        promptArgIndex: 1,
        promptTransport: 'arg',
        effectivePrompt: finalPrompt,
        ...specMeta,
      });
    }
    const args = ['agent', '--message', finalPrompt, '--json'];
    return withJsonFlag({
      defaultBin: 'openclaw',
      args,
      promptArgIndex: 2,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: true,
      ...specMeta,
    });
  }

  if (id === 'opencode') {
    if (normalizedMode === 'plan') {
      const args = ['run', '--format', 'json', '--agent', 'plan'];
      if (mdl) args.push('--model', mdl);
      const promptIdx = args.length;
      args.push(textPrompt);
      return withJsonFlag({ defaultBin: 'opencode', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
    }
    const args = ['run', '--format', 'json'];
    if (sid) args.push('--session', sid);
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length;
    args.push(textPrompt);
    return withJsonFlag({ defaultBin: 'opencode', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'qwen') {
    if (normalizedMode === 'plan') {
      const args = ['-p', textPrompt, '--approval-mode', 'plan', '--output-format', 'json'];
      if (mdl) args.push('-m', mdl);
      return withJsonFlag({ defaultBin: 'qwen', args, promptArgIndex: 1, promptTransport: 'arg', ...specMeta });
    }
    if (normalizedMode === 'edit') {
      const args = [];
      if (sid) args.push('--resume', sid);
      const promptIdx = args.length + 1;
      args.push('-p', textPrompt, '--approval-mode', 'auto-edit', '--output-format', 'json');
      if (mdl) args.push('-m', mdl);
      return withJsonFlag({ defaultBin: 'qwen', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
    }
    const args = [];
    if (sid) args.push('--resume', sid);
    const promptIdx = args.length + 1;
    args.push('-p', textPrompt, '--output-format', 'json');
    if (mdl) args.push('-m', mdl);
    return withJsonFlag({ defaultBin: 'qwen', args, promptArgIndex: promptIdx, promptTransport: 'arg', ...specMeta });
  }

  if (id === 'kimi') {
    if (normalizedMode === 'edit' && !useFallback) {
      const args = [];
      if (sid) args.push('--session', sid);
      const promptIdx = args.length + 2;
      args.push('--auto', '-p', textPrompt);
      if (mdl) args.push('--model', mdl);
      return withJsonFlag({
        defaultBin: 'kimi',
        args,
        promptArgIndex: promptIdx,
        promptTransport: 'arg',
        canFallback: true,
        ...specMeta,
      });
    }
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt, '--output-format', 'stream-json'];
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'kimi',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'qoder') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = [];
    if (sid && normalizedMode !== 'plan' && !useFallback) args.push('-r', sid);
    const promptIdx = args.length + 1;
    args.push('-p', finalPrompt, '--output-format', 'json');
    if (normalizedMode === 'edit' && !useFallback) args.push('--permission-mode', 'accept_edits');
    if (mdl) args.push('--model', mdl);
    if (directEffort && !useFallback) args.push('--reasoning-effort', directEffort);
    return withJsonFlag({
      defaultBin: 'qoder',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: Boolean((sid || directEffort || normalizedMode === 'edit') && !useFallback),
      ...specMeta,
      resolvedEffort: directEffort || specMeta.resolvedEffort,
    });
  }

  if (id === 'codebuddy' || id === 'workbuddy') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = [];
    if (sid && normalizedMode !== 'plan') args.push('-r', sid);
    const promptIdx = args.length + 1;
    args.push('-p', finalPrompt);
    if (normalizedMode === 'edit') args.push('-y');
    args.push('--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: id,
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'iflow') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt];
    if (!useFallback) args.push('--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'iflow',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      canFallback: !useFallback,
      ...specMeta,
    });
  }

  if (id === 'bl') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['text', 'chat', '--message', finalPrompt, '--output', 'json'];
    if (mdl) args.push('--model', mdl);
    if (directEffort && directEffort !== 'off' && directEffort !== 'minimal') args.push('--enable-thinking');
    return withJsonFlag({
      defaultBin: 'bl',
      args,
      promptArgIndex: 3,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
      resolvedEffort: directEffort || specMeta.resolvedEffort,
    });
  }

  if (id === 'trae') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['run', finalPrompt];
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'trae-agent',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'zcode') {
    const args = [];
    if (sid && normalizedMode !== 'plan') args.push('--resume', sid);
    args.push('--mode', normalizedMode === 'plan' ? 'plan' : 'edit', '--output-format', 'json');
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length + 1;
    args.push('--prompt', textPrompt);
    return withJsonFlag({
      defaultBin: 'zcode',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      ...specMeta,
    });
  }

  if (id === 'mimo') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['run'];
    if (sid && normalizedMode !== 'plan') args.push('-s', sid);
    if (normalizedMode === 'edit') args.push('--dangerously-skip-permissions');
    args.push('--format', 'json');
    if (mdl) args.push('-m', mdl);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'mimo',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'minimax-code') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    if (binStem === 'mmx') {
      const args = ['text', 'chat', '--message', finalPrompt];
      if (mdl) args.push('--model', mdl);
      return withJsonFlag({
        defaultBin: 'mmx',
        args,
        promptArgIndex: 3,
        promptTransport: 'arg',
        effectivePrompt: finalPrompt,
        ...specMeta,
      });
    }
    const args = ['exec'];
    if (mdl) args.push('--model', mdl);
    const promptIdx = args.length;
    args.push(finalPrompt);
    return withJsonFlag({
      defaultBin: 'mcode',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'codearts') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['run', finalPrompt];
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: 'codearts',
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'comate') {
    const args = ['run'];
    if (normalizedMode === 'plan') {
      args.push('--mode', 'Plan');
    } else if (normalizedMode === 'edit') {
      if (sid) args.push('-c', sid);
      args.push('--mode', 'Agent');
    } else if (sid) {
      args.push('-c', sid);
    }
    if (mdl) args.push('-m', mdl);
    const promptIdx = args.length + 1;
    args.push('-q', textPrompt);
    return withJsonFlag({
      defaultBin: 'comatecli',
      args,
      promptArgIndex: promptIdx,
      promptTransport: 'arg',
      ...specMeta,
    });
  }

  if (id === 'glm' || id === 'deepseek') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const args = ['-p', finalPrompt];
    if (mdl) args.push('--model', mdl);
    return withJsonFlag({
      defaultBin: id,
      args,
      promptArgIndex: 1,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
    });
  }

  if (id === 'ollama') {
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    const effectiveMdl = mdl || 'qwen2.5-coder:latest';
    const args = ['run', effectiveMdl, finalPrompt];
    return withJsonFlag({
      defaultBin: 'ollama',
      args,
      promptArgIndex: 2,
      promptTransport: 'arg',
      effectivePrompt: finalPrompt,
      ...specMeta,
      resolvedModel: effectiveMdl,
    });
  }

  if (id === 'custom') {
    const tokens = tokenizeCommandTemplate(customCmd);
    if (tokens.length === 0) {
      throw new Error('未配置 CUSTOM_HARNESS_CMD 环境变量');
    }
    const finalPrompt = normalizedMode === 'plan' ? `${READONLY_GUARD_PREFIX}${textPrompt}` : textPrompt;
    return buildCustomCliSpec({
      defaultBin: tokens[0],
      argTokens: tokens.slice(1),
      normalizedMode,
      finalPrompt,
      mdl,
      eff,
      sid,
      stdinPrompt: false,
      specMeta,
    });
  }

  throw new Error(`不支持的 AI 编码标识：${harnessId}`);
}

const STDIN_SPLICE_PROMPT_IDS = new Set([
  'claude',
  'agy',
  'kimi',
  'qoder',
  'pi',
  'omp',
  'arkcli',
  'opencode',
  'copilot',
  'cursor-agent',
  'cline',
  'roo',
  'kilocode',
  'auggie',
  'droid',
  'amp',
  'crush',
  'cn',
  'vibe',
  'kiro',
  'devin',
  'autohand',
  'letta',
  'codebuddy',
  'workbuddy',
  'iflow',
  'mimo',
  'glm',
  'deepseek',
  'ollama',
]);

export function prepareSpawnInvocation({
  harnessId,
  command,
  args = [],
  promptArgIndex = -1,
  promptTransport = 'arg',
  promptText = '',
  hasExplicitPromptPlaceholder = false,
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
}) {
  const rawId = canonicalizeHarnessId(harnessId);
  const id = rawId === 'cursor' ? 'cursor-agent' : rawId;
  const cmdStr = String(command || '').trim();
  if (!cmdStr) {
    throw new Error('可执行命令不能为空');
  }

  if (platform === 'win32' && id === 'opencode' && isWindowsBatchPath(cmdStr)) {
    const nativeExe = path.win32.join(path.win32.dirname(cmdStr), 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');
    if (typeof existsSync === 'function' && existsSync(nativeExe)) {
      return {
        command: nativeExe,
        args: [...args],
        stdinText: null,
        spawnOptions: {
          shell: false,
          windowsHide: true,
        },
        usedWindowsCmdSafeWrapper: false,
      };
    }
  }

  if (platform !== 'win32' || !isWindowsBatchPath(cmdStr)) {
    return {
      command: cmdStr,
      args: [...args],
      stdinText: promptTransport === 'stdin' ? promptText : null,
      spawnOptions: {
        shell: false,
        windowsHide: true,
      },
      usedWindowsCmdSafeWrapper: false,
    };
  }

  const safeArgs = [...args];
  let stdinText = promptTransport === 'stdin' ? promptText : null;

  if (promptArgIndex >= 0 && promptArgIndex < safeArgs.length) {
    if (id === 'codex') {
      safeArgs[promptArgIndex] = '-';
      stdinText = promptText;
    } else if (id === 'gemini' || id === 'qwen') {
      safeArgs[promptArgIndex] = '';
      stdinText = promptText;
    } else if (id === 'aider' && promptArgIndex >= 1 && safeArgs[promptArgIndex - 1] === '--message') {
      safeArgs[promptArgIndex - 1] = '--message-file';
      safeArgs[promptArgIndex] = '-';
      stdinText = promptText;
    } else if (id === 'goose' && promptArgIndex >= 1 && safeArgs[promptArgIndex - 1] === '-t') {
      safeArgs[promptArgIndex - 1] = '-i';
      safeArgs[promptArgIndex] = '-';
      stdinText = promptText;
    } else if (id === 'hermes' && promptArgIndex >= 1 && (safeArgs[promptArgIndex - 1] === '-Q' || safeArgs[promptArgIndex - 1] === '-q')) {
      safeArgs[promptArgIndex - 1] = '--query-file';
      safeArgs[promptArgIndex] = '-';
      stdinText = promptText;
    } else if (id === 'bl' && promptArgIndex >= 1 && safeArgs[promptArgIndex - 1] === '--message') {
      safeArgs[promptArgIndex - 1] = '--messages-file';
      safeArgs[promptArgIndex] = '-';
      stdinText = JSON.stringify([{ role: 'user', content: promptText }]);
    } else if (STDIN_SPLICE_PROMPT_IDS.has(id)) {
      safeArgs.splice(promptArgIndex, 1);
      stdinText = promptText;
    } else if (!hasExplicitPromptPlaceholder && (id === 'custom' || promptTransport === 'stdin')) {
      safeArgs.splice(promptArgIndex, 1);
      stdinText = promptText;
    } else {
      safeArgs[promptArgIndex] = String(safeArgs[promptArgIndex]).replace(/[\r\n]+/g, ' ');
    }
  } else if (hasExplicitPromptPlaceholder) {
    for (let i = 0; i < safeArgs.length; i += 1) {
      safeArgs[i] = String(safeArgs[i]).replace(/[\r\n]+/g, ' ');
    }
  }

  const comspec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
  const escapedParts = [escapeWindowsCmdArg(cmdStr), ...safeArgs.map((arg) => escapeWindowsCmdArg(arg))];
  const cmdLine = escapedParts.join(' ');

  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    stdinText,
    spawnOptions: {
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
    usedWindowsCmdSafeWrapper: true,
  };
}

export { extractStructuredFromText };

const HIDDEN_STREAM_PART_TYPES = new Set([
  'thinking',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'redacted_thinking',
  'thought',
  'thought_start',
  'thought_delta',
  'thought_end',
  'reasoning',
  'reasoning_start',
  'reasoning_delta',
  'reasoning_end',
  'reasoning_content',
  'reasoning_summary',
  'reasoning_summary_delta',
  'reasoning_summary_part',
  'tool',
  'tool_use',
  'tool_call',
  'toolcall',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
  'tool_result',
  'function_call',
  'function_response',
  'input_json_delta',
  'signature',
  'signature_delta',
  'step-start',
  'step-finish',
  'step_start',
  'step_finish',
  'status',
  'meta',
  'metadata',
  'usage',
]);

const VISIBLE_STREAM_TEXT_TYPES = new Set([
  'text',
  'text_delta',
  'output_text',
  'output_text_delta',
  'markdown',
  'message',
]);

function isHiddenStreamPartType(rawType) {
  const t = String(rawType || '').trim().toLowerCase();
  if (!t) return false;
  if (HIDDEN_STREAM_PART_TYPES.has(t)) return true;
  if (
    t.includes('thinking') ||
    t.includes('reasoning') ||
    t.includes('thought') ||
    t.includes('toolcall') ||
    t.includes('tool_call') ||
    t.includes('tool_use') ||
    t.includes('tool_result') ||
    t.includes('input_json') ||
    t.includes('signature')
  ) {
    return true;
  }
  return false;
}

function isVisibleStreamTextType(rawType) {
  const t = String(rawType || '').trim().toLowerCase();
  if (!t) return true;
  if (isHiddenStreamPartType(t)) return false;
  return VISIBLE_STREAM_TEXT_TYPES.has(t);
}

function isHiddenContentItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.thought === true || item.is_thinking === true || item.isThinking === true) return true;
  if (item.type !== undefined && !isVisibleStreamTextType(item.type)) return true;
  return false;
}

function extractTextFromContentField(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object') {
      if (isHiddenContentItem(item)) continue;
      if (typeof item.text === 'string') parts.push(item.text);
      else if (typeof item.content === 'string') parts.push(item.content);
    }
  }
  return parts.join('');
}

/**
 * Estimate token count from CJK characters + non-CJK text when native CLI usage metadata is absent.
 */
export function estimateTokenCount(text) {
  const str = String(text || '').trim();
  if (!str) return 0;
  const cjkMatches = str.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkLength = Math.max(0, str.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 0.7 + nonCjkLength / 4));
}

function toSafeNonNegInt(val) {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
}

/**
 * Normalize heterogeneous CLI / API usage formats (Claude, Codex, Gemini, Antigravity, OpenCode, Pi/OMP, OpenAI).
 */
export function extractUsageFromEventOrObject(obj) {
  if (!obj || typeof obj !== 'object') return null;

  // 1. Direct usage / tokenUsage / usage_metadata object
  const u = obj.usage || obj.tokenUsage || obj.usageMetadata || obj.usage_metadata || obj.part?.tokens || null;
  if (u && typeof u === 'object') {
    const inputBase = toSafeNonNegInt(
      u.inputTokens ??
        u.input_tokens ??
        u.prompt_tokens ??
        u.promptTokens ??
        u.promptTokenCount ??
        u.input ??
        0,
    );
    const cacheRead = toSafeNonNegInt(
      u.cache_read_input_tokens ??
        u.cached_input_tokens ??
        u.cache?.read ??
        0,
    );
    const cacheWrite = toSafeNonNegInt(
      u.cache_creation_input_tokens ??
        u.cache?.write ??
        0,
    );
    const inputTokens = inputBase + cacheRead + cacheWrite;
    const outputTokens =
      toSafeNonNegInt(
        u.outputTokens ??
          u.output_tokens ??
          u.completion_tokens ??
          u.completionTokens ??
          u.candidatesTokenCount ??
          u.output ??
          0,
      ) + toSafeNonNegInt(u.reasoning ?? u.reasoning_tokens ?? 0);
    const explicitTotal = toSafeNonNegInt(
      u.totalTokens ??
        u.total_tokens ??
        u.totalTokenCount ??
        u.total ??
        0,
    );
    const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
    if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
      return { inputTokens, outputTokens, totalTokens };
    }
  }

  // 2. Gemini / Qwen CLI stats.models[*].tokens
  if (obj.stats?.models && typeof obj.stats.models === 'object') {
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    for (const modelStat of Object.values(obj.stats.models)) {
      const tok = modelStat?.tokens;
      if (tok && typeof tok === 'object') {
        inputTokens += toSafeNonNegInt(tok.prompt ?? tok.input ?? 0);
        outputTokens += toSafeNonNegInt(tok.candidates ?? tok.output ?? 0);
        totalTokens += toSafeNonNegInt(tok.total ?? 0);
      }
    }
    if (totalTokens === 0) totalTokens = inputTokens + outputTokens;
    if (totalTokens > 0) {
      return { inputTokens, outputTokens, totalTokens };
    }
  }

  return null;
}

/**
 * Extract incremental human-readable text delta from a single parsed JSONL event.
 * Never returns raw JSON protocol metadata.
 */
export function extractStreamDeltaFromJsonEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.thought === true || ev.is_thinking === true || ev.isThinking === true) return '';
  if (ev.type !== undefined && isHiddenStreamPartType(ev.type)) return '';

  // Anthropic / Kimi / Claude stream-json delta
  if (ev.delta && typeof ev.delta === 'object') {
    if (
      !ev.delta.thought &&
      !ev.delta.is_thinking &&
      !ev.delta.isThinking &&
      isVisibleStreamTextType(ev.delta.type) &&
      typeof ev.delta.text === 'string'
    ) {
      return ev.delta.text;
    }
    return '';
  }
  if (
    typeof ev.delta === 'string' &&
    (ev.type === 'text_delta' ||
      ev.type === 'output_text_delta' ||
      ev.type === 'content_block_delta' ||
      ev.type === 'message_delta')
  ) {
    return ev.delta;
  }

  // Pi / OMP (--mode=json) message_update event: strictly allow visible text_delta only, never thinking_delta / toolcall_delta
  if (ev.assistantMessageEvent && typeof ev.assistantMessageEvent === 'object') {
    const ame = ev.assistantMessageEvent;
    const ameType = String(ame.type || '').trim().toLowerCase();
    if (ame.thought === true || ame.is_thinking === true || ame.isThinking === true) {
      return '';
    }
    if (ameType) {
      if (
        (ameType === 'text_delta' || ameType === 'text' || ameType === 'output_text_delta') &&
        typeof ame.delta === 'string'
      ) {
        return ame.delta;
      }
      return '';
    }
    if (typeof ame.delta === 'string') {
      return ame.delta;
    }
    return '';
  }

  // OpenCode JSONL: { type: 'text', part: { type: 'text', text: '...' } }, exclude reasoning / tool / step parts
  if (ev.part && typeof ev.part === 'object') {
    const partType = String(ev.part.type || '').trim().toLowerCase();
    const evType = String(ev.type || '').trim().toLowerCase();
    if (
      !ev.part.thought &&
      !ev.part.is_thinking &&
      !ev.part.isThinking &&
      partType !== 'reasoning' &&
      partType !== 'thinking' &&
      isVisibleStreamTextType(partType) &&
      (evType === 'text' || partType === 'text' || (!evType && !partType)) &&
      typeof ev.part.text === 'string'
    ) {
      return ev.part.text;
    }
    return '';
  }

  // Codex JSONL: { type: 'item.completed', item: { type: 'agent_message', text: '...' } }
  if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
    const itemType = String(ev.item.type || '').toLowerCase();
    if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
      return typeof ev.item.text === 'string' ? ev.item.text : extractTextFromContentField(ev.item.content);
    }
    return '';
  }

  // OpenAI-compatible SSE chunk lines (choices[0].delta.content only, never reasoning_content)
  if (Array.isArray(ev.choices) && ev.choices[0]?.delta && typeof ev.choices[0].delta === 'object') {
    return extractTextFromContentField(ev.choices[0].delta.content);
  }

  // Generic text event
  if (ev.type === 'text' && typeof ev.text === 'string') {
    return ev.text;
  }

  // Assistant turn event (when not using sub-token deltas)
  if (ev.role === 'assistant' && ev.content !== undefined) {
    return extractTextFromContentField(ev.content);
  }

  return '';
}

/**
 * Stateful streaming output sanitizer (P0-5):
 * - For structured JSON/JSONL stdout tools: buffers lines, extracts real text deltas,
 *   never flashes raw `{"type":...}` JSON source to user cards, and keeps watchdog alive via heartbeat.
 * - Strips ANSI CSI/OSC escape sequences before JSON detection and before emitting plain text chunks.
 * - Always wraps user `onOutput` in `try/catch`.
 */
export function createStreamingOutputAdapter(onOutput, { structuredJsonStdout = false } = {}) {
  if (typeof onOutput !== 'function') return null;

  const safeCall = (text, stream) => {
    try {
      onOutput(text, stream);
    } catch {
      // swallow callback errors so child execution never aborts
    }
  };

  if (!structuredJsonStdout) {
    return {
      push(chunkStr, stream) {
        const cleaned = stream === 'stdout' ? stripAnsi(String(chunkStr || '')) : String(chunkStr || '');
        if (cleaned) {
          safeCall(cleaned, stream);
        }
      },
      flush() {},
    };
  }

  let lineBuf = '';
  let insideJsonDepth = false;

  const processJsonLine = (rawLine) => {
    const trimmed = stripAnsi(rawLine).trim();
    if (!trimmed) return;

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        const delta = extractStreamDeltaFromJsonEvent(obj);
        if (delta) {
          safeCall(delta, 'stdout');
        } else {
          safeCall('', 'heartbeat');
        }
        return;
      } catch {
        // fall through
      }
    }

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      insideJsonDepth = true;
      safeCall('', 'heartbeat');
      return;
    }

    if (insideJsonDepth) {
      if (trimmed === '}' || trimmed === ']') {
        insideJsonDepth = false;
      }
      safeCall('', 'heartbeat');
      return;
    }

    safeCall('', 'heartbeat');
  };

  return {
    push(chunkStr, stream) {
      if (stream !== 'stdout') {
        safeCall(chunkStr, stream);
        return;
      }
      lineBuf += String(chunkStr || '');
      let newlineIdx = lineBuf.indexOf('\n');
      while (newlineIdx >= 0) {
        const completeLine = lineBuf.slice(0, newlineIdx);
        lineBuf = lineBuf.slice(newlineIdx + 1);
        processJsonLine(completeLine);
        newlineIdx = lineBuf.indexOf('\n');
      }
      if (lineBuf.length > 0) {
        safeCall('', 'heartbeat');
      }
    },
    flush() {
      if (lineBuf.trim()) {
        processJsonLine(lineBuf);
      }
      lineBuf = '';
    },
  };
}

function pickSessionId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const candidates = [
    obj.conversation_id,
    obj.conversationId,
    obj.session_id,
    obj.sessionId,
    obj.sessionID,
    obj.thread_id,
    obj.threadId,
    obj.session?.id,
    obj.type === 'session' ? obj.id : '',
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function extractErrorMessage(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
  if (obj.error && typeof obj.error === 'object') {
    if (typeof obj.error.message === 'string' && obj.error.message.trim()) return obj.error.message.trim();
    if (typeof obj.error.data?.message === 'string' && obj.error.data.message.trim()) {
      return obj.error.data.message.trim();
    }
    if (typeof obj.error.name === 'string' && obj.error.name.trim()) return obj.error.name.trim();
  }
  if (Array.isArray(obj.errors) && obj.errors.length > 0) {
    const joined = obj.errors
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          return String(item.message || item.error || item.detail || '').trim();
        }
        return '';
      })
      .filter(Boolean)
      .join('; ');
    if (joined) return joined;
  }
  if (obj.type === 'error' && typeof obj.message === 'string' && obj.message.trim()) {
    return obj.message.trim();
  }
  if (obj.is_error === true && typeof obj.result === 'string' && obj.result.trim()) {
    return obj.result.trim();
  }
  if (typeof obj.status === 'string' && obj.status.toUpperCase() === 'ERROR') {
    return String(obj.response || obj.message || '执行返回异常状态').trim();
  }
  return '';
}

function parseSingleJsonObject(obj) {
  const nativeSessionId = pickSessionId(obj);
  const structured =
    (obj.structured_output && typeof obj.structured_output === 'object' ? obj.structured_output : null) ||
    (obj.structured && typeof obj.structured === 'object' ? obj.structured : null);

  let text = '';
  if (typeof obj.response === 'string') {
    text = obj.response;
  } else if (typeof obj.result === 'string') {
    text = obj.result;
  } else if (typeof obj.text === 'string') {
    text = obj.text;
  } else if (typeof obj.output === 'string') {
    text = obj.output;
  } else if (Array.isArray(obj.choices) && obj.choices[0]?.message) {
    text = extractTextFromContentField(obj.choices[0].message.content);
  } else if (
    obj.part &&
    typeof obj.part === 'object' &&
    !obj.part.thought &&
    !obj.part.is_thinking &&
    String(obj.part.type || '').trim().toLowerCase() !== 'reasoning' &&
    String(obj.part.type || '').trim().toLowerCase() !== 'thinking' &&
    isVisibleStreamTextType(obj.part.type) &&
    (String(obj.type || '').trim().toLowerCase() === 'text' ||
      String(obj.part.type || '').trim().toLowerCase() === 'text' ||
      (!obj.type && !obj.part.type)) &&
    typeof obj.part.text === 'string'
  ) {
    text = obj.part.text;
  } else if (
    obj.delta &&
    typeof obj.delta === 'object' &&
    !obj.delta.thought &&
    !obj.delta.is_thinking &&
    isVisibleStreamTextType(obj.delta.type) &&
    typeof obj.delta.text === 'string'
  ) {
    text = obj.delta.text;
  } else if (obj.item && typeof obj.item === 'object' && !isHiddenContentItem(obj.item)) {
    text =
      typeof obj.item.text === 'string'
        ? obj.item.text
        : extractTextFromContentField(obj.item.content);
  } else if (obj.message && typeof obj.message === 'object') {
    text = extractTextFromContentField(obj.message.content);
  } else if (obj.content !== undefined) {
    text = extractTextFromContentField(obj.content);
  }

  const error = extractErrorMessage(obj);
  const isError =
    Boolean(error) ||
    obj.is_error === true ||
    obj.ok === false ||
    (typeof obj.status === 'string' && obj.status.toUpperCase() !== 'SUCCESS' && obj.status.toUpperCase() !== 'OK');

  return {
    text: stripAnsi(text).trim(),
    structured: structured || extractStructuredFromText(text),
    nativeSessionId,
    usage: extractUsageFromEventOrObject(obj),
    error: isError ? error || text || `执行返回异常状态：${obj.status || 'failed'}` : '',
  };
}

function parseJsonLinesStream(events) {
  let nativeSessionId = '';
  let structured = null;
  let finalResultText = '';
  let fallbackAssistantMessageText = '';
  let hasStreamedDeltas = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let hasExplicitUsage = false;
  const messageChunks = [];
  const errors = [];

  for (const ev of events) {
    const sid = pickSessionId(ev);
    if (sid) nativeSessionId = sid;

    const evUsage =
      extractUsageFromEventOrObject(ev) ||
      (ev.type === 'message_end' && ev.message?.role === 'assistant'
        ? extractUsageFromEventOrObject(ev.message)
        : null);
    if (evUsage) {
      hasExplicitUsage = true;
      inputTokens += evUsage.inputTokens;
      outputTokens += evUsage.outputTokens;
      totalTokens += evUsage.totalTokens;
    }

    if (ev.structured_output && typeof ev.structured_output === 'object') {
      structured = ev.structured_output;
    } else if (ev.structured && typeof ev.structured === 'object') {
      structured = ev.structured;
    }

    const errMsg = extractErrorMessage(ev);
    if (errMsg) {
      errors.push(errMsg);
      continue;
    }

    if (ev.thought === true || ev.is_thinking === true || ev.isThinking === true || isHiddenStreamPartType(ev.type)) {
      continue;
    }

    if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
      const itemType = String(ev.item.type || '').toLowerCase();
      if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
        const chunk =
          typeof ev.item.text === 'string'
            ? ev.item.text
            : extractTextFromContentField(ev.item.content);
        if (chunk) messageChunks.push(chunk);
      }
      continue;
    }

    if (ev.part && typeof ev.part === 'object') {
      const partType = String(ev.part.type || '').trim().toLowerCase();
      const evType = String(ev.type || '').trim().toLowerCase();
      if (
        !ev.part.thought &&
        !ev.part.is_thinking &&
        !ev.part.isThinking &&
        partType !== 'reasoning' &&
        partType !== 'thinking' &&
        isVisibleStreamTextType(partType) &&
        (evType === 'text' || partType === 'text' || (!evType && !partType)) &&
        typeof ev.part.text === 'string'
      ) {
        hasStreamedDeltas = true;
        messageChunks.push(ev.part.text);
      }
      continue;
    }

    if (ev.assistantMessageEvent && typeof ev.assistantMessageEvent === 'object') {
      const ame = ev.assistantMessageEvent;
      const ameType = String(ame.type || '').trim().toLowerCase();
      const allowDelta =
        !ame.thought &&
        !ame.is_thinking &&
        !ame.isThinking &&
        typeof ame.delta === 'string' &&
        (!ameType || ameType === 'text_delta' || ameType === 'text' || ameType === 'output_text_delta');
      if (allowDelta) {
        hasStreamedDeltas = true;
        messageChunks.push(ame.delta);
      }
      continue;
    }

    if ((ev.type === 'message_end' || ev.type === 'turn_end') && ev.message?.role === 'assistant') {
      const msgText = extractTextFromContentField(ev.message.content);
      if (msgText) {
        fallbackAssistantMessageText = msgText;
      }
      continue;
    }

    if (ev.type === 'result' && typeof ev.result === 'string') {
      finalResultText = ev.result;
      continue;
    }

    if (ev.delta && typeof ev.delta === 'object') {
      if (
        !ev.delta.thought &&
        !ev.delta.is_thinking &&
        !ev.delta.isThinking &&
        isVisibleStreamTextType(ev.delta.type) &&
        typeof ev.delta.text === 'string'
      ) {
        hasStreamedDeltas = true;
        messageChunks.push(ev.delta.text);
      }
      continue;
    }

    if (Array.isArray(ev.choices) && ev.choices[0]?.delta && typeof ev.choices[0].delta === 'object') {
      const chunk = extractTextFromContentField(ev.choices[0].delta.content);
      if (chunk) {
        hasStreamedDeltas = true;
        messageChunks.push(chunk);
      }
      continue;
    }

    if (ev.role === 'assistant' && ev.content !== undefined) {
      const chunk = extractTextFromContentField(ev.content);
      if (chunk) {
        if (hasStreamedDeltas) {
          fallbackAssistantMessageText = chunk;
        } else {
          messageChunks.push(chunk);
        }
      }
      continue;
    }
    if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
      const chunk = extractTextFromContentField(ev.message.content);
      if (chunk) {
        if (hasStreamedDeltas) {
          fallbackAssistantMessageText = chunk;
        } else {
          messageChunks.push(chunk);
        }
      }
      continue;
    }

    if (ev.type === 'text' && typeof ev.text === 'string') {
      hasStreamedDeltas = true;
      messageChunks.push(ev.text);
      continue;
    }

    if (typeof ev.response === 'string' && ev.response.trim()) {
      finalResultText = ev.response;
    }
  }

  const text = stripAnsi(finalResultText || messageChunks.join('') || fallbackAssistantMessageText).trim();
  return {
    text,
    structured: structured || extractStructuredFromText(text),
    nativeSessionId,
    usage: hasExplicitUsage ? { inputTokens, outputTokens, totalTokens } : null,
    error: errors.join('; '),
  };
}

/**
 * Parse single JSON, JSONL stream, or plain text output from any supported harness.
 * Always extracts real `usage` when present, falling back to character/word estimation.
 */
export function parseHarnessOutput({ harnessId, stdout = '', stderr = '', exitCode = 0, prompt = '' } = {}) {
  const trimmedOut = stripAnsi(String(stdout || '')).trim();
  const trimmedErr = stripAnsi(String(stderr || '')).trim();
  const displayName = getHarnessLabel(harnessId) || String(harnessId || '');

  let parsed = {
    text: '',
    structured: null,
    nativeSessionId: '',
    usage: null,
    error: '',
  };

  if (trimmedOut) {
    let singleObj = null;
    try {
      const maybe = JSON.parse(trimmedOut);
      if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) {
        singleObj = maybe;
      }
    } catch {
      // Not a single JSON object; try JSONL stream below.
    }

    if (singleObj) {
      parsed = parseSingleJsonObject(singleObj);
    } else {
      const lines = trimmedOut
        .split(/\r?\n/)
        .map((line) => stripAnsi(line).trim())
        .filter(Boolean);
      const jsonEvents = [];
      for (const line of lines) {
        if (!line.startsWith('{') || !line.endsWith('}')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            jsonEvents.push(obj);
          }
        } catch {
          // ignore non-JSON log line
        }
      }

      if (jsonEvents.length > 0) {
        parsed = parseJsonLinesStream(jsonEvents);
      } else {
        parsed = {
          text: trimmedOut,
          structured: extractStructuredFromText(trimmedOut),
          nativeSessionId: '',
          usage: null,
          error: '',
        };
      }
    }
  }

  const diagnosticSource = parsed.error
    ? `${parsed.error}\n${trimmedErr}`
    : `${trimmedErr}\n${parsed.text || trimmedOut}`;
  const authRequired = detectAuthRequired(diagnosticSource);
  const quotaExhausted = !authRequired && detectQuotaExhausted(diagnosticSource);

  let ok = exitCode === 0 && !parsed.error && !quotaExhausted && !authRequired;
  let error = parsed.error ? formatCleanErrorSummary(parsed.error) : '';

  if (!ok && !error) {
    const cleanDetail = formatCleanErrorSummary(trimmedErr || trimmedOut);
    if (quotaExhausted) {
      error = `${displayName} 额度或速率已耗尽：${cleanDetail || '请稍后再试或切换其他 AI'}`;
    } else if (authRequired) {
      error = `${displayName} 未登录或认证已失效：${cleanDetail || '请先在电脑终端重新登录'}`;
    } else if (exitCode !== 0) {
      error = `${displayName} 执行失败（状态码 ${exitCode}）：${cleanDetail || '无详细信息'}`;
    }
  }

  if (exitCode === 0 && !parsed.error && !trimmedOut && !trimmedErr) {
    ok = false;
    error = `${displayName} 没有返回任何输出`;
  }

  const safeText = authRequired || quotaExhausted ? '' : parsed.text;

  let usage = parsed.usage;
  if (!usage) {
    const estInput = estimateTokenCount(prompt);
    const estOutput = estimateTokenCount(safeText || (ok ? trimmedOut : ''));
    const estTotal = estInput + estOutput;
    usage = {
      inputTokens: estInput,
      outputTokens: estOutput,
      totalTokens: estTotal,
      estimated: true,
    };
  }

  return {
    ok,
    harnessId: String(harnessId || '').toLowerCase(),
    text: redactSensitive(stripAnsi(safeText)),
    structured: authRequired || quotaExhausted ? null : parsed.structured,
    nativeSessionId: parsed.nativeSessionId,
    usage,
    quotaExhausted,
    authRequired,
    error: redactSensitive(error),
  };
}

function executeChildProcess(
  invocation,
  {
    cwd,
    env,
    timeoutMs,
    platform,
    spawnImpl,
    structuredJsonStdout = false,
    onSpawn = null,
    onClose = null,
    onOutput = null,
    signal = null,
  },
) {
  const spawnFn = spawnImpl || spawn;
  const streamAdapter = createStreamingOutputAdapter(onOutput, { structuredJsonStdout });

  return new Promise((resolve) => {
    const stdio = invocation.stdinText !== null ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'];
    let child;
    try {
      child = spawnFn(invocation.command, invocation.args, {
        cwd: cwd || process.cwd(),
        env,
        stdio,
        ...invocation.spawnOptions,
      });
    } catch (err) {
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: String(err?.message || err),
        timedOut: false,
        aborted: false,
      });
      return;
    }

    if (child?.pid && typeof onSpawn === 'function') {
      try {
        onSpawn(child.pid);
      } catch {
        // ignore hook error
      }
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;

    const onAbort = () => {
      aborted = true;
      void killProcessTree(child.pid, { platform, spawnImpl });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void killProcessTree(child.pid, { platform, spawnImpl });
      }, timeoutMs);
    }

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutChunks.push(buf);
      if (streamAdapter) {
        streamAdapter.push(buf.toString('utf8'), 'stdout');
      }
    });
    child.stderr?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrChunks.push(buf);
      if (streamAdapter) {
        streamAdapter.push(buf.toString('utf8'), 'stderr');
      }
    });

    if (invocation.stdinText !== null && child.stdin) {
      try {
        child.stdin.on?.('error', () => {});
        child.stdin.write(invocation.stdinText, 'utf8');
        child.stdin.end();
      } catch {
        // ignore broken pipe on fast-failing child
      }
    }

    const finish = (code, errMsg = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      if (streamAdapter) {
        streamAdapter.flush();
      }
      if (child?.pid && typeof onClose === 'function') {
        try {
          onClose(child.pid);
        } catch {
          // ignore hook error
        }
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8') || errMsg;
      resolve({ exitCode: code ?? -1, stdout, stderr, timedOut, aborted });
    };

    child.on('error', (err) => finish(-1, String(err?.message || err)));
    child.on('close', (code) => finish(code));
  });
}

async function defaultCaptureGitStatus(cwd, { env, platform, spawnImpl }) {
  if (!cwd) return null;
  const res = await executeChildProcess(
    {
      command: 'git',
      args: ['status', '--porcelain'],
      stdinText: null,
      spawnOptions: { shell: false, windowsHide: true },
    },
    { cwd, env, timeoutMs: 10_000, platform, spawnImpl },
  );
  if (res.exitCode !== 0 || res.timedOut) return null;
  return res.stdout;
}

function resolveExecutableForRun(
  harnessId,
  defaultBin,
  { binaryPath, env, platform, existsSync, pathOverrides = null, extraScanDirs = [], expandedDirs = [] },
) {
  if (binaryPath && String(binaryPath).trim()) {
    return String(binaryPath).trim();
  }
  const rawKey = canonicalizeHarnessId(harnessId);
  const canonicalId = rawKey === 'cursor' ? 'cursor-agent' : rawKey;
  if (pathOverrides && pathOverrides[canonicalId]) {
    const customPath = String(pathOverrides[canonicalId]).trim();
    if (customPath) {
      const resolvedOverride = resolveBinaryFromPath(customPath, {
        env,
        platform,
        existsSync,
        extraDirs: extraScanDirs,
        fallbackDirs: expandedDirs,
      });
      if (resolvedOverride) return resolvedOverride;
    }
  }
  const descriptor = getHarnessDescriptor(harnessId, { env, existsSync });
  if (descriptor?.binEnvKey && descriptor.id !== 'custom') {
    const override = env?.[descriptor.binEnvKey];
    if (override && String(override).trim()) {
      const resolvedOverride = resolveBinaryFromPath(String(override).trim(), {
        env,
        platform,
        existsSync,
        extraDirs: extraScanDirs,
        fallbackDirs: expandedDirs,
      });
      return resolvedOverride || String(override).trim();
    }
  }
  const candidates = descriptor?.binaries?.length ? descriptor.binaries : [defaultBin];
  for (const cand of candidates) {
    const resolved = resolveBinaryFromPath(cand, {
      env,
      platform,
      existsSync,
      extraDirs: extraScanDirs,
      fallbackDirs: expandedDirs,
    });
    if (resolved) return resolved;
  }
  return defaultBin;
}

function resolveArkCodingPlanCarrier({ carrier, env, platform, existsSync, expandedDirs = [] }) {
  const explicit = String(carrier || env?.ARK_CODING_PLAN_CARRIER || '').trim().toLowerCase();
  if (explicit && ['arkcli', 'opencode', 'claude', 'codex'].includes(explicit)) {
    return explicit;
  }
  for (const candidate of ['arkcli', 'opencode', 'claude', 'codex']) {
    if (resolveBinaryFromPath(candidate, { env, platform, existsSync, fallbackDirs: expandedDirs })) {
      return candidate;
    }
  }
  return 'opencode';
}

function buildPortableHandoffPrompt(prompt, portableContext, handoffPrompt) {
  const explicitHandoff = String(handoffPrompt || '').trim();
  if (explicitHandoff) return explicitHandoff;
  const ctxText = String(portableContext || '').trim();
  const cleanPrompt = String(prompt ?? '');
  if (!ctxText) return cleanPrompt;
  return [
    '[跨模型上下文接力 / Context Handoff]',
    '说明：当前已切换模型配置，旧会话不支持直接更改模型，已自动注入便携上下文并开启新会话。请直接承接以下历史上下文继续回答本轮问题。',
    '',
    ctxText,
    '',
    '### 本轮用户输入',
    cleanPrompt,
  ].join('\n');
}

function isModuleNotFoundError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || err || '');
  return (
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'MODULE_NOT_FOUND' ||
    /Cannot find module.*openai-compat-runner/i.test(msg)
  );
}

function resolveCompatApiTarget({
  id,
  customEntry,
  customStore = null,
  env,
  platform,
  existsSync,
  expandedDirs,
  binaryPath,
  spawnImpl,
  ollamaBaseUrl = '',
  lmstudioBaseUrl = '',
}) {
  if (customEntry && (customEntry.kind === 'openai-compatible' || customEntry.kind === 'anthropic-compatible')) {
    const storeKey =
      customStore && typeof customStore.getApiKey === 'function'
        ? String(customStore.getApiKey(customEntry.id) || '').trim()
        : '';
    const apiKey =
      storeKey ||
      customEntry._inlineApiKey ||
      (customEntry.apiKeyEnv && env?.[customEntry.apiKeyEnv] ? String(env[customEntry.apiKeyEnv]).trim() : '');
    return {
      kind: customEntry.kind,
      baseUrl: customEntry.baseUrl,
      apiKey,
      apiKeyEnv: customEntry.apiKeyEnv || '',
      defaultModel: customEntry.defaultModel || '',
      models: Array.isArray(customEntry.models) ? customEntry.models.slice() : [],
      allowKeyless: true,
    };
  }

  if (PURE_API_PROVIDER_IDS.has(id) && DIRECT_API_PROVIDER_SPECS[id]) {
    const spec = DIRECT_API_PROVIDER_SPECS[id];
    const matchedEnv = spec.apiKeyEnvKeys.find((k) => hasEnvVar(env, k)) || spec.apiKeyEnvKeys[0];
    const apiKey = matchedEnv && env?.[matchedEnv] ? String(env[matchedEnv]).trim() : '';
    return {
      kind: spec.kind,
      baseUrl: spec.baseUrl,
      apiKey,
      apiKeyEnv: matchedEnv,
      defaultModel: spec.defaultModel,
      allowKeyless: false,
    };
  }

  if (id === 'ollama') {
    if (spawnImpl !== spawn && binaryPath) return null;
    const rawHost = String(ollamaBaseUrl || env?.OLLAMA_HOST || 'http://127.0.0.1:11434').trim();
    const baseHost = (/^https?:\/\//i.test(rawHost) ? rawHost : `http://${rawHost}`)
      .replace(/\/\/0\.0\.0\.0(?=[:/]|$)/, '//127.0.0.1')
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '');
    return {
      kind: 'openai-compatible',
      baseUrl: `${baseHost}/v1`,
      apiKey: 'ollama',
      apiKeyEnv: '',
      defaultModel: 'qwen2.5-coder:latest',
      allowKeyless: true,
    };
  }

  if (id === 'lmstudio') {
    const rawHost = String(lmstudioBaseUrl || env?.LMSTUDIO_HOST || 'http://127.0.0.1:1234').trim();
    const baseHost = (/^https?:\/\//i.test(rawHost) ? rawHost : `http://${rawHost}`)
      .replace(/\/\/0\.0\.0\.0(?=[:/]|$)/, '//127.0.0.1')
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '');
    return {
      kind: 'openai-compatible',
      baseUrl: `${baseHost}/v1`,
      apiKey: 'lm-studio',
      apiKeyEnv: '',
      defaultModel: '',
      allowKeyless: true,
    };
  }

  if (id === 'deepseek') {
    if (binaryPath) return null;
    const cliFound =
      resolveBinaryFromPath('deepseek', { env, platform, existsSync, fallbackDirs: expandedDirs }) ||
      resolveBinaryFromPath('deepseek-cli', { env, platform, existsSync, fallbackDirs: expandedDirs });
    if (cliFound) return null;
    const spec = DIRECT_API_PROVIDER_SPECS.deepseek;
    const apiKey = env?.DEEPSEEK_API_KEY ? String(env.DEEPSEEK_API_KEY).trim() : '';
    return {
      kind: 'openai-compatible',
      baseUrl: String(env?.DEEPSEEK_BASE_URL || spec.baseUrl).trim(),
      apiKey,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      defaultModel: spec.defaultModel,
      allowKeyless: false,
    };
  }

  if (id === 'glm') {
    if (binaryPath) return null;
    const cliFound =
      resolveBinaryFromPath('glm', { env, platform, existsSync, fallbackDirs: expandedDirs }) ||
      resolveBinaryFromPath('autoglm', { env, platform, existsSync, fallbackDirs: expandedDirs });
    if (cliFound) return null;
    const anthropicBase = String(env?.ANTHROPIC_BASE_URL || '').trim();
    if (isZhipuEndpointUrl(anthropicBase)) {
      const claudeBin = resolveBinaryFromPath('claude', { env, platform, existsSync, fallbackDirs: expandedDirs });
      if (claudeBin) {
        return { delegateCarrier: 'claude' };
      }
      const anthropicKey = String(env?.ANTHROPIC_API_KEY || env?.ANTHROPIC_AUTH_TOKEN || '').trim();
      return {
        kind: 'anthropic-compatible',
        baseUrl: anthropicBase,
        apiKey: anthropicKey,
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        defaultModel: 'glm-4.7',
        allowKeyless: false,
      };
    }
    const spec = DIRECT_API_PROVIDER_SPECS.glm;
    const matchedEnv = spec.apiKeyEnvKeys.find((k) => hasEnvVar(env, k)) || 'ZHIPU_API_KEY';
    const apiKey = env?.[matchedEnv] ? String(env[matchedEnv]).trim() : '';
    return {
      kind: 'openai-compatible',
      baseUrl: String(env?.ZHIPU_BASE_URL || spec.baseUrl).trim(),
      apiKey,
      apiKeyEnv: matchedEnv,
      defaultModel: spec.defaultModel,
      allowKeyless: false,
    };
  }

  return null;
}

async function runBuiltinHttpCompatFallback({
  harnessId,
  kind,
  baseUrl,
  apiKey,
  apiKeyEnv,
  allowKeyless,
  model,
  mode,
  prompt,
  timeoutMs = 180_000,
  signal = null,
  onOutput = null,
  fetchImpl = null,
}) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== 'function') {
    return { ok: false, text: '', error: '当前运行环境不支持 fetch HTTP 请求' };
  }
  if (!baseUrl) {
    return { ok: false, text: '', authRequired: false, error: `${harnessId} 未配置接口服务地址` };
  }
  if (!allowKeyless && !apiKey) {
    return {
      ok: false,
      text: '',
      authRequired: true,
      quotaExhausted: false,
      error: `${harnessId} 未配置密钥环境变量 ${apiKeyEnv || 'API_KEY'}`,
    };
  }

  const cleanBase = String(baseUrl).replace(/\/+$/, '');
  const systemText =
    mode === 'plan'
      ? '你是一位严谨的代码分析助手。当前为只读诊断模式，仅分析原因与修改方案，不要假设已修改文件。'
      : '你是一位直接、准确、高效的 AI 编程与日常助手。';

  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  const onExternalAbort = () => {
    aborted = true;
    try {
      controller.abort();
    } catch {
      // ignore
    }
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer =
    timeoutMs && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            controller.abort();
          } catch {
            // ignore
          }
        }, timeoutMs)
      : null;

  try {
    let endpoint = '';
    const headers = { 'Content-Type': 'application/json' };
    let bodyObj = {};

    if (kind === 'anthropic-compatible') {
      endpoint = cleanBase.endsWith('/v1') ? `${cleanBase}/messages` : `${cleanBase}/v1/messages`;
      headers['anthropic-version'] = '2023-06-01';
      if (apiKey) {
        headers['x-api-key'] = apiKey;
        headers.Authorization = `Bearer ${apiKey}`;
      }
      bodyObj = {
        model: model || 'claude-sonnet-4-5',
        max_tokens: 4096,
        system: systemText,
        messages: [{ role: 'user', content: prompt }],
      };
    } else {
      endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      bodyObj = {
        model: model || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: prompt },
        ],
        stream: false,
      };
    }

    const res = await fn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });

    const rawBody = await res.text();
    if (!res.ok) {
      const diag = `HTTP ${res.status} ${rawBody}`;
      const quotaExhausted = res.status === 429 || detectQuotaExhausted(diag);
      const authRequired = !quotaExhausted && (res.status === 401 || res.status === 403 || detectAuthRequired(diag));
      return {
        ok: false,
        text: '',
        quotaExhausted,
        authRequired,
        error: redactSensitive(`${harnessId} 接口返回 HTTP ${res.status}：${rawBody.slice(0, 400)}`),
      };
    }

    let json = null;
    try {
      json = JSON.parse(rawBody);
    } catch {
      json = null;
    }

    let replyText = '';
    if (json && typeof json === 'object') {
      if (Array.isArray(json.choices) && json.choices[0]?.message) {
        replyText = extractTextFromContentField(json.choices[0].message.content);
      } else if (json.content !== undefined) {
        replyText = extractTextFromContentField(json.content);
      } else if (typeof json.response === 'string') {
        replyText = json.response;
      } else if (json.message && typeof json.message === 'object') {
        replyText = extractTextFromContentField(json.message.content);
      }
    } else {
      replyText = rawBody;
    }

    const cleanReply = String(replyText || '').trim();
    if (!cleanReply) {
      return { ok: false, text: '', error: `${harnessId} 接口未返回有效文本内容` };
    }

    if (typeof onOutput === 'function') {
      try {
        onOutput(cleanReply, 'stdout');
      } catch {
        // ignore
      }
    }

    const extractedUsage = extractUsageFromEventOrObject(json);
    const usage = extractedUsage || {
      inputTokens: estimateTokenCount(prompt),
      outputTokens: estimateTokenCount(cleanReply),
      totalTokens: estimateTokenCount(prompt) + estimateTokenCount(cleanReply),
      estimated: true,
    };

    return {
      ok: true,
      text: redactSensitive(cleanReply),
      structured: extractStructuredFromText(cleanReply),
      nativeSessionId: '',
      usage,
      quotaExhausted: false,
      authRequired: false,
      error: '',
    };
  } catch (err) {
    if (aborted) {
      return { ok: false, aborted: true, text: '', error: `任务已中止：${harnessId}` };
    }
    if (timedOut) {
      return {
        ok: false,
        text: '',
        error: `接口请求超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）：${harnessId}`,
      };
    }
    return {
      ok: false,
      text: '',
      error: redactSensitive(`${harnessId} 接口调用失败：${String(err?.message || err)}`),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function executeViaOpenAiCompatRunner(compatTarget, params) {
  let compatModule = params.compatRunnerModule || null;
  if (!compatModule) {
    try {
      compatModule = await import('./openai-compat-runner.mjs');
    } catch (err) {
      if (!isModuleNotFoundError(err)) {
        throw err;
      }
      compatModule = null;
    }
  }

  const externalRunner =
    compatModule?.runOpenAiCompatTask ||
    compatModule?.runCompatHarnessTask ||
    compatModule?.runApiHarnessTask ||
    compatModule?.runOpenAiCompatible ||
    compatModule?.executeOpenAiCompat ||
    (typeof compatModule?.default === 'function' ? compatModule.default : null);

  const effectiveModel = params.model || compatTarget.defaultModel || '';
  const finalPrompt = params.mode === 'plan' ? `${READONLY_GUARD_PREFIX}${params.prompt}` : params.prompt;

  if (typeof externalRunner === 'function') {
    const provider = {
      id: params.harnessId,
      kind: compatTarget.kind,
      baseUrl: compatTarget.baseUrl,
      defaultModel: compatTarget.defaultModel,
      models:
        Array.isArray(compatTarget.models) && compatTarget.models.length > 0
          ? compatTarget.models
          : effectiveModel
            ? [effectiveModel]
            : [],
    };
    const rawRes = await externalRunner({
      provider,
      harnessId: params.harnessId,
      id: params.harnessId,
      kind: compatTarget.kind,
      protocol: compatTarget.kind,
      baseUrl: compatTarget.baseUrl,
      apiKey: compatTarget.apiKey,
      apiKeyEnv: compatTarget.apiKeyEnv,
      model: effectiveModel,
      defaultModel: compatTarget.defaultModel,
      effort: params.effort,
      mode: params.mode,
      prompt: finalPrompt,
      cwd: params.cwd,
      timeoutMs: params.timeoutMs,
      env: params.env,
      signal: params.signal,
      onOutput: params.onOutput,
      onStreamText: typeof params.onOutput === 'function' ? (delta) => params.onOutput(delta, 'stdout') : null,
      allowLocalhost: true,
      allowPrivateNetwork: Boolean(params.customStore?.allowPrivateNetwork),
      allowedPrivateHosts: Array.isArray(params.customStore?.allowedPrivateHosts)
        ? params.customStore.allowedPrivateHosts
        : [],
      fetchImpl: params.fetchImpl || globalThis.fetch,
      dataDir: params.dataDir,
    });
    const text = redactSensitive(String(rawRes?.text || rawRes?.reply || '').trim());
    const errText = redactSensitive(String(rawRes?.error || '').trim());
    const diag = `${errText}\n${text}`;
    const quotaExhausted = Boolean(rawRes?.quotaExhausted) || (!rawRes?.ok && detectQuotaExhausted(diag));
    const authRequired =
      Boolean(rawRes?.authRequired) || (!rawRes?.ok && !quotaExhausted && detectAuthRequired(diag));
    const usage =
      extractUsageFromEventOrObject({ usage: rawRes?.usage }) ||
      (text
        ? {
            inputTokens: estimateTokenCount(finalPrompt),
            outputTokens: estimateTokenCount(text),
            totalTokens: estimateTokenCount(finalPrompt) + estimateTokenCount(text),
            estimated: true,
          }
        : null);
    return {
      ok: Boolean(rawRes?.ok),
      aborted: Boolean(rawRes?.aborted),
      text,
      structured: rawRes?.structured || extractStructuredFromText(text),
      nativeSessionId: String(rawRes?.nativeSessionId || ''),
      usage,
      quotaExhausted,
      authRequired,
      resolvedModel: String(rawRes?.resolvedModel || effectiveModel),
      error: errText,
    };
  }

  const fallbackRes = await runBuiltinHttpCompatFallback({
    harnessId: params.harnessId,
    kind: compatTarget.kind,
    baseUrl: compatTarget.baseUrl,
    apiKey: compatTarget.apiKey,
    apiKeyEnv: compatTarget.apiKeyEnv,
    allowKeyless: compatTarget.allowKeyless,
    model: effectiveModel,
    mode: params.mode,
    prompt: finalPrompt,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    onOutput: params.onOutput,
    fetchImpl: params.fetchImpl,
  });
  return {
    ...fallbackRes,
    resolvedModel: effectiveModel,
  };
}

/**
 * Unified non-interactive harness task runner.
 */
export async function runHarnessTask({
  harnessId,
  mode = 'chat',
  prompt = '',
  cwd = process.cwd(),
  nativeSessionId = '',
  model = '',
  effort = '',
  previousModel = '',
  previousEffort = '',
  portableContext = '',
  handoffPrompt = '',
  discoveredModels = null,
  timeoutMs = 180_000,
  schemaPath = '',
  env = process.env,
  spawnImpl = spawn,
  binaryPath = '',
  platform = process.platform,
  customCmd = '',
  carrier = '',
  dataDir = '',
  customStore = null,
  existsSync = fs.existsSync,
  execGit = null,
  fetchImpl = null,
  compatRunnerModule = null,
  ollamaBaseUrl = '',
  lmstudioBaseUrl = '',
  onSpawn = null,
  onClose = null,
  onOutput = null,
  signal = null,
  extraEnv = null,
  isGroup = false,
  allowEdits = undefined,
  useSystemProxy = undefined,
  proxyExecFileSync = null,
  attachments = [],
  strictReadonly = false,
} = {}) {
  const startedAt = Date.now();
  const requestedRawId = String(harnessId || '').trim().toLowerCase();
  const canonicalId = canonicalizeHarnessId(requestedRawId);
  const id = canonicalId === 'cursor' ? 'cursor-agent' : canonicalId;
  const returnedHarnessId = requestedRawId === 'doubao-ark' ? 'doubao-ark' : canonicalId || requestedRawId;
  const normalizedMode = String(mode || 'chat').trim().toLowerCase();

  if (!VALID_MODES.has(normalizedMode)) {
    return {
      ok: false,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: `不支持的运行模式：${mode}（仅支持 chat / plan / edit）`,
    };
  }

  let safeModel = '';
  let safeEffort = '';
  try {
    safeModel = assertSafeCliToken(model, '模型名称');
    safeEffort = assertSafeCliToken(effort, '思考档位');
  } catch (err) {
    return {
      ok: false,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: redactSensitive(String(err?.message || err)),
    };
  }

  const sanitizedEnv = {
    ...buildSanitizedChildEnv(env),
    ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
  };
  // 防递归：被本服务拉起的 AI 若又加载了 feishu-local-ai 技能，脚本见到该标记会直接退出，不会自己调自己。
  sanitizedEnv.FEISHU_LOCAL_AI_NESTED = '1';
  if (id === 'gemini') {
    sanitizedEnv.CI = 'true';
    sanitizedEnv.NO_BROWSER = 'true';
  }
  const harnessDescriptor = getHarnessDescriptor(id);
  const isOverseasHarness =
    id !== 'ollama' &&
    id !== 'lmstudio' &&
    (!harnessDescriptor || harnessDescriptor.region !== 'cn');
  const shouldApplySystemProxy =
    isOverseasHarness &&
    (useSystemProxy === true || (useSystemProxy !== false && spawnImpl === spawn));
  if (shouldApplySystemProxy) {
    const proxied = buildOverseasCliProxyEnv({
      baseEnv: sanitizedEnv,
      useSystemProxy: true,
      platform,
      ...(typeof proxyExecFileSync === 'function' ? { execFileSyncImpl: proxyExecFileSync } : {}),
    });
    if (proxied && proxied.env) {
      Object.assign(sanitizedEnv, proxied.env);
    }
  }
  await sanitizeDeadLocalProxyEnv(sanitizedEnv, { timeoutMs: 150 });

  if (id === 'bl' && normalizedMode === 'edit') {
    const label = getHarnessLabel(id) || '阿里云百炼';
    return {
      ok: false,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: `${label}仅支持纯对话问答，不能直接修改电脑上的代码文件。请发「切换AI」改用 Antigravity、Codex、Claude 或 OpenCode。`,
    };
  }

  const customConfig = loadCustomHarnessesConfig({
    dataDir: dataDir || customStore?.dataDir || '',
    env: sanitizedEnv,
    existsSync,
    includeInternalSecrets: true,
    customStore,
  });
  const customEntry =
    customConfig.customHarnesses.find((item) => item.id === id && item.enabled !== false) || null;
  const expandedDirs = getExpandedSearchDirs({
    env: sanitizedEnv,
    platform,
    extraScanDirs: customConfig.extraScanDirs,
  }).filter((d) => existsSync(d));

  const compatTarget = resolveCompatApiTarget({
    id,
    customEntry,
    customStore,
    env: sanitizedEnv,
    platform,
    existsSync,
    expandedDirs,
    binaryPath,
    spawnImpl,
    ollamaBaseUrl,
    lmstudioBaseUrl,
  });

  if (compatTarget && compatTarget.delegateCarrier === 'claude') {
    const delegated = await runHarnessTask({
      attachments,
      harnessId: 'claude',
      mode: normalizedMode,
      prompt,
      cwd,
      nativeSessionId,
      model: safeModel || 'glm-4.7',
      effort: safeEffort,
      previousModel,
      previousEffort,
      portableContext,
      handoffPrompt,
      discoveredModels,
      timeoutMs,
      schemaPath,
      env: sanitizedEnv,
      spawnImpl,
      binaryPath,
      platform,
      dataDir,
      existsSync,
      execGit,
      onSpawn,
      onClose,
      onOutput,
      signal,
      extraEnv,
    });
    return {
      ...delegated,
      harnessId: returnedHarnessId,
    };
  }

  const isArkCodingPlan = id === 'ark-coding-plan';
  const resolvedCarrier = isArkCodingPlan
    ? resolveArkCodingPlanCarrier({ carrier, env: sanitizedEnv, platform, existsSync, expandedDirs })
    : '';
  const resolvedModel =
    safeModel ||
    (isArkCodingPlan
      ? String(sanitizedEnv?.ARK_CODING_PLAN_MODEL || sanitizedEnv?.ARK_MODEL || sanitizedEnv?.DOUBAO_MODEL || 'ark-code-latest').trim()
      : customEntry?.defaultModel || '');

  const targetModelSpec = resolveModelExecutionSpec(id, {
    model: resolvedModel,
    effort: safeEffort,
    discoveredModels,
    carrier: resolvedCarrier,
  });

  if (compatTarget) {
    const handoffInjectedPrompt =
      portableContext || handoffPrompt
        ? buildPortableHandoffPrompt(prompt, portableContext, handoffPrompt)
        : String(prompt ?? '');
    try {
      const apiRes = await executeViaOpenAiCompatRunner(compatTarget, {
        harnessId: returnedHarnessId,
        model: targetModelSpec.cliModel || resolvedModel,
        effort: targetModelSpec.cliEffort,
        mode: normalizedMode,
        prompt: handoffInjectedPrompt,
        cwd,
        timeoutMs,
        env: sanitizedEnv,
        signal,
        onOutput,
        fetchImpl,
        compatRunnerModule,
        customStore,
        dataDir: dataDir || customStore?.dataDir || '',
      });
      return {
        ok: Boolean(apiRes.ok),
        aborted: Boolean(apiRes.aborted),
        harnessId: returnedHarnessId,
        text: apiRes.text || '',
        structured: apiRes.structured || null,
        nativeSessionId: apiRes.nativeSessionId || '',
        usage: apiRes.usage || null,
        quotaExhausted: Boolean(apiRes.quotaExhausted),
        authRequired: Boolean(apiRes.authRequired),
        resolvedModel: apiRes.resolvedModel || targetModelSpec.cliModel || compatTarget.defaultModel || '',
        resolvedEffort: targetModelSpec.cliEffort || '',
        effortDegraded: Boolean(targetModelSpec.effortDegraded),
        startedFreshSessionForModelChange: false,
        durationMs: Date.now() - startedAt,
        error: apiRes.error || '',
      };
    } catch (err) {
      return {
        ok: false,
        harnessId: returnedHarnessId,
        text: '',
        structured: null,
        nativeSessionId: '',
        usage: null,
        quotaExhausted: false,
        authRequired: false,
        durationMs: Date.now() - startedAt,
        error: redactSensitive(String(err?.message || err)),
      };
    }
  }

  const resolvedCustomCmd = customCmd || sanitizedEnv?.CUSTOM_HARNESS_CMD || '';
  let effectiveSessionId = String(nativeSessionId || '').trim();
  let effectivePrompt = String(prompt ?? '');
  let startedFreshSessionForModelChange = false;

  if (effectiveSessionId && (previousModel || previousEffort)) {
    const prevModelSpec = resolveModelExecutionSpec(id, {
      model: previousModel,
      effort: previousEffort,
      discoveredModels,
      carrier: resolvedCarrier,
    });
    const modelChanged =
      (prevModelSpec.cliModel || '') !== (targetModelSpec.cliModel || '') ||
      (prevModelSpec.cliEffort || '') !== (targetModelSpec.cliEffort || '');
    if (modelChanged && !targetModelSpec.supportsModelChangeOnResume) {
      effectiveSessionId = '';
      effectivePrompt = buildPortableHandoffPrompt(prompt, portableContext, handoffPrompt);
      startedFreshSessionForModelChange = true;
    }
  }

  const preliminaryExecPath = resolveExecutableForRun(isArkCodingPlan ? resolvedCarrier : id, id, {
    binaryPath: binaryPath || customEntry?.binPath || '',
    env: sanitizedEnv,
    platform,
    existsSync,
    pathOverrides: customConfig.pathOverrides,
    extraScanDirs: customConfig.extraScanDirs.filter((d) => existsSync(d)),
    expandedDirs,
  });

  let spec;
  try {
    spec = buildHarnessArgs({
      attachments,
      harnessId: id,
      mode: normalizedMode,
      prompt: effectivePrompt,
      nativeSessionId: effectiveSessionId,
      model: resolvedModel,
      effort: safeEffort,
      schemaPath,
      customCmd: resolvedCustomCmd,
      customHarnessEntry: customEntry,
      carrier: resolvedCarrier,
      discoveredModels,
      preferJsonMode: true,
      binaryHint: preliminaryExecPath,
      isGroup,
      allowEdits,
      strictReadonly,
    });
  } catch (err) {
    return {
      ok: false,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: redactSensitive(String(err?.message || err)),
    };
  }

  const effectiveId = spec.effectiveHarnessId || id;
  const needsGitReadOnlyCheck = normalizedMode === 'plan' && !NATIVE_PLAN_MODE_IDS.has(effectiveId);

  const captureGitStatus = async () => {
    if (typeof execGit === 'function') {
      return execGit(['status', '--porcelain'], cwd);
    }
    if (spawnImpl !== spawn) {
      return null;
    }
    return defaultCaptureGitStatus(cwd, { env: sanitizedEnv, platform, spawnImpl });
  };

  const beforeGitStatus = needsGitReadOnlyCheck ? await captureGitStatus() : null;

  const execCommandPath = resolveExecutableForRun(effectiveId, spec.defaultBin, {
    binaryPath: binaryPath || customEntry?.binPath || '',
    env: sanitizedEnv,
    platform,
    existsSync,
    pathOverrides: customConfig.pathOverrides,
    extraScanDirs: customConfig.extraScanDirs.filter((d) => existsSync(d)),
    expandedDirs,
  });

  const runWithSpec = async (activeSpec, rawPromptText = effectivePrompt) => {
    const promptForStdin =
      activeSpec.effectivePrompt !== undefined ? activeSpec.effectivePrompt : String(rawPromptText ?? '');
    const invocation = prepareSpawnInvocation({
      harnessId: effectiveId,
      command: execCommandPath,
      args: activeSpec.args,
      promptArgIndex: activeSpec.promptArgIndex,
      promptTransport: activeSpec.promptTransport || 'arg',
      promptText: promptForStdin,
      hasExplicitPromptPlaceholder: Boolean(activeSpec.hasExplicitPromptPlaceholder),
      platform,
      env: sanitizedEnv,
      existsSync,
    });
    return executeChildProcess(invocation, {
      cwd,
      env: sanitizedEnv,
      timeoutMs,
      platform,
      spawnImpl,
      structuredJsonStdout: Boolean(activeSpec.structuredJsonStdout),
      onSpawn,
      onClose,
      onOutput,
      signal,
    });
  };

  let rawResult;
  try {
    rawResult = await runWithSpec(spec);
  } catch (err) {
    return {
      ok: false,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs: Date.now() - startedAt,
      error: redactSensitive(String(err?.message || err)),
    };
  }

  if (
    effectiveSessionId &&
    (spec.resolvedModel || spec.resolvedEffort) &&
    !rawResult.timedOut &&
    rawResult.exitCode !== 0 &&
    (UNSUPPORTED_FLAG_RE.test(`${rawResult.stderr}\n${rawResult.stdout}`) ||
      RESUME_MODEL_CONFLICT_RE.test(`${rawResult.stderr}\n${rawResult.stdout}`))
  ) {
    const freshPrompt = buildPortableHandoffPrompt(prompt, portableContext, handoffPrompt);
    const freshSpec = buildHarnessArgs({
      attachments,
      harnessId: id,
      mode: normalizedMode,
      prompt: freshPrompt,
      nativeSessionId: '',
      model: resolvedModel,
      effort: safeEffort,
      schemaPath,
      customCmd: resolvedCustomCmd,
      customHarnessEntry: customEntry,
      carrier: resolvedCarrier,
      discoveredModels,
      preferJsonMode: true,
      binaryHint: execCommandPath,
    });
    effectiveSessionId = '';
    effectivePrompt = freshPrompt;
    startedFreshSessionForModelChange = true;
    rawResult = await runWithSpec(freshSpec, freshPrompt);
  }

  if (
    spec.canFallback &&
    !rawResult.timedOut &&
    rawResult.exitCode !== 0 &&
    UNSUPPORTED_FLAG_RE.test(`${rawResult.stderr}\n${rawResult.stdout}`)
  ) {
    const fallbackSpec = buildHarnessArgs({
      attachments,
      harnessId: effectiveId,
      mode: normalizedMode,
      prompt: effectivePrompt,
      model: resolvedModel,
      discoveredModels,
      useFallback: true,
      binaryHint: execCommandPath,
    });
    rawResult = await runWithSpec(fallbackSpec);
  }

  const durationMs = Date.now() - startedAt;
  const friendlyLabel = getHarnessLabel(returnedHarnessId) || returnedHarnessId;

  if (rawResult.aborted) {
    return {
      ok: false,
      aborted: true,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs,
      error: `${friendlyLabel} 本次任务已停止`,
    };
  }

  if (rawResult.timedOut) {
    return {
      ok: false,
      harnessId: returnedHarnessId,
      text: '',
      structured: null,
      nativeSessionId: '',
      usage: null,
      quotaExhausted: false,
      authRequired: false,
      durationMs,
      error: redactSensitive(
        `${friendlyLabel} 响应超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒），已自动停止，可重试或发「切换AI」换一个助手`,
      ),
    };
  }

  if (needsGitReadOnlyCheck && beforeGitStatus !== null) {
    const afterGitStatus = await captureGitStatus();
    if (afterGitStatus !== null && afterGitStatus !== beforeGitStatus) {
      return {
        ok: false,
        harnessId: returnedHarnessId,
        text: '',
        structured: null,
        nativeSessionId: '',
        usage: null,
        quotaExhausted: false,
        authRequired: false,
        durationMs,
        error: `安全拦截：${friendlyLabel} 在只读模式下改动了目标目录文件，已阻止继续操作`,
      };
    }
  }

  const parsed = parseHarnessOutput({
    harnessId: returnedHarnessId,
    stdout: rawResult.stdout,
    stderr: rawResult.stderr,
    exitCode: rawResult.exitCode,
    prompt: effectivePrompt,
  });

  return {
    ...parsed,
    harnessId: returnedHarnessId,
    resolvedModel: spec.resolvedModel || '',
    resolvedEffort: spec.resolvedEffort || '',
    effortDegraded: Boolean(spec.effortDegraded),
    startedFreshSessionForModelChange,
    durationMs,
  };
}
