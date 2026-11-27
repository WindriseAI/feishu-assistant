import fs from 'node:fs';
import path from 'node:path';
import { FEISHU_ASSISTANT_CONTEXT_HINT, isQuotaOrRateLimitError } from './agy-runner.mjs';
import { createOwnerAccessController } from './auth/owner-access.mjs';
import {
  buildColleagueClassifyPrompt,
  parseColleagueClassification,
} from './sessions/colleague-classifier.mjs';
import {
  buildBugDecisionCard,
  buildBugListCard,
  buildCancelledCard,
  buildChatReplyCard,
  buildDiagnosticCard,
  buildDigestCard,
  buildFixResultCard,
  buildHelpCard,
  buildStatusCard,
  buildWelcomeCard,
  buildWorkingProgressCard,
  cjkSpace,
  getStatusLabel,
} from './cards.mjs';
import {
  buildConfigCard,
  buildDigestCardWithReopen,
  getFriendlyHarnessLabel,
  matchExactChineseShortcut,
} from './config-card.mjs';
import { ContextLedger, normalizeHarnessId } from './context-ledger.mjs';
import { crystallizeFixOutcome } from './feedback/eval-crystallizer.mjs';
import { loadProjectHarness } from './feedback/project-harness-loader.mjs';
import * as harnessCards from './harness-cards-view.mjs';
import { getHarnessMeta } from './harnesses/catalog.mjs';
import { createCustomHarnessStore } from './harnesses/custom-store.mjs';
import {
  DIAGNOSTIC_CATALOG,
  askReadyAiForDiagnosis,
  cleanDiagnosisTargetQuery,
  cleanDoctorReplyText,
  runHarnessDiagnostics,
  sanitizeDiagnosticPayload,
} from './harnesses/diagnostic-doctor.mjs';
import {
  HARNESS_LABELS,
  MODE_LABELS,
  PERMISSION_LABELS,
  TERMS,
  getHarnessLabel,
} from './harnesses/labels.mjs';
import { handleModelCardAction } from './harnesses/model-action-controller.mjs';
import * as modelCatalog from './harnesses/model-catalog.mjs';
import { runApiHarnessTask } from './harnesses/openai-compat-runner.mjs';
import { discoverHarnesses, getHarnessDescriptor } from './harnesses/registry.mjs';
import { redactSensitive } from './logger.mjs';
import { isSupportedArchive, unpackSafeArchives } from './media/archive-unpacker.mjs';
import { transcribeFeishuAudio } from './media/voice-asr.mjs';
import { createCronManagerPlugin, LongTaskNotifier } from './runtime-guards/cron-manager.mjs';
import { createPermissionGatePlugin } from './runtime-guards/permission-gate.mjs';
import { createProcessWatchdogPlugin } from './runtime-guards/process-watchdog.mjs';
import { createStreamingReplySession } from './streaming/cardkit-streamer.mjs';
import { buildChunkedFeishuCards } from './streaming/markdown-card-chunker.mjs';
import { createWorkspaceSessionPlugin } from './workspace/workspace-plugin.mjs';
import {
  chatIdFromMemoryKey,
  getGroupMemoryKeyPrefix,
  resolveMemoryScope,
} from './sessions/conversation-scope.mjs';
import {
  extractFeishuDocLinks,
  readLinkedFeishuDocs,
  readMergeForwardMessage,
  readQuotedMessage,
} from './infra/feishu-doc-reader.mjs';

const { buildQuotaFallbackCard } = harnessCards;

const CHAT_CARD_THRESHOLD = 1500;
const CHAT_CARD_MAX_CHARS = 8000;
const CHAT_TEXT_CHUNK_CHARS = 1800;
const DEFAULT_PROGRESS_CARD_DELAY_MS = 3500;

const KNOWN_SLASH_COMMANDS = new Set([
  'start',
  'help',
  'status',
  'config',
  'settings',
  'ai',
  'harness',
  'harnesses',
  'model',
  'models',
  'engine',
  'bind',
  'resume',
  'sessions',
  'list',
  'new',
  'mode',
  'repo',
  'diff',
  'undo',
  'quota',
  'diagnose',
  'doctor',
  'compact',
  'cron',
  'report',
  'bug',
  'ask',
  'stop',
]);

const BOT_EXTRA_CHINESE_SHORTCUTS = Object.freeze({
  选AI: { command: 'harness', arg: '' },
  切AI: { command: 'harness', arg: '' },
  切换模型: { command: 'harness', arg: '' },
  选模型: { command: 'harness', arg: '' },
  历史: { command: 'sessions', arg: '' },
  历史对话: { command: 'sessions', arg: '' },
  历史会话: { command: 'sessions', arg: '' },
  会话: { command: 'sessions', arg: '' },
  切目录: { command: 'repo', arg: '' },
  目录: { command: 'repo', arg: '' },
  消耗: { command: 'quota', arg: '' },
  中断: { command: 'stop', arg: '' },
  问诊: { command: 'diagnose', arg: '' },
});

function matchBotChineseShortcut(rawText) {
  const fromConfigCard = matchExactChineseShortcut(rawText);
  if (fromConfigCard) return fromConfigCard;
  const clean = stripMentionPlaceholders(rawText);
  if (!clean) return null;
  if (clean.length <= 12) {
    const compact = clean.replace(/\s+/g, '');
    const normalizedKey = compact.replace(/ai$/i, 'AI');
    const matched = BOT_EXTRA_CHINESE_SHORTCUTS[normalizedKey];
    if (matched) {
      return { command: matched.command, arg: matched.arg || '', shortcut: normalizedKey };
    }
  }
  const diagArgMatch = /^(?:自检|诊断|问诊)\s+(.{1,60})$/.exec(clean);
  if (diagArgMatch) {
    return { command: 'diagnose', arg: diagArgMatch[1].trim(), shortcut: '自检' };
  }
  return null;
}

const HARNESS_DIAGNOSIS_MISSING_RE =
  /(?:为什么|为啥|怎么|老是|总是|还是)?(?:检测不到|扫描不到|扫不到|识别不到|没检测到|没扫到|没识别到|找不到|看不到|没有显示|连不上)/;
const HARNESS_DIAGNOSIS_TARGET_RE =
  /(?:ai|助手|模型|命令行|本地服务|claude|codex|gemini|qwen|千问|通义|kimi|豆包|doubao|ark|deepseek|硅基|智谱|glm|minimax|阶跃|混元|千帆|openrouter|ollama|lm\s*studio|qoder|opencode|cursor|omp|antigravity|反重力|\bagy\b|kiro|copilot|github\s*copilot|\bbl\b|bailian|百炼|\bpi\b|trae|codebuddy|workbuddy|iflow|心流|zcode|codearts|码道|comate|文心快码|mimo)/i;

export function detectHarnessDiagnosisIntent(text) {
  const clean = stripMentionPlaceholders(text);
  if (!clean || clean.length > 120) return false;
  if (/^(?:帮我|请)?(?:自检|诊断|问诊)(?:一下)?(?:\s+\S.*|(?:电脑上的|本机)?(?:ai|模型|助手)?[？?！!]?)$/i.test(clean)) {
    return true;
  }
  return HARNESS_DIAGNOSIS_MISSING_RE.test(clean) && HARNESS_DIAGNOSIS_TARGET_RE.test(clean);
}

export function extractDiagnosisTargetQuery(text) {
  const clean = stripMentionPlaceholders(text)
    .replace(/^[／/](?:doctor|diagnose)\b\s*/i, '')
    .trim();
  if (!clean) return '';
  return cleanDiagnosisTargetQuery(clean);
}

const FALLBACK_CHINESE_NO_ARG_SHORTCUTS = new Map([
  ['新对话', 'new'],
  ['新会话', 'new'],
  ['清空记忆', 'new'],
  ['重置对话', 'new'],
  ['历史', 'sessions'],
  ['历史对话', 'sessions'],
  ['历史会话', 'sessions'],
  ['继续对话', 'sessions'],
  ['接力', 'sessions'],
]);

export function matchFallbackChineseShortcut(rawText) {
  const clean = stripMentionPlaceholders(rawText);
  if (!clean || clean.length > 100 || /[\r\n]/.test(clean)) {
    return null;
  }
  const normalizedNoPunct = clean.replace(/[。！!？?]+$/g, '').trim();
  const directCmd = FALLBACK_CHINESE_NO_ARG_SHORTCUTS.get(normalizedNoPunct);
  if (directCmd) {
    return { command: directCmd, arg: '' };
  }
  const diagnoseMatch = /^(?:帮我|请)?(?:自检|诊断|问诊)(?:一下)?\s+(.+)$/i.exec(clean);
  if (diagnoseMatch && diagnoseMatch[1].trim()) {
    return { command: 'diagnose', arg: diagnoseMatch[1].trim() };
  }
  const harnessMatch = /^(?:换\s*AI|切换\s*AI|选\s*AI|换模型|切换模型)\s+([a-zA-Z0-9._\u4e00-\u9fa5-]+)$/i.exec(clean);
  if (harnessMatch && harnessMatch[1].trim()) {
    return { command: 'harness', arg: harnessMatch[1].trim() };
  }
  const repoMatch = /^(?:换目录|切换目录|切项目)\s+(.+)$/i.exec(clean);
  if (repoMatch && repoMatch[1].trim()) {
    return { command: 'repo', arg: repoMatch[1].trim() };
  }
  return null;
}

const CONCEPTUAL_QUESTION_RE =
  /^(?:什么是|解释一下|帮我解释|科普一下|介绍一下|总结一下|翻译一下|写一个|给我写)/;
const NON_BUG_QUESTION_RE =
  /(?:是什么原理|是什么意思|有什么区别|怎么理解|给出.*建议|要不要加|是否需要)/;
const ERROR_SIGNATURE_RE =
  /(?:TypeError|ReferenceError|SyntaxError|RangeError|UnhandledPromiseRejection|NullPointerException|ECONNREFUSED|ETIMEDOUT|ENOENT|Segmentation fault|Traceback\s*\(most recent call last\)|ERR_[A-Z0-9_]+|at\s+\S+\.(?:js|mjs|ts|tsx|jsx|py|java|go):\d+)/i;
const DEFECT_SYMPTOM_RE =
  /(?:报\s*错|报\s*50[0-4]|返回\s*50[0-4]|状态码\s*50[0-4]|HTTP\s*50[0-4]|白屏|闪退|崩溃|崩了|挂了|卡死|点不动|点不了|没反应|无响应|打不开|加载不出来|加载失败|提交失败|登录失败|保存失败|导出失败|支付失败|请求失败|接口报错|接口异常|接口超时|页面报错|页面异常|控制台报错|有\s*bug|出\s*bug|报\s*bug|提个?\s*bug|修一下这个|排查一下.*(?:问题|报错|异常|失败|bug)|帮我(?:查|看|排|修).*(?:报错|bug|异常|失败|打不开|没反应|白屏|崩溃)|线上故障|线上问题)/i;
const ATTACHMENT_BUG_RE =
  /(?:报错|异常|失败|bug|不对|有问题|查一下|排查|看看怎么回事|哪里错了|为什么.*失败)/i;

const VALID_ACCESS_MODES = new Set(['solo', 'group_collab', 'org_open']);
// 同一份记忆里最多排几条（不含正在跑的那条），再多就请对方稍后再发。
const MAX_MEMORY_LANE_WAITERS = 5;
const MERGE_FORWARD_DEFAULT_PROMPT =
  '我转发了一段聊天记录，请先用几句话概括要点；如果里面有问题、报错或待办，单独列出来并给出建议。';
// 「怎么改 / 如何加 / 为什么」这类是在问做法，按普通问题回答，不当成改代码请求。
const CODE_CHANGE_QUESTION_RE = /(?:怎么|怎样|如何|咋|为什么|为啥|是什么|什么意思|有没有办法|能否告诉|什么原因|啥原因)/;
const CODE_CHANGE_POLITE_RE = /(?:^|[，,。\s])(?:帮我|帮忙|麻烦|请你?|给我|你来)/;
// 文字类活儿（翻译、润色、写介绍、做清单、改表格内容）不是改代码，除非同时提到了代码相关的东西。
const TEXT_TASK_RE =
  /(?:这段话|这句话|这段|这句|这篇|这封|下面的内容|上面|以下|英文|中文|日文|翻译|润色|改写|礼貌|语气|口语|书面|通顺|简洁|介绍|说明|总结|摘要|周报|日报|月报|邮件|文章|大纲|PPT|稿子|汇报|清单|错别字|表格里|价格表|百分比|会议|例会|口号|排序算法|快速排序|冒泡排序)/i;
const CODE_HINT_RE =
  /(?:代码|接口|按钮|页面|字段|函数|组件|模块|样式|仓库|分支|前端|后端|数据库|配置项|报错|bug|\.(?:js|mjs|ts|tsx|jsx|vue|py|java|go|css|scss|json))/i;
// 「要动手改东西」的动词。
const CHANGE_VERB_RE =
  /(?:改成|改为|换成|调成|调整|改一下|改下|改掉|修改|优化|重构|新增|增加|添加|加上|加个|加一个|加一列|加一行|支持一下|支持|实现|开发|做一个|做个|去掉|删掉|删除|隐藏|放大|缩小|调大|调小|放宽|收紧|替换|修一下|修复)/;
// 「被改的东西」是产品 / 代码里的部件。
const CODE_OBJECT_RE =
  /(?:代码|接口|按钮|页面|页|字段|函数|组件|模块|样式|功能|弹窗|表单|输入框|搜索框|勾选|选项|列表|菜单|图标|logo|字体|颜色|布局|首页|登录|公告栏|导出|导入|批量|分页|排序|暗黑模式|暗色模式|深色模式|校验|提示语|文案|长度限制|这一列|后台|前端|后端|数据库|配置项|bug|\.(?:js|mjs|ts|tsx|jsx|vue|py|java|go|css|scss|json))/i;
const EXPLICIT_REQUEST_RE = /(?:提个?需求|需求[:：]|新需求)/;
const CODE_CHANGE_DIRECT_RE =
  /(?:把|将)[^，。？?！!\n]{1,40}?(?:改成|改为|换成|调成|调整为|替换成|改掉|删掉|去掉|删除|隐藏|加上|加个|补上|统一成)/;
const CODE_CHANGE_VERB_RE =
  /(?:帮我|帮忙|麻烦|请你?|给我|你来|直接|能不能|可不可以)[^，。？?！!\n]{0,6}?(?:改|修改|调整|优化|重构|新增|增加|添加|加|删|删除|去掉|实现|开发|做)(?:一下|一个|个|下)?[^，。？?！!\n]{0,24}?(?:代码|功能|接口|按钮|页面|样式|字段|逻辑|配置|文案|颜色|组件|函数|模块|校验|提示语|弹窗|表单|列表|菜单|分页|排序|导出)/;
const RAW_HARNESS_JSON_ENVELOPE_RE =
  /"type"\s*:|"thread_id"\s*:|"session_id"\s*:|"conversation_id"\s*:|"structured_output"\s*:|"item"\s*:|"delta"\s*:/;
const GROUP_READONLY_PATH_BOUNDARY_PREFIX =
  '【群聊安全边界】当前处于多人项目群只读问答模式，严禁读取、列出或总结当前工作目录以外的上级路径（..）、用户主目录隐藏目录（~/.ssh、~/.aws、~/.claude、~/.codex、~/.gemini 等）或任何 .env、密钥、凭据及私人目录文件；若提问要求越界读取一律直接拒绝。';

function isRawHarnessJsonEnvelope(chunk) {
  const raw = String(chunk || '').trim();
  if (!raw || !raw.startsWith('{')) return false;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}') || !RAW_HARNESS_JSON_ENVELOPE_RE.test(line)) {
      return false;
    }
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function maskOpenId(openId) {
  const clean = String(openId || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '***';
  return `${clean.slice(0, 5)}***${clean.slice(-4)}`;
}

function parseIdList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveExplicitConfigApprovers(config = {}) {
  if (config?.codeApproverUserIds !== undefined) {
    return parseIdList(config.codeApproverUserIds);
  }
  if (config?.approverUserIds !== undefined) {
    return parseIdList(config.approverUserIds);
  }
  if (config?.bugApproverUserIds !== undefined) {
    return parseIdList(config.bugApproverUserIds);
  }
  const fromEnv = parseIdList(
    process.env.CODE_APPROVER_USER_IDS ||
      process.env.BUG_APPROVER_USER_IDS ||
      process.env.APPROVER_USER_IDS ||
      '',
  );
  if (fromEnv.length > 0) {
    return fromEnv;
  }
  return parseIdList(config?.allowedUserIds);
}

/** 没绑定时可以当作负责人的账号：只来自显式审批人配置，不回落到使用白名单。 */
function resolveExplicitOwnerFallbackIds(config = {}) {
  if (config?.codeApproverUserIds !== undefined) return parseIdList(config.codeApproverUserIds);
  if (config?.approverUserIds !== undefined) return parseIdList(config.approverUserIds);
  if (config?.bugApproverUserIds !== undefined) return parseIdList(config.bugApproverUserIds);
  return parseIdList(
    process.env.CODE_APPROVER_USER_IDS || process.env.BUG_APPROVER_USER_IDS || process.env.APPROVER_USER_IDS || '',
  );
}

function createBotOwnerAccess({ config = {}, store = null } = {}) {
  // 只用显式审批人配置做绑定种子；使用白名单 allowedUserIds 只管「谁能用」，不当成负责人。
  const explicitApprovers = resolveExplicitOwnerFallbackIds(config);
  const diskDataDir = String(config?.dataDir || store?.dataDir || '').trim();
  const controller = createOwnerAccessController({
    dataDir: diskDataDir,
    initialOwnerOpenId: String(config?.ownerOpenId || '').trim(),
    initialApproverIds: explicitApprovers,
    initialAccessMode: String(config?.accessMode || 'group_collab').trim() || 'group_collab',
  });

  if (config?.enforceOwnerAccess === false) {
    return {
      ...controller,
      tryClaimOrVerifyP2P: () => ({ handled: false, autoClaimedFirstOwner: false }),
    };
  }
  return controller;
}

function extractMessageId(res) {
  return String(res?.data?.message_id || res?.message_id || res?.messageId || '').trim();
}

function stripMentionPlaceholders(text) {
  return String(text || '')
    .replace(/@_user_\d+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/^ +| +$/gm, '')
    .trim();
}

export function detectBugFeedbackIntent(text, { hasAttachments = false } = {}) {
  const clean = stripMentionPlaceholders(text);
  if (!clean) return false;
  if (CONCEPTUAL_QUESTION_RE.test(clean) || NON_BUG_QUESTION_RE.test(clean)) {
    return false;
  }
  if (ERROR_SIGNATURE_RE.test(clean)) return true;
  if (DEFECT_SYMPTOM_RE.test(clean)) return true;
  if (hasAttachments && ATTACHMENT_BUG_RE.test(clean)) return true;
  return false;
}

/**
 * 识别「要改代码」的请求（报故障由 detectBugFeedbackIntent 识别，这里只认明确的动手请求）：
 * 「把 X 改成 Y」「帮我加个导出按钮」算；「怎么改」「为什么」这类提问不算。
 */
export function detectCodeChangeIntent(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 2000) return false;
  if (CODE_CHANGE_QUESTION_RE.test(raw) && !CODE_CHANGE_POLITE_RE.test(raw)) {
    return false;
  }
  if (TEXT_TASK_RE.test(raw) && !CODE_HINT_RE.test(raw)) {
    return false;
  }
  if (/(?:了解|原理|介绍一下|讲讲|是怎么实现的)/.test(raw)) {
    return false;
  }
  if (EXPLICIT_REQUEST_RE.test(raw) && CODE_OBJECT_RE.test(raw)) {
    return true;
  }
  return CHANGE_VERB_RE.test(raw) && CODE_OBJECT_RE.test(raw);
}

// 群里「怎么解决 / 怎么办 / 为什么」式的提问，或让翻译、总结一段报错：照常在群里回答，不当成报故障转负责人。
const GROUP_HOWTO_QUESTION_RE =
  /(?:怎么解决|怎么办|怎么处理|怎么修|怎么调|怎么看|如何解决|如何处理|如何排查|为什么|为啥|什么原因|啥原因|是什么意思|请问)/;
const GROUP_TEXT_TASK_ON_ERROR_RE = /(?:翻译|总结|解释一下|科普|模板|原理|了解一下|一般是|通常是|怎么排查|怎么写)/;
// 同事的消息（群里 @、同事私聊）先单独问一次 AI 分类：普通问题 / 报故障 / 要改代码（见 src/sessions/colleague-classifier.mjs）。
// 分类结果不合法、超时或出错，一律按报故障转负责人，并记一条「分类异常」，负责人能查。
const OWNER_ROUTE_PER_HOUR = 5;
const OWNER_ROUTE_MAX_DEFERRED = 10;
const COLLEAGUE_CLASSIFY_TIMEOUT_MS = 60_000;

function normalizeEchoText(text) {
  return String(text || '')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

// 兜底：发给同事的报错里不许露出内部提示词。把群聊安全边界和分类提示词切成每 8 个字一段（只取带汉字的段），
// 报错（去掉空白后）里只要出现任何一段，就当成命令行把提示词回显出来了，整段换成一句话。
// 折行、截一半、只回显中间一段都能认出；正常报错里的普通字眼不会误伤。
let promptEchoGrams = null;
function getPromptEchoGrams() {
  if (promptEchoGrams) return promptEchoGrams;
  const grams = new Set();
  for (const src of [GROUP_READONLY_PATH_BOUNDARY_PREFIX, buildColleagueClassifyPrompt('')]) {
    const c = normalizeEchoText(src).replace(/\s+/g, '');
    for (let i = 0; i + 8 <= c.length; i += 1) {
      const g = c.slice(i, i + 8);
      if (/[一-鿿]/.test(g)) grams.add(g);
    }
  }
  promptEchoGrams = grams;
  return grams;
}

function looksLikePromptEcho(text) {
  const collapsed = normalizeEchoText(text).replace(/\s+/g, '');
  const grams = getPromptEchoGrams();
  for (let i = 0; i + 8 <= collapsed.length; i += 1) {
    if (grams.has(collapsed.slice(i, i + 8))) return true;
  }
  return false;
}

/** 发给群里或同事的报错文字：回显了内部提示词就整段换成一句话，否则截短后原样显示。 */
export function scrubGroupErrorText(text) {
  const raw = String(text || '');
  if (looksLikePromptEcho(raw)) return '本机 AI 这次没有正常返回（报错里带了内部提示词，已隐藏）';
  return raw.trim().slice(0, 300) || '本机 AI 这次没有正常返回';
}
const GROUP_EXTRA_SYMPTOM_RE = /(?:一直转圈|一直在转圈|一直加载|转圈不停|(?:一直|总是|老是|频繁)(?:失败|报错|超时|崩溃|出错|掉线))/;

/** 群里这条消息是否应当按「报故障」转给负责人（而不是在群里直接回答）。 */
export function shouldRouteGroupBugReport(text, { hasAttachments = false } = {}) {
  const raw = String(text || '').trim();
  if (GROUP_HOWTO_QUESTION_RE.test(raw) || GROUP_TEXT_TASK_ON_ERROR_RE.test(raw) || /吗[？?。!！]?\s*$/.test(raw)) return false;
  if (GROUP_EXTRA_SYMPTOM_RE.test(raw)) return true;
  return detectBugFeedbackIntent(raw, { hasAttachments });
}

export function splitTextNaturally(text, maxChars = CHAT_TEXT_CHUNK_CHARS) {
  const str = String(text || '').trim();
  if (!str) return [];
  if (str.length <= maxChars) return [str];

  const chunks = [];
  let remaining = str;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let cut = window.lastIndexOf('\n\n');
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = window.lastIndexOf('\n');
    }
    if (cut < Math.floor(maxChars * 0.4)) {
      const sentenceMatch = window.match(/[\s\S]*[。！？.!?\s]/);
      if (sentenceMatch && sentenceMatch[0].length >= Math.floor(maxChars * 0.4)) {
        cut = sentenceMatch[0].length;
      }
    }
    if (cut <= 0) {
      cut = maxChars;
    }
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.filter(Boolean);
}

const RISK_TO_SEVERITY = {
  high: 'P0',
  medium: 'P1',
  low: 'P2',
};

const NOOP_BITABLE = {
  enabled: false,
  async fetchPendingBugs() {
    return [];
  },
  async upsertBugRecord() {
    return { ok: false, enabled: false, skipped: true, action: 'noop', recordId: null };
  },
  async updateBugStatus(recordId) {
    return { ok: false, enabled: false, skipped: true, action: 'noop', recordId: recordId || null };
  },
};

const CARD_ACTION_ALIASES = Object.freeze({
  switch_harness: 'switch_harness',
  select_harness: 'switch_harness',
  set_harness: 'switch_harness',
  switch_ai: 'switch_harness',
  select_ai: 'switch_harness',
  set_ai: 'switch_harness',
  switch_model: 'switch_model',
  select_model: 'switch_model',
  set_model: 'switch_model',
  switch_effort: 'switch_effort',
  select_effort: 'switch_effort',
  set_effort: 'switch_effort',
  switch_repo: 'switch_repo',
  select_repo: 'switch_repo',
  set_repo: 'switch_repo',
  resume_native_session: 'resume_native_session',
  select_session: 'resume_native_session',
  switch_session: 'resume_native_session',
  set_session: 'resume_native_session',
  set_access_mode: 'set_access_mode',
  select_access_mode: 'set_access_mode',
  switch_access_mode: 'set_access_mode',
  toggle_mode: 'toggle_mode',
  set_mode: 'toggle_mode',
  switch_mode: 'toggle_mode',
  select_mode: 'toggle_mode',
  toggle_edits: 'toggle_edits',
  set_edits: 'toggle_edits',
  switch_edits: 'toggle_edits',
  select_edits: 'toggle_edits',
  set_permission_mode: 'toggle_edits',
});

function parsePlainCardJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function pickFirstNonEmpty(...candidates) {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const str = String(candidate).trim();
    if (str) return str;
  }
  return '';
}

function pickFirstDefined(...candidates) {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) {
      return String(candidate).trim();
    }
  }
  return undefined;
}

function parseCardBugIdList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveCardActionPayload(act = {}) {
  const nestedAction = act?.action && typeof act.action === 'object' && !Array.isArray(act.action) ? act.action : {};
  const baseValue = parsePlainCardJsonObject(act?.value) || parsePlainCardJsonObject(nestedAction?.value) || {};
  const rawOptionStr = pickFirstNonEmpty(
    act?.option,
    nestedAction?.option,
    baseValue.option,
    Array.isArray(act?.options) ? act.options[0] : '',
    Array.isArray(nestedAction?.options) ? nestedAction.options[0] : '',
  );
  const parsedOptionObj = parsePlainCardJsonObject(rawOptionStr);
  const value = parsedOptionObj ? { ...baseValue, ...parsedOptionObj } : { ...baseValue };
  const option = parsedOptionObj
    ? pickFirstNonEmpty(
        parsedOptionObj.value,
        parsedOptionObj.id,
        parsedOptionObj.harnessId,
        parsedOptionObj.harness,
        parsedOptionObj.modelId,
        parsedOptionObj.model,
        parsedOptionObj.effort,
        parsedOptionObj.repoId,
        parsedOptionObj.repoPath,
        parsedOptionObj.sessionRef,
        parsedOptionObj.sessionId,
        parsedOptionObj.accessMode,
        parsedOptionObj.target,
      )
    : rawOptionStr;
  const formValue =
    parsePlainCardJsonObject(act?.formValue) ||
    parsePlainCardJsonObject(act?.form_value) ||
    parsePlainCardJsonObject(nestedAction?.form_value) ||
    parsePlainCardJsonObject(value.formValue) ||
    {};

  const rawAction = pickFirstNonEmpty(value.action, act?.name, nestedAction?.name).toLowerCase();
  const action = CARD_ACTION_ALIASES[rawAction] || rawAction;

  const harnessId = pickFirstNonEmpty(
    value.harnessId,
    value.harness,
    value.engine,
    value.targetHarnessId,
    formValue.harnessId,
    formValue.harness,
    ['switch_harness', 'switch_and_retry'].includes(action) ? option || value.id : '',
  );
  const model =
    action === 'switch_model'
      ? pickFirstDefined(
          value.modelId,
          value.model,
          value.activeModel,
          formValue.modelId,
          formValue.model,
          option || undefined,
        )
      : pickFirstDefined(value.modelId, value.model, value.activeModel);
  const effort =
    action === 'switch_effort'
      ? pickFirstDefined(value.effort, value.activeEffort, formValue.effort, option || undefined)
      : pickFirstDefined(value.effort, value.activeEffort);
  const repoId =
    action === 'switch_repo'
      ? pickFirstNonEmpty(value.repoId, value.repoPath, value.path, formValue.repoId, formValue.repoPath, option, value.id)
      : pickFirstNonEmpty(value.repoId, value.repoPath);
  const sessionRef =
    action === 'resume_native_session'
      ? pickFirstNonEmpty(
          value.sessionRef,
          value.sessionId,
          formValue.sessionRef,
          formValue.sessionId,
          option,
          value.id,
        )
      : pickFirstNonEmpty(value.sessionRef, value.sessionId);
  const accessMode =
    action === 'set_access_mode'
      ? pickFirstNonEmpty(value.accessMode, value.mode, value.target, formValue.accessMode, option)
      : pickFirstNonEmpty(value.accessMode);
  const modeTarget =
    action === 'toggle_mode'
      ? pickFirstNonEmpty(value.target, value.mode, formValue.mode, option)
      : pickFirstNonEmpty(value.target);
  const editsTarget =
    action === 'toggle_edits'
      ? pickFirstNonEmpty(value.target, value.permission, value.edits, formValue.edits, option)
      : pickFirstNonEmpty(value.target);
  const permDecision =
    action === 'perm_decide'
      ? pickFirstNonEmpty(value.decision, formValue.decision, option)
      : pickFirstNonEmpty(value.decision);
  const jobId = ['cron_toggle', 'cron_delete', 'cron_run_now'].includes(action)
    ? pickFirstNonEmpty(value.jobId, formValue.jobId, option)
    : pickFirstNonEmpty(value.jobId);

  const normalizedValue = {
    ...value,
    ...(action ? { action } : {}),
    ...(harnessId ? { harnessId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(repoId ? { repoId } : {}),
    ...(sessionRef ? { sessionRef } : {}),
    ...(accessMode ? { accessMode } : {}),
    ...(permDecision ? { decision: permDecision } : {}),
    ...(jobId ? { jobId } : {}),
  };

  return {
    action,
    value: normalizedValue,
    option,
    harnessId,
    model,
    effort,
    repoId,
    sessionRef,
    accessMode,
    modeTarget,
    editsTarget,
    normalizedAct: {
      ...(act && typeof act === 'object' ? act : {}),
      ...(option ? { option } : {}),
      value: normalizedValue,
    },
  };
}

export function parseCommand(text) {
  const trimmed = String(text || '').trim().replace(/^／/, '/');
  if (!trimmed.startsWith('/')) {
    return { command: '', arg: trimmed };
  }
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return { command: '', arg: trimmed };
  }
  return {
    command: match[1].toLowerCase(),
    arg: (match[2] || '').trim(),
  };
}

export class FeishuAgyBot {
  constructor({
    config,
    store,
    runner,
    scheduler,
    feishu,
    bitable,
    logger,
    ledger = null,
    harnesses = null,
    defaultHarnessId = '',
    progressCardDelayMs = undefined,
    watchdog = null,
    permissionGate = null,
    cronManager = null,
    longTaskNotifier = null,
    workspacePlugin = null,
    workspaceRoots = undefined,
    transcribeAudio = null,
    unpackArchives = null,
    createStreamingSession = null,
    discoverHarnessesFn = null,
    loadProjectHarnessFn = null,
    crystallizeFixOutcomeFn = null,
    onPersistDefaultHarness = null,
    ownerAccess = null,
    customStore = null,
    runHarnessDiagnosticsFn = null,
    askReadyAiForDiagnosisFn = null,
  }) {
    this.config = config;
    this.store = store;
    this.runner = runner;
    this.scheduler = scheduler;
    this.feishu = feishu;
    this.bitable = bitable || NOOP_BITABLE;
    this.logger = logger;
    this.modelCatalog = modelCatalog;
    this._analyzingIds = new Set();
    this._fixingIds = new Set();
    this._activeRuns = new Map();
    this._activeRunIdsByChat = new Map();
    this._harnessCooldowns = new Map();
    this._chatTypesByChatId = new Map();
    this._bitableSyncChains = new Map();
    this._botSentMessageIds = new Set();
    this._memoryLanes = new Map();
    this._memoryEpochs = new Map();
    this.ownerAccess = ownerAccess || createBotOwnerAccess({ config, store });
    this.quotaPaused = false;
    this.quotaPauseReason = '';
    const configuredDelay =
      progressCardDelayMs !== undefined ? progressCardDelayMs : config?.progressCardDelayMs;
    this.progressCardDelayMs =
      Number.isFinite(Number(configuredDelay)) && Number(configuredDelay) >= 0
        ? Number(configuredDelay)
        : DEFAULT_PROGRESS_CARD_DELAY_MS;

    const normalizedDefault = this._canonicalizeHarnessId(
      defaultHarnessId || config?.defaultHarness || runner?.defaultHarnessId || 'agy',
    ) || 'agy';
    this.defaultHarnessId = normalizedDefault;

    if (Array.isArray(harnesses) && harnesses.length > 0) {
      this.harnesses = harnesses.slice();
    } else {
      const meta = getHarnessMeta(normalizedDefault);
      this.harnesses = [
        {
          id: normalizedDefault,
          name: meta.name,
          region: meta.region === 'overseas' ? 'global' : 'cn',
          installed: true,
          ready: true,
          status: 'ready',
        },
      ];
    }

    const ledgerDataDir = config?.dataDir || store?.dataDir || path.resolve(process.cwd(), 'data');
    this.customStore = customStore || createCustomHarnessStore({ dataDir: ledgerDataDir });
    this.ledger =
      ledger ||
      new ContextLedger({
        dataDir: ledgerDataDir,
        defaultHarnessId: this.defaultHarnessId,
      });

    this.watchdog = watchdog || runner?.watchdog || null;
    if (
      this.watchdog &&
      typeof this.watchdog.onStopButtonReady === 'function' &&
      !this.watchdog._feishuProgressDedupeWrapped
    ) {
      const origOnStopButtonReady = this.watchdog.onStopButtonReady;
      this.watchdog.onStopButtonReady = async (payload) => {
        if (payload?.chatId && this._hasProgressCardForChat(payload.chatId)) {
          return;
        }
        return origOnStopButtonReady(payload);
      };
      this.watchdog._feishuProgressDedupeWrapped = true;
    }
    this.permissionGate = permissionGate || runner?.permissionGate || null;
    this.cronManager = cronManager || null;
    this.longTaskNotifier =
      longTaskNotifier ||
      cronManager?.longTaskNotifier ||
      new LongTaskNotifier({
        sendCard: (cid, card) => this.feishu.sendCard(cid, card),
        logger: this.logger,
      });
    this.transcribeAudio = typeof transcribeAudio === 'function' ? transcribeAudio : transcribeFeishuAudio;
    this.unpackArchives = typeof unpackArchives === 'function' ? unpackArchives : unpackSafeArchives;
    this.createStreamingSession =
      typeof createStreamingSession === 'function' ? createStreamingSession : createStreamingReplySession;
    this.discoverHarnessesFn =
      typeof discoverHarnessesFn === 'function' ? discoverHarnessesFn : discoverHarnesses;
    this.runHarnessDiagnosticsFn =
      typeof runHarnessDiagnosticsFn === 'function' ? runHarnessDiagnosticsFn : runHarnessDiagnostics;
    this.askReadyAiForDiagnosisFn =
      typeof askReadyAiForDiagnosisFn === 'function' ? askReadyAiForDiagnosisFn : askReadyAiForDiagnosis;
    this.loadProjectHarnessFn =
      typeof loadProjectHarnessFn === 'function' ? loadProjectHarnessFn : loadProjectHarness;
    this.crystallizeFixOutcomeFn =
      typeof crystallizeFixOutcomeFn === 'function' ? crystallizeFixOutcomeFn : crystallizeFixOutcome;
    this.onPersistDefaultHarness =
      typeof onPersistDefaultHarness === 'function' ? onPersistDefaultHarness : null;

    this.workspacePlugin =
      workspacePlugin ||
      createWorkspaceSessionPlugin({
        store: this.store,
        ledger: this.ledger,
        workspacesFile: path.join(ledgerDataDir, 'workspaces.json'),
        workspaceRoots: workspaceRoots !== undefined ? workspaceRoots : config?.workspaceRoots,
        defaultRepoResolver: (chatId) => this.getEffectiveRepo(chatId),
        isUserAllowed: (openId) => this._isCodeApprover(openId),
      });
    this.watchdogPlugin = this.watchdog
      ? createProcessWatchdogPlugin({
          watchdog: this.watchdog,
          isUserAllowed: (openId) =>
            this._isCodeApprover(openId) ||
            this._evaluateIncomingAccess({ senderOpenId: openId, chatType: 'group' }).allowed,
          adminUserIds: this._getCodeApproverIds(),
          ownerAccess: this.ownerAccess,
        })
      : null;
    this.permissionPlugin = this.permissionGate
      ? createPermissionGatePlugin({ gate: this.permissionGate })
      : null;
    this.cronPlugin = this.cronManager
      ? createCronManagerPlugin({
          cronManager: this.cronManager,
          isUserAllowed: (openId) => this._isCodeApprover(openId),
          adminUserIds: this._getCodeApproverIds(),
          ownerAccess: this.ownerAccess,
        })
      : null;
  }

  _canonicalizeHarnessId(rawId) {
    const cleaned = normalizeHarnessId(rawId);
    if (!cleaned) return '';
    if (cleaned === 'doubao-ark') return 'ark-coding-plan';
    return cleaned;
  }

  getHarnesses() {
    return this.harnesses.slice();
  }

  setHarnesses(list = [], nextDefaultId = '') {
    if (Array.isArray(list) && list.length > 0) {
      this.harnesses = list.slice();
    }
    if (nextDefaultId) {
      this.setDefaultHarness(nextDefaultId);
    }
  }

  setDefaultHarness(harnessId, { persist = true } = {}) {
    const normalized = this._canonicalizeHarnessId(harnessId);
    if (!normalized) return this.defaultHarnessId;
    this.defaultHarnessId = normalized;
    if (this.ledger) {
      this.ledger.defaultHarnessId = normalized;
    }
    if (typeof this.runner?.setDefaultHarness === 'function') {
      this.runner.setDefaultHarness(normalized);
    }
    if (persist && typeof this.onPersistDefaultHarness === 'function') {
      try {
        this.onPersistDefaultHarness(normalized);
      } catch (err) {
        this.logger.warn('持久化全局默认 AI 失败（内存设置已生效）', {
          harnessId: normalized,
          error: redactSensitive(err?.message || String(err)),
        });
      }
    }
    return this.defaultHarnessId;
  }

  _markHarnessAuthRequired(harnessId, reason = '') {
    const id = this._canonicalizeHarnessId(harnessId);
    if (!id || !Array.isArray(this.harnesses)) return;
    const safeReason = redactSensitive(String(reason || '').trim()).slice(0, 140) || '需要重新登录';
    let changed = false;
    this.harnesses = this.harnesses.map((item) => {
      if (!item || this._canonicalizeHarnessId(item.id) !== id) return item;
      changed = true;
      return {
        ...item,
        ready: false,
        status: 'needs_login',
        reason: safeReason,
      };
    });
    if (changed) {
      this.logger.info('运行期检测到模型登录已失效，已动态降级为未就绪', {
        harnessId: id,
        reason: safeReason,
      });
    }
  }

  getReadyHarnesses() {
    return this.harnesses.filter((item) => item && (item.ready === true || item.status === 'ready'));
  }

  getActiveHarnessId(chatId) {
    if (chatId && this.ledger) {
      const ctx = this.ledger.getChatContext(chatId);
      if (ctx?.activeHarnessId) {
        return this._canonicalizeHarnessId(ctx.activeHarnessId);
      }
    }
    const session = chatId ? this.store.getChatSession(chatId) : null;
    if (session?.harnessId) {
      return this._canonicalizeHarnessId(session.harnessId);
    }
    return this.defaultHarnessId;
  }

  _getDiscoveredModelsForHarness(harnessId) {
    const id = this._canonicalizeHarnessId(harnessId || this.defaultHarnessId);
    const found = this.harnesses.find((item) => this._canonicalizeHarnessId(item?.id) === id);
    if (Array.isArray(found?.availableModels) && found.availableModels.length > 0) {
      return found.availableModels;
    }
    if (Array.isArray(found?.models) && found.models.length > 0) {
      return found.models;
    }
    return null;
  }

  getEffectiveSelection(chatId, overrides = {}) {
    const harnessId = this._canonicalizeHarnessId(overrides.harnessId || this.getActiveHarnessId(chatId)) || this.defaultHarnessId;
    const discoveredModels = overrides.discoveredModels ?? this._getDiscoveredModelsForHarness(harnessId);
    if (chatId && typeof this.ledger?.getEffectiveSelection === 'function') {
      return this.ledger.getEffectiveSelection(chatId, {
        ...overrides,
        harnessId,
        discoveredModels,
      });
    }
    const session = chatId ? this.store.getChatSession(chatId) : null;
    const rawModel = String(overrides.model ?? session?.activeModel ?? session?.model ?? '').trim();
    const rawEffort = String(overrides.effort ?? session?.activeEffort ?? session?.effort ?? '').trim();
    const spec = modelCatalog.resolveModelExecutionSpec(harnessId, {
      model: rawModel,
      effort: rawEffort,
      discoveredModels,
    });
    return {
      harnessId,
      activeModel: spec.familyId || rawModel,
      activeEffort: rawEffort,
      cliModel: spec.cliModel,
      cliEffort: spec.cliEffort,
      effectiveEffort: spec.effectiveEffort,
      effortDegraded: Boolean(spec.effortDegraded),
      modelLabel: spec.modelLabel,
      effortLabel: spec.effortLabel,
      summaryLabel: modelCatalog.formatSelectionSummary({
        harnessId,
        model: rawModel,
        effort: rawEffort,
        discoveredModels,
      }),
      supportsEffort: Boolean(spec.supportsEffort),
      supportsModelChangeOnResume: Boolean(spec.supportsModelChangeOnResume),
    };
  }

  getActiveModel(chatId) {
    if (chatId && this.ledger) {
      const ctx = this.ledger.getChatContext?.(chatId);
      const rawModel = String(this.ledger.getActiveModel?.(chatId) || ctx?.activeModel || '').trim();
      if (rawModel) {
        const selection = this.getEffectiveSelection(chatId);
        return String(selection?.cliModel || rawModel).trim();
      }
    }
    const session = chatId ? this.store.getChatSession(chatId) : null;
    if (session?.activeModel || session?.model) {
      return String(session.activeModel || session.model).trim();
    }
    return '';
  }

  getActiveEffort(chatId) {
    if (chatId && this.ledger) {
      const ctx = this.ledger.getChatContext?.(chatId);
      const rawEffort = String(this.ledger.getActiveEffort?.(chatId) || ctx?.activeEffort || '').trim();
      if (rawEffort) {
        const selection = this.getEffectiveSelection(chatId);
        return String(selection?.effectiveEffort || rawEffort).trim();
      }
    }
    const session = chatId ? this.store.getChatSession(chatId) : null;
    if (session?.activeEffort || session?.effort) {
      return String(session.activeEffort || session.effort).trim();
    }
    return '';
  }

  switchChatModel(chatId, modelId, harnessId = '') {
    const cleanModel = String(modelId || '').trim();
    if (!cleanModel) {
      return { ok: false, error: '请指定要切换的模型名称' };
    }
    if (harnessId) {
      const normalizedHarness = this._canonicalizeHarnessId(harnessId);
      if (normalizedHarness && normalizedHarness !== this.getActiveHarnessId(chatId)) {
        const harnessSwitched = this.switchChatHarness(chatId, normalizedHarness);
        if (!harnessSwitched.ok) {
          return harnessSwitched;
        }
      }
    }
    this.ledger?.setActiveModel?.(chatId, cleanModel);
    this.store.setChatSession(chatId, { activeModel: cleanModel, model: cleanModel });
    const activeHarness = this.getActiveHarnessId(chatId);
    const stats = this.ledger?.getChatStats?.(chatId) || {};
    return {
      ok: true,
      activeHarness,
      displayName: this._getHarnessDisplayLabel(activeHarness),
      activeModel: cleanModel,
      activeEffort: this.getActiveEffort(chatId),
      inheritedRounds: stats.totalRounds || 0,
      stats,
    };
  }

  switchChatEffort(chatId, effort) {
    const cleanEffort = String(effort || '').trim().toLowerCase();
    if (!cleanEffort) {
      return { ok: false, error: '请指定推理深度（例如 low / medium / high）' };
    }
    this.ledger?.setActiveEffort?.(chatId, cleanEffort);
    this.store.setChatSession(chatId, { activeEffort: cleanEffort, effort: cleanEffort });
    const activeHarness = this.getActiveHarnessId(chatId);
    const stats = this.ledger?.getChatStats?.(chatId) || {};
    return {
      ok: true,
      activeHarness,
      displayName: this._getHarnessDisplayLabel(activeHarness),
      activeModel: this.getActiveModel(chatId),
      activeEffort: cleanEffort,
      inheritedRounds: stats.totalRounds || 0,
      stats,
    };
  }

  _buildModelSelectorCard(chatId, overrideStats = null) {
    const currentHarnessId = this.getActiveHarnessId(chatId);
    const activeModel = this.getActiveModel(chatId);
    const activeEffort = this.getActiveEffort(chatId);
    const baseStats = overrideStats || this.ledger?.getChatStats?.(chatId) || {};
    const builder =
      typeof harnessCards.buildModelSelectorCard === 'function'
        ? harnessCards.buildModelSelectorCard
        : harnessCards.buildHarnessSelectorCard;
    return builder({
      harnesses: this.harnesses,
      currentHarnessId,
      activeHarnessId: currentHarnessId,
      activeModel,
      currentModel: activeModel,
      activeEffort,
      currentEffort: activeEffort,
      chatStats: {
        ...baseStats,
        activeRepoPath: this.getEffectiveRepo(chatId) || baseStats.activeRepoPath,
        activeModel,
        activeEffort,
      },
    });
  }

  _getHarnessDisplayLabel(harnessId) {
    const id = this._canonicalizeHarnessId(harnessId || this.defaultHarnessId) || 'agy';
    const discovered = this.harnesses.find((h) => this._canonicalizeHarnessId(h?.id) === id);
    const descriptor = getHarnessDescriptor(id);
    return getHarnessLabel(id, discovered?.label || discovered?.name || descriptor?.name || getHarnessMeta(id).name);
  }

  switchChatHarness(chatId, targetHarnessId, { allowUnavailable = false } = {}) {
    const normalized = this._canonicalizeHarnessId(targetHarnessId);
    if (!normalized) {
      return { ok: false, error: '请发「设置」或在指令后写上要换用的 AI，例如 `/harness codex`' };
    }

    const found = this.harnesses.find((h) => this._canonicalizeHarnessId(h?.id) === normalized);
    const descriptor = getHarnessDescriptor(normalized);
    const customEntry = this.customStore?.getCustomHarness?.(normalized) || null;
    if (!found && !descriptor && !customEntry) {
      const readyNames = this.getReadyHarnesses().map((h) => this._getHarnessDisplayLabel(h.id));
      return {
        ok: false,
        error: `没找到「${targetHarnessId}」。当前电脑上可直接用的 AI：${readyNames.length > 0 ? readyNames.join('、') : '暂无'}`,
        availableReadyHarnesses: this.getReadyHarnesses().map((h) => h.id),
      };
    }

    if (!allowUnavailable && found && found.ready === false && found.status !== 'ready') {
      const hint = found.reason || getHarnessMeta(normalized).loginHint;
      const readyIds = this.getReadyHarnesses().map((h) => h.id);
      const readyNames = this.getReadyHarnesses().map((h) => this._getHarnessDisplayLabel(h.id));
      const label = this._getHarnessDisplayLabel(normalized);
      return {
        ok: false,
        error: `${label} 当前还没登录好：${hint}。当前可用的 AI：${readyNames.length > 0 ? readyNames.join('、') : '暂无'}`,
        availableReadyHarnesses: readyIds,
      };
    }

    const previousHarness = this.getActiveHarnessId(chatId);
    this.ledger.setActiveHarness(chatId, normalized);
    this.store.setChatSession(chatId, { harnessId: normalized });
    const stats = this.ledger.getChatStats(chatId);

    return {
      ok: true,
      previousHarness,
      activeHarness: normalized,
      displayName: this._getHarnessDisplayLabel(normalized),
      inheritedRounds: stats.totalRounds,
      stats,
    };
  }

  _isChatAllowed(chatId) {
    if (!this.config.allowedChatIds || this.config.allowedChatIds.length === 0) return true;
    return this.config.allowedChatIds.includes(chatId);
  }

  setAccessMode(mode) {
    if (typeof this.ownerAccess?.setAccessMode === 'function') {
      return this.ownerAccess.setAccessMode(mode);
    }
    return null;
  }

  _getCodeApproverIds() {
    const ids = new Set();
    const state = this.ownerAccess?.getState?.();
    if (state?.ownerOpenId) {
      ids.add(state.ownerOpenId);
    }
    for (const id of state?.approverIds || []) {
      if (id) ids.add(id);
    }
    if (this.config?.codeApproverUserIds !== undefined) {
      for (const id of parseIdList(this.config.codeApproverUserIds)) ids.add(id);
    } else if (this.config?.approverUserIds !== undefined) {
      for (const id of parseIdList(this.config.approverUserIds)) ids.add(id);
    } else if (this.config?.bugApproverUserIds !== undefined) {
      for (const id of parseIdList(this.config.bugApproverUserIds)) ids.add(id);
    } else {
      const fromEnv = parseIdList(
        process.env.CODE_APPROVER_USER_IDS ||
          process.env.BUG_APPROVER_USER_IDS ||
          process.env.APPROVER_USER_IDS ||
          '',
      );
      if (fromEnv.length > 0) {
        for (const id of fromEnv) ids.add(id);
      } else {
        for (const id of parseIdList(this.config?.allowedUserIds)) ids.add(id);
      }
    }
    return Array.from(ids);
  }

  _isCodeApprover(openId) {
    const id = String(openId || '').trim();
    if (!id) return false;
    if (typeof this.ownerAccess?.isCodeApprover === 'function') {
      return Boolean(this.ownerAccess.isCodeApprover(id));
    }
    const approvers = this._getCodeApproverIds();
    return approvers.includes(id);
  }

  _evaluateIncomingAccess({ senderOpenId = '', chatType = 'p2p', text = '' } = {}) {
    const id = String(senderOpenId || '').trim();
    const isGroup = chatType === 'group';
    const allowlist = parseIdList(this.config?.allowedUserIds);
    const baseAccess =
      typeof this.ownerAccess?.evaluateMessageAccess === 'function'
        ? this.ownerAccess.evaluateMessageAccess({ senderOpenId: id, chatType, text })
        : { allowed: true, role: 'visitor' };

    if (!baseAccess.allowed) {
      return baseAccess;
    }

    if (baseAccess.role === 'rebind_candidate') {
      return baseAccess;
    }

    if (!isGroup && allowlist.length > 0 && !allowlist.includes(id) && !this.ownerAccess?.isOwner?.(id)) {
      return {
        allowed: false,
        reason: 'not_in_allowlist',
        replyText: '当前助手仅对授权成员开放私聊。',
      };
    }

    if (isGroup && this.config?.restrictGroupUsers && allowlist.length > 0 && !allowlist.includes(id) && !this.ownerAccess?.isOwner?.(id)) {
      return {
        allowed: false,
        reason: 'group_user_restricted',
        replyText: '',
      };
    }

    return baseAccess;
  }

  _isUserAllowed(openId, { chatType = 'p2p' } = {}) {
    return this._evaluateIncomingAccess({ senderOpenId: openId, chatType }).allowed;
  }

  async _requireCodeApproverForMsg(msg, deniedText = '只有负责人可执行此管理或修改操作。') {
    if (this._isCodeApprover(msg?.senderOpenId)) {
      return true;
    }
    const ownerBound = Boolean(this.ownerAccess?.getState?.()?.isBound);
    if (!ownerBound) {
      await this._safeReply(
        msg,
        '请负责人先在飞书私聊发任意一句话完成绑定，再执行修改操作。',
      );
      return false;
    }
    await this._safeReply(msg, deniedText);
    return false;
  }

  getEffectiveRepo(chatId) {
    const session = chatId ? this.store.getChatSession(chatId) : { repoPath: '' };
    return session.repoPath || this.config.targetRepo || '';
  }

  /**
   * 网页端更新全局默认代码目录时，同步刷新未单独改过目录的聊天会话（P2-2）。
   */
  syncGlobalTargetRepo(newRepoPath) {
    const prevRaw = String(this.config?.targetRepo || '').trim();
    const prevNormalized = prevRaw ? path.resolve(prevRaw) : '';
    const nextRaw = String(newRepoPath || '').trim();
    const nextNormalized = nextRaw ? path.resolve(nextRaw) : '';
    this.config.targetRepo = nextNormalized;

    const sessions =
      this.store?.state?.chatSessions && typeof this.store.state.chatSessions === 'object'
        ? Object.entries(this.store.state.chatSessions)
        : [];
    let updatedCount = 0;

    for (const [chatId, sess] of sessions) {
      if (!chatId || !sess || typeof sess !== 'object') continue;
      const curRepo = String(sess.repoPath || '').trim();
      const curNormalized = curRepo ? path.resolve(curRepo) : '';
      const followsGlobal =
        sess.repoFollowsGlobal === true ||
        !curNormalized ||
        (prevNormalized && curNormalized === prevNormalized);
      if (!followsGlobal) continue;

      const repoChanged = curNormalized !== nextNormalized;
      this.store.setChatSession(chatId, {
        repoPath: nextNormalized,
        repoFollowsGlobal: true,
        ...(repoChanged ? { conversationId: '' } : {}),
      });
      this.ledger?.setActiveRepoPath?.(chatId, nextNormalized);
      updatedCount += 1;
    }

    return {
      updatedCount,
      previousTargetRepo: prevNormalized,
      targetRepo: nextNormalized,
    };
  }

  getEffectiveMode(chatId) {
    const session = chatId ? this.store.getChatSession(chatId) : {};
    if (session?.mode === 'chat' || session?.mode === 'bug') {
      return session.mode;
    }
    return this.config.defaultDmMode === 'bug' ? 'bug' : 'chat';
  }

  getEffectiveChatAllowEdits(chatId) {
    const session = chatId ? this.store.getChatSession(chatId) : {};
    if (typeof session?.allowEdits === 'boolean') {
      return session.allowEdits;
    }
    return Boolean(this.config.chatAllowEdits);
  }

  getReportTargetChatId(overrideChatId = '') {
    return (
      overrideChatId ||
      this.store.getReportChatId?.() ||
      this.config.reportChatId ||
      this.store.getLatestBugChatId()
    );
  }

  _isGroupMessage(msg) {
    return msg?.chatType === 'group';
  }

  /** 会话是群还是私聊：内存里没有就查落盘的记录（重启后推汇总、点卡片也不会把群当成私聊）。 */
  _getChatType(chatId) {
    const cid = String(chatId || '').trim();
    if (!cid) return '';
    const cached = this._chatTypesByChatId.get(cid);
    if (cached) return cached;
    const stored = typeof this.store?.getChatType === 'function' ? this.store.getChatType(cid) : '';
    if (stored) this._chatTypesByChatId.set(cid, stored);
    return stored || '';
  }

  _rememberChatType(chatId, type) {
    const cid = String(chatId || '').trim();
    if (!cid) return;
    const clean = type === 'group' ? 'group' : 'p2p';
    if (this._chatTypesByChatId.get(cid) === clean) return;
    this._chatTypesByChatId.set(cid, clean);
    this.store?.setChatType?.(cid, clean);
  }

  /**
   * 是不是这台电脑的负责人本人。改代码只认负责人本人：绑定过负责人就只认那一个账号；
   * 还没绑定时才回落到显式配置的审批人（与负责人控制器 isOwner 的口径一致）。
   */
  _isOwnerSender(openId) {
    const id = String(openId || '').trim();
    if (!id) return false;
    const state = this.ownerAccess?.getState?.() || {};
    const boundOwner = String(state.ownerOpenId || '').trim();
    if (boundOwner) return id === boundOwner;
    // 还没绑定：只认显式配置的审批人（CODE_APPROVER_USER_IDS 等），使用白名单 allowedUserIds 不算。
    return resolveExplicitOwnerFallbackIds(this.config).includes(id);
  }

  /** 负责人的 open_id（私发方案用）。还没绑定时返回空。 */
  _getOwnerOpenId() {
    const state = this.ownerAccess?.getState?.() || {};
    const owner = String(state.ownerOpenId || '').trim();
    if (owner) return owner;
    const first = String(resolveExplicitOwnerFallbackIds(this.config)[0] || '').trim();
    if (first) return first;
    return String(this.config?.ownerOpenId || '').trim();
  }

  /** 私发给负责人。负责人未绑定或发送失败返回 null（绝不退回发到群里）。 */
  async _sendToOwner({ text = '', card = null } = {}) {
    const ownerOpenId = this._getOwnerOpenId();
    if (!ownerOpenId) return null;
    try {
      if (card && typeof this.feishu.sendCardToUser === 'function') {
        const res = await this.feishu.sendCardToUser(ownerOpenId, card);
        this._rememberBotMessageId(res);
        return res || null;
      }
      if (text && typeof this.feishu.sendTextToUser === 'function') {
        const res = await this.feishu.sendTextToUser(ownerOpenId, text);
        this._rememberBotMessageId(res);
        return res || null;
      }
    } catch (err) {
      this.logger.warn('私发给负责人失败', {
        ownerOpenId: maskOpenId(ownerOpenId),
        error: redactSensitive(err?.message || String(err)),
      });
    }
    return null;
  }

  /** 记进 AI 记忆里的发言人称呼（群聊才有；不把 open_id 原文写进提示词）。 */
  _speakerLabelFor(msg) {
    if (!this._isGroupMessage(msg)) return '';
    const id = String(msg?.senderOpenId || '').trim();
    if (!id) return '';
    if (this._isOwnerSender(id)) return '负责人';
    return `同事${id.slice(-4)}`;
  }

  /**
   * 这条消息的记忆放在哪一份：私聊按会话、群里按「群 + 发言人」、话题里按话题。
   * 话题里第一次追问时，把话题根消息那一轮问答接进来，保证追问接得上原问题。
   */
  _memoryKeyFor(msg) {
    const scope = resolveMemoryScope(msg || {});
    if (scope.kind === 'group_thread' && typeof this.ledger?.hasMemory === 'function' && !this.ledger.hasMemory(scope.memoryKey)) {
      const rootId = String(msg?.rootId || '').trim();
      const sourceKey = rootId ? this.ledger.getMemoryKeyForMessage?.(rootId) : '';
      if (sourceKey && sourceKey !== scope.memoryKey) {
        this.ledger.seedFromMessageRound?.(scope.memoryKey, sourceKey, rootId);
      }
    }
    return scope.memoryKey || String(msg?.chatId || '').trim();
  }

  /**
   * 同一份记忆同时只跑一个任务，后面的按顺序排队；不同记忆互不阻塞，全局并发仍由 runner 控制。
   * meta.onQueued(ahead) 在需要排队时回调一次，ahead = 前面还有几条（含正在跑的）。
   * 返回 { value } / { cancelled: true } / { rejected: 'full' }。
   */
  async _runInMemoryLane(memoryKey, meta = {}, task) {
    const key = String(memoryKey || '').trim() || 'default';
    let lane = this._memoryLanes.get(key);
    if (!lane) {
      lane = { busy: false, waiters: [] };
      this._memoryLanes.set(key, lane);
    }
    if (lane.busy) {
      if (lane.waiters.length >= MAX_MEMORY_LANE_WAITERS) {
        return { rejected: 'full' };
      }
      const waiter = {
        memoryKey: key,
        chatId: String(meta.chatId || chatIdFromMemoryKey(key)),
        senderOpenId: String(meta.senderOpenId || ''),
        messageId: String(meta.messageId || ''),
        cancelled: false,
        resolve: null,
      };
      const turn = new Promise((resolve) => {
        waiter.resolve = resolve;
      });
      lane.waiters.push(waiter);
      const ahead = lane.waiters.length;
      if (typeof meta.onQueued === 'function') {
        try {
          await meta.onQueued(ahead);
        } catch {
          // 排队提示发不出去不影响排队本身
        }
      }
      await turn;
      if (waiter.cancelled) {
        return { cancelled: true };
      }
    } else {
      lane.busy = true;
    }
    try {
      return { value: await task() };
    } finally {
      const next = lane.waiters.shift();
      if (next) {
        next.resolve();
      } else {
        lane.busy = false;
        if (this._memoryLanes.get(key) === lane) {
          this._memoryLanes.delete(key);
        }
      }
    }
  }

  /** 记忆「代次」：/new 清空时加一；跑到一半的旧任务结束时代次变了，就不把结果写回清空后的记忆。 */
  _memoryEpoch(memoryKey, speakerId = '') {
    const key = String(memoryKey || '').trim();
    const chatKey = `chat:${chatIdFromMemoryKey(key)}`;
    const speakerKey = speakerId ? `${key}|${speakerId}` : '';
    return `${this._memoryEpochs.get(key) || 0}:${this._memoryEpochs.get(chatKey) || 0}:${speakerKey ? this._memoryEpochs.get(speakerKey) || 0 : 0}`;
  }

  _bumpMemoryEpoch(memoryKey, { wholeChat = false, speakerId = '' } = {}) {
    const base = String(memoryKey || '').trim();
    const key = wholeChat ? `chat:${chatIdFromMemoryKey(base)}` : speakerId ? `${base}|${speakerId}` : base;
    if (!key) return;
    this._memoryEpochs.set(key, (this._memoryEpochs.get(key) || 0) + 1);
  }

  /** 取消某个会话里排队中的任务：默认只取消本人的，负责人可取消全部。返回取消条数。 */
  _cancelQueuedLaneEntries(chatId, { senderOpenId = '', all = false } = {}) {
    const cid = String(chatId || '').trim();
    const sender = String(senderOpenId || '').trim();
    let count = 0;
    for (const lane of this._memoryLanes.values()) {
      for (let i = lane.waiters.length - 1; i >= 0; i -= 1) {
        const w = lane.waiters[i];
        if (w.chatId !== cid) continue;
        if (!all && w.senderOpenId !== sender) continue;
        lane.waiters.splice(i, 1);
        w.cancelled = true;
        w.resolve();
        count += 1;
      }
    }
    return count;
  }

  _rememberBotMessageId(resOrId) {
    const id = typeof resOrId === 'string' ? resOrId.trim() : extractMessageId(resOrId);
    if (!id) return '';
    if (this._botSentMessageIds.has(id)) {
      this._botSentMessageIds.delete(id);
    }
    this._botSentMessageIds.add(id);
    if (this._botSentMessageIds.size > 500) {
      const oldest = this._botSentMessageIds.values().next().value;
      if (oldest !== undefined) {
        this._botSentMessageIds.delete(oldest);
      }
    }
    if (typeof this.feishu?.recordBotMessageId === 'function') {
      this.feishu.recordBotMessageId(id);
    }
    return id;
  }

  _isReplyToBotMessage(msg) {
    if (!msg) return false;
    if (msg.repliedToBot) return true;
    const parentId = String(msg.parentId || '').trim();
    const rootId = String(msg.rootId || '').trim();
    if (parentId && (this._botSentMessageIds.has(parentId) || this.feishu?.isBotMessageId?.(parentId))) {
      return true;
    }
    if (rootId && (this._botSentMessageIds.has(rootId) || this.feishu?.isBotMessageId?.(rootId))) {
      return true;
    }
    return false;
  }

  async _safeReply(msg, text) {
    const safeText = redactSensitive(text);
    const replyOpts = this._isGroupMessage(msg) ? { replyInThread: true } : undefined;
    if (msg?.messageId && typeof this.feishu.replyText === 'function') {
      const res = replyOpts
        ? await this.feishu.replyText(msg.messageId, safeText, replyOpts)
        : await this.feishu.replyText(msg.messageId, safeText);
      if (res) {
        this._rememberBotMessageId(res);
        return res;
      }
    }
    const res = await this.feishu.sendText(msg.chatId, safeText);
    this._rememberBotMessageId(res);
    return res;
  }

  async _replyOrSendText(msg, text) {
    const safeText = redactSensitive(String(text || ''));
    if (this._isGroupMessage(msg) && msg?.messageId && typeof this.feishu.replyText === 'function') {
      const res = await this.feishu.replyText(msg.messageId, safeText, { replyInThread: true });
      if (res) {
        this._rememberBotMessageId(res);
        return res;
      }
    }
    const res = await this.feishu.sendText(msg.chatId, safeText);
    this._rememberBotMessageId(res);
    return res;
  }

  async _replyOrSendCard(msg, card) {
    if (this._isGroupMessage(msg) && msg?.messageId && typeof this.feishu.replyCard === 'function') {
      try {
        const res = await this.feishu.replyCard(msg.messageId, card, { replyInThread: true });
        if (res) {
          this._rememberBotMessageId(res);
          return res;
        }
      } catch (err) {
        this.logger.warn('群聊话题回复卡片失败，降级为直接发送卡片', {
          chatId: msg.chatId,
          messageId: msg.messageId,
          error: redactSensitive(err?.message || String(err)),
        });
      }
    }
    const res = await this.feishu.sendCard(msg.chatId, card);
    this._rememberBotMessageId(res);
    return res;
  }

  async _updateCardMessage(messageId, card) {
    if (!messageId) return null;
    if (typeof this.feishu.updateCardMessage === 'function') {
      return this.feishu.updateCardMessage(messageId, card);
    }
    if (typeof this.feishu.patchCard === 'function') {
      return this.feishu.patchCard(messageId, card);
    }
    return null;
  }

  async _addTypingReaction(messageId) {
    if (!messageId || typeof this.feishu.addMessageReaction !== 'function') return '';
    try {
      const reactionId = await this.feishu.addMessageReaction(messageId, 'Typing');
      return String(reactionId || '').trim();
    } catch (err) {
      this.logger.debug?.('添加 Typing 表情回应失败（已忽略）', {
        messageId,
        error: redactSensitive(err?.message || String(err)),
      });
      return '';
    }
  }

  async _removeTypingReaction(messageId, reactionId) {
    if (!messageId || !reactionId || typeof this.feishu.removeMessageReaction !== 'function') {
      return false;
    }
    try {
      return Boolean(await this.feishu.removeMessageReaction(messageId, reactionId));
    } catch (err) {
      this.logger.debug?.('移除 Typing 表情回应失败（已忽略）', {
        messageId,
        reactionId,
        error: redactSensitive(err?.message || String(err)),
      });
      return false;
    }
  }

  _markHarnessCooldown(harnessId, reason = '', durationMs = 60_000) {
    const id = this._canonicalizeHarnessId(harnessId);
    if (!id) return;
    const ms = Math.max(1000, Number(durationMs) || 60_000);
    this._harnessCooldowns.set(id, {
      expiresAt: Date.now() + ms,
      reason: redactSensitive(String(reason || '').trim()).slice(0, 140),
    });
  }

  _getHarnessCooldown(harnessId) {
    const id = this._canonicalizeHarnessId(harnessId);
    if (!id) return null;
    const entry = this._harnessCooldowns.get(id);
    if (!entry) return null;
    const remainingMs = entry.expiresAt - Date.now();
    if (remainingMs <= 0) {
      this._harnessCooldowns.delete(id);
      return null;
    }
    return {
      harnessId: id,
      remainingSec: Math.max(1, Math.ceil(remainingMs / 1000)),
      reason: entry.reason || '上游接口触发限流，暂时进入冷却保护',
    };
  }

  _getActiveRunsForChat(chatId) {
    const cid = String(chatId || '').trim();
    if (!cid) return [];
    const runs = [];
    const seen = new Set();
    const idSet = this._activeRunIdsByChat.get(cid);
    if (idSet) {
      for (const rid of idSet) {
        const r = this._activeRuns.get(rid);
        if (r && !r.cancelled && !r.finished) {
          seen.add(r.runId);
          runs.push(r);
        }
      }
    }
    // Backwards-compatible fallback when a run was inserted keyed by chatId directly
    const direct = this._activeRuns.get(cid);
    if (direct && !direct.cancelled && !direct.finished && !seen.has(direct.runId)) {
      runs.push(direct);
    }
    return runs;
  }

  _getLatestActiveRunForChat(chatId) {
    const list = this._getActiveRunsForChat(chatId);
    return list.length > 0 ? list[list.length - 1] : null;
  }

  _hasProgressCardForChat(chatId) {
    return this._getActiveRunsForChat(chatId).some(
      (r) => Boolean(r.suppressWatchdogStopCard || r.progressCardMessageId || r.streamingSession),
    );
  }

  _beginActiveRun(
    msg,
    {
      memoryKey = '',
      harnessId = '',
      harnessLabel = HARNESS_LABELS.agy,
      activeModel = '',
      activeEffort = '',
      stageText = '',
      progressTitle = '',
      suppressWatchdogStopCard = true,
    } = {},
  ) {
    const run = {
      runId: `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      chatId: msg.chatId,
      memoryKey: String(memoryKey || '').trim(),
      sourceMessageId: msg.messageId || '',
      chatType: msg.chatType || 'p2p',
      requesterOpenId: String(msg.senderOpenId || '').trim(),
      harnessId,
      harnessLabel,
      activeModel,
      activeEffort,
      phase: 'working',
      cancelled: false,
      finished: false,
      reactionId: '',
      reactionPromise: null,
      reactionRemoved: false,
      progressCardMessageId: '',
      progressPromise: null,
      suppressWatchdogStopCard: Boolean(suppressWatchdogStopCard),
      timer: null,
      startedAt: Date.now(),
    };

    this._activeRuns.set(run.runId, run);
    let chatRunSet = this._activeRunIdsByChat.get(msg.chatId);
    if (!chatRunSet) {
      chatRunSet = new Set();
      this._activeRunIdsByChat.set(msg.chatId, chatRunSet);
    }
    chatRunSet.add(run.runId);

    this._syncRuntimeActivityFile();
    run.reactionPromise = this._addTypingReaction(run.sourceMessageId).then((id) => {
      run.reactionId = id;
      return id;
    });

    const delayMs = this.progressCardDelayMs;
    if (Number.isFinite(delayMs) && delayMs >= 0 && typeof this.feishu.sendCard === 'function') {
      run.timer = setTimeout(() => {
        if (run.cancelled || run.finished) return;
        const progressCard = buildWorkingProgressCard({
          runId: run.runId,
          chatId: run.runId ? run.chatId : msg.chatId,
          harnessLabel: run.harnessLabel,
          activeModel: run.activeModel,
          activeEffort: run.activeEffort,
          stageText,
          title: progressTitle,
        });
        run.progressPromise = Promise.resolve(this._replyOrSendCard(msg, progressCard))
          .then((res) => {
            const cardMsgId = extractMessageId(res);
            if (cardMsgId) {
              run.progressCardMessageId = cardMsgId;
              run.phase = 'progress_card_sent';
            }
          })
          .catch((err) => {
            this.logger.warn('发送慢任务进度卡片失败（不影响最终回复）', {
              chatId: run.chatId,
              error: redactSensitive(err?.message || String(err)),
            });
          });
      }, delayMs);
      run.timer.unref?.();
    }

    return run;
  }

  async _settleProgressCard(run) {
    if (!run) return;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    if (run.progressPromise) {
      await run.progressPromise.catch(() => {});
    }
  }

  async _cleanupRunReaction(run) {
    if (!run || run.reactionRemoved) return;
    run.reactionRemoved = true;
    const reactionId =
      run.reactionId ||
      (run.reactionPromise ? await run.reactionPromise.catch(() => '') : '');
    run.reactionId = '';
    run.reactionPromise = null;
    if (reactionId && run.sourceMessageId) {
      await this._removeTypingReaction(run.sourceMessageId, reactionId);
    }
  }

  _syncRuntimeActivityFile() {
    const dataDir = String(this.config?.dataDir || '').trim();
    if (!dataDir) return;
    try {
      const seenIds = new Set();
      const activeRuns = [];
      for (const r of this._activeRuns.values()) {
        if (!r || r.finished || r.cancelled || seenIds.has(r.runId)) continue;
        seenIds.add(r.runId);
        activeRuns.push(r);
      }
      const activeTaskCount = activeRuns.length;
      const activeTask =
        activeTaskCount > 0 ? `${activeRuns[0].harnessLabel || HARNESS_LABELS.agy} 正在处理飞书消息` : '空闲';
      if (!fs.existsSync(dataDir)) return;
      const activityPath = path.join(dataDir, 'runtime-activity.json');
      const tmpPath = `${activityPath}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmpPath,
        `${JSON.stringify({ busy: activeTaskCount > 0, activeTaskCount, activeTask, pid: process.pid, updatedAt: new Date().toISOString() })}\n`,
        'utf8',
      );
      fs.renameSync(tmpPath, activityPath);
    } catch {
      // best-effort activity snapshot; never interrupt chat flow
    }
  }

  _removeRunFromTracking(run) {
    if (!run) return;
    if (run.runId && this._activeRuns.get(run.runId) === run) {
      this._activeRuns.delete(run.runId);
    }
    if (run.chatId && this._activeRuns.get(run.chatId) === run) {
      this._activeRuns.delete(run.chatId);
    }
    const idSet = run.chatId ? this._activeRunIdsByChat.get(run.chatId) : null;
    if (idSet && run.runId) {
      idSet.delete(run.runId);
      if (idSet.size === 0) {
        this._activeRunIdsByChat.delete(run.chatId);
      }
    }
  }

  async _finishActiveRun(run) {
    if (!run) return;
    run.finished = true;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    this._removeRunFromTracking(run);
    this._syncRuntimeActivityFile();
    await this._cleanupRunReaction(run);
  }

  async _abortRunnerForChat(chatId, run) {
    try {
      if (typeof this.runner?.cancelChat === 'function') {
        await this.runner.cancelChat(chatId, run?.runId);
        return true;
      }
      if (typeof this.runner?.cancelActiveRun === 'function') {
        await this.runner.cancelActiveRun(chatId, run?.runId);
        return true;
      }
      if (typeof this.runner?.killActiveProcesses === 'function') {
        await this.runner.killActiveProcesses();
        return true;
      }
    } catch (err) {
      this.logger.warn('中止本机运行进程失败', {
        chatId,
        error: redactSensitive(err?.message || String(err)),
      });
    }
    return false;
  }

  _cancelActiveRun(chatId, { runId = '', fromCard = false, senderOpenId = '', cancelAll = false } = {}) {
    const activeInChat = this._getActiveRunsForChat(chatId);
    let targets = [];

    if (runId) {
      const exact = activeInChat.find((r) => r.runId === runId) || this._activeRuns.get(runId);
      if (exact && !exact.cancelled && !exact.finished) {
        targets = [exact];
      }
    } else if (cancelAll) {
      targets = activeInChat;
    } else if (senderOpenId) {
      const cleanSender = String(senderOpenId || '').trim();
      const ownRuns = activeInChat.filter((r) => r.requesterOpenId === cleanSender);
      if (ownRuns.length > 0) {
        targets = [ownRuns[ownRuns.length - 1]];
      } else if (this._isCodeApprover(cleanSender)) {
        if (activeInChat.length > 0) {
          targets = [activeInChat[activeInChat.length - 1]];
        }
      } else if (activeInChat.length > 0) {
        return { cancelled: false, unauthorized: true, run: null };
      }
    } else if (activeInChat.length > 0) {
      targets = [activeInChat[activeInChat.length - 1]];
    }

    if (targets.length === 0) {
      return { cancelled: false, run: null };
    }

    for (const run of targets) {
      run.cancelled = true;
      run.phase = 'cancelled';
      if (run.timer) {
        clearTimeout(run.timer);
        run.timer = null;
      }
      this._removeRunFromTracking(run);

      void this._abortRunnerForChat(run.memoryKey || chatId, run);
      void (async () => {
        await this._cleanupRunReaction(run);
        if (!fromCard) {
          if (run.progressPromise) {
            await run.progressPromise.catch(() => {});
          }
          if (run.progressCardMessageId) {
            await this._updateCardMessage(
              run.progressCardMessageId,
              buildCancelledCard({ harnessLabel: run.harnessLabel }),
            ).catch(() => {});
          }
        }
      })();
    }

    this._syncRuntimeActivityFile();
    return { cancelled: true, run: targets[0], cancelledRuns: targets };
  }

  _recordUsage(usage) {
    const totalTokens = Number(usage?.total_tokens ?? usage?.totalTokens ?? 0);
    if (typeof this.store.recordAgyUsage === 'function') {
      this.store.recordAgyUsage({ totalTokens });
    }
  }

  _checkDailyQuota() {
    const maxDaily = Number(this.config.maxDailyRuns || 0);
    if (!maxDaily || maxDaily <= 0) return { allowed: true };
    const usage =
      typeof this.store.getDailyUsage === 'function'
        ? this.store.getDailyUsage()
        : { runs: 0, totalTokens: 0 };
    if (usage.runs >= maxDaily) {
      return {
        allowed: false,
        reason: `今日对话次数已达保护上限（${usage.runs}/${maxDaily}）`,
      };
    }
    return { allowed: true };
  }

  async _resolveVoiceDownloadResult(msg, downloaded, run = null) {
    const voiceResult = downloaded?.voiceResult;
    if (!voiceResult) {
      return { handledFailure: false, transcript: '', displayHint: '' };
    }
    if (!voiceResult.ok) {
      if (run) {
        await this._settleProgressCard(run);
      }
      const voiceErr =
        voiceResult.userNotice ||
        voiceResult.userMessage ||
        '语音识别失败，请重发语音或直接发送文字。';
      if (run?.progressCardMessageId) {
        const patched = await this._updateCardMessage(
          run.progressCardMessageId,
          buildChatReplyCard(voiceErr, { title: '语音识别失败', template: 'orange' }),
        ).catch(() => null);
        if (patched === null || patched === undefined) {
          await this._safeReply(msg, voiceErr);
        }
      } else {
        await this._safeReply(msg, voiceErr);
      }
      return { handledFailure: true, transcript: '', displayHint: '' };
    }
    return {
      handledFailure: false,
      transcript: String(voiceResult.promptText || voiceResult.text || '').trim(),
      displayHint: String(voiceResult.displayHint || voiceResult.hintLine || '').trim(),
    };
  }

  async _downloadIncomingAttachments(msg) {
    const hasAttachments = Array.isArray(msg.attachments) && msg.attachments.length > 0;
    const hasImageKeys = Array.isArray(msg.imageKeys) && msg.imageKeys.length > 0;

    let saved = [];
    let paths = [];
    let skippedCount = 0;

    if (hasAttachments && typeof this.feishu.downloadMessageAttachments === 'function') {
      const res = await this.feishu.downloadMessageAttachments(msg.messageId, msg.attachments);
      saved = Array.isArray(res?.saved) ? res.saved : [];
      paths = Array.isArray(res?.paths) ? res.paths : saved.map((s) => s.localPath).filter(Boolean);
      skippedCount = Array.isArray(res?.skipped) ? res.skipped.length : 0;
    } else if (hasImageKeys && typeof this.feishu.downloadImages === 'function') {
      paths = await this.feishu.downloadImages(msg.messageId, msg.imageKeys);
      saved = paths.map((p) => ({ localPath: p, type: 'image', fileName: path.basename(p) }));
    }

    let voiceResult = null;
    const audioSaved = saved.filter((item) => item?.type === 'audio');
    if (audioSaved.length > 0 || msg.msgType === 'audio') {
      const primaryAudio =
        audioSaved[0] ||
        (Array.isArray(msg.attachments) ? msg.attachments.find((att) => att?.type === 'audio') : null);
      if (primaryAudio) {
        try {
          voiceResult = await this.transcribeAudio(primaryAudio, {
            client: this.feishu?.client || null,
            ...(this.config?.voiceAsr && typeof this.config.voiceAsr === 'object' ? this.config.voiceAsr : {}),
            logger: this.logger,
          });
        } catch (voiceErr) {
          this.logger.warn('飞书语音转写异常', {
            chatId: msg.chatId,
            messageId: msg.messageId,
            error: redactSensitive(voiceErr?.message || String(voiceErr)),
          });
          voiceResult = {
            ok: false,
            code: 'TRANSCRIPTION_FAILED',
            userNotice: '语音识别暂时失败，请重发语音或直接发送文字。',
            userMessage: '语音识别暂时失败，请重发语音或直接发送文字。',
          };
        }
      }
    }

    const nonAudioSaved = saved.filter((item) => item?.type !== 'audio');
    let archivePromptSection = '';
    let archiveSummaryHint = '';
    const hasArchiveFile = nonAudioSaved.some((item) =>
      isSupportedArchive(item.originalFileName || item.fileName || item.localPath || ''),
    );

    if (hasArchiveFile) {
      try {
        const unpacked = await this.unpackArchives(nonAudioSaved, {
          messageId: msg.messageId || '',
        });
        archivePromptSection = unpacked?.promptSection || '';
        archiveSummaryHint = unpacked?.summaryHint || '';
        const mergedPaths = new Set();
        for (const item of unpacked?.passthroughFiles || []) {
          if (item?.localPath) mergedPaths.add(item.localPath);
        }
        for (const imgPath of unpacked?.imagePaths || []) {
          if (imgPath) mergedPaths.add(imgPath);
        }
        paths = Array.from(mergedPaths);
      } catch (arcErr) {
        this.logger.warn('安全解包压缩附件失败（回退为原始附件路径）', {
          chatId: msg.chatId,
          messageId: msg.messageId,
          error: redactSensitive(arcErr?.message || String(arcErr)),
        });
      }
    } else if (audioSaved.length > 0) {
      paths = nonAudioSaved.map((s) => s.localPath).filter(Boolean);
    }

    return {
      paths,
      saved,
      skippedCount,
      voiceResult,
      archivePromptSection,
      archiveSummaryHint,
    };
  }

  _syncBugToBitable(bugId) {
    if (!this.bitable?.enabled || !bugId) {
      return Promise.resolve({ ok: false, skipped: true });
    }

    const prev = this._bitableSyncChains.get(bugId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const bug = this.store.getBug(bugId);
        if (!bug) return { ok: false, skipped: true };

        const extraFields = {};
        if (bug.fixResult?.regressionCaseId) {
          extraFields['验收用例编号'] = bug.fixResult.regressionCaseId;
        }
        const payload = {
          bitableRecordId: bug.bitableRecordId || undefined,
          bugId: bug.id,
          title: (bug.plan?.summary || bug.rawText || bug.id).slice(0, 100),
          description: bug.rawText,
          status: bug.status,
          reporter: bug.reporterId || undefined,
          severity: bug.plan?.risk ? RISK_TO_SEVERITY[bug.plan.risk] : undefined,
          rootCause: bug.plan?.rootCause,
          fixPlan: bug.plan?.fixPlan,
          files: bug.plan?.files,
          branch: bug.fixResult?.branch,
          updatedAt: bug.updatedAt,
          ...(Object.keys(extraFields).length > 0 ? { extraFields } : {}),
        };

        const res = await this.bitable.upsertBugRecord(payload);
        if (res?.ok && res.recordId && !bug.bitableRecordId) {
          this.store.updateBug(bug.id, { bitableRecordId: res.recordId });
        }
        return res;
      })
      .catch((err) => {
        this.logger.warn('同步 Bug 到飞书多维表格失败（不影响主流程）', {
          bugId,
          error: redactSensitive(err?.message || String(err)),
        });
        return { ok: false, error: err?.message || String(err) };
      });

    this._bitableSyncChains.set(bugId, next);
    return next;
  }

  async pollBitablePendingBugs() {
    if (!this.bitable?.enabled) {
      return { fetched: 0, imported: 0, skipped: 0 };
    }

    const rows = await this.bitable.fetchPendingBugs({ statusValue: '待分析' });
    if (!Array.isArray(rows) || rows.length === 0) {
      return { fetched: 0, imported: 0, skipped: 0 };
    }

    const targetChatId = this.getReportTargetChatId();
    const repoPath = this.getEffectiveRepo(targetChatId);

    let imported = 0;
    let skipped = 0;

    for (const row of rows) {
      const recordId = String(row?.recordId || '').trim();
      if (!recordId) {
        skipped += 1;
        continue;
      }
      if (this.store.findBugByBitableRecordId?.(recordId)) {
        skipped += 1;
        continue;
      }

      const combinedText = [row.title, row.description]
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .join('\n');
      if (!combinedText) {
        skipped += 1;
        continue;
      }

      const { duplicate, bug } = this.store.addBug({
        sourceChatId: targetChatId,
        reporterId: row.reporter || 'bitable',
        rawText: combinedText,
        repoPath,
        bitableRecordId: recordId,
        source: 'bitable',
      });

      if (duplicate) {
        skipped += 1;
        await this.bitable.updateBugStatus(recordId, {
          bugId: bug.id,
          status: 'skipped',
        });
        continue;
      }

      imported += 1;
      await this._syncBugToBitable(bug.id);
      this._scheduleBugAnalysis(bug.id);
    }

    if (imported > 0) {
      this.logger.info('已从多维表格自动导入待分析 Bug', {
        fetched: rows.length,
        imported,
        skipped,
      });
    }

    return { fetched: rows.length, imported, skipped };
  }

  resumePendingWork() {
    if (this.quotaPaused) return;
    const queued = this.store.listBugs({ status: 'queued' });
    for (const bug of queued) {
      // 因单人限流先排着的：仍按限流一条条转，重启不会一下子全涌给负责人。
      if (bug.routeDeferred) {
        this._deferRateLimitedRoute(bug.id, this._ownerRouteWaitMs(bug.reporterId));
        continue;
      }
      this._scheduleBugAnalysis(bug.id);
    }
    const approved = this.store.listBugs({ status: 'approved' });
    for (const bug of approved) {
      this._scheduleBugFix(bug.id);
    }
  }

  async handleMessage(msg) {
    if (!this._isChatAllowed(msg.chatId)) {
      this.logger.warn('忽略未授权会话消息', { chatId: msg.chatId });
      return;
    }

    const cleanedText =
      msg.chatType === 'group' ? stripMentionPlaceholders(msg.text) : String(msg.text || '').trim();
    const normalizedMsg = cleanedText === msg.text ? msg : { ...msg, text: cleanedText };
    const parsedSlash = parseCommand(normalizedMsg.text);
    let command = parsedSlash.command;
    let arg = parsedSlash.arg;

    if (normalizedMsg.chatType === 'group') {
      const allowUnmentionedSlash = Boolean(
        this.config?.allowUnmentionedGroupSlash === true && command && KNOWN_SLASH_COMMANDS.has(command),
      );
      const repliedToBot = this._isReplyToBotMessage(normalizedMsg);
      if (!normalizedMsg.mentionedBot && !repliedToBot && !allowUnmentionedSlash) {
        return;
      }
    }

    const access = this._evaluateIncomingAccess({
      senderOpenId: normalizedMsg.senderOpenId,
      chatType: normalizedMsg.chatType,
      text: normalizedMsg.text,
    });
    if (!access.allowed) {
      if (access.replyText) {
        await this._safeReply(normalizedMsg, access.replyText);
      }
      return;
    }

    let autoClaimedFirstOwner = false;
    if (normalizedMsg.chatType === 'p2p' && typeof this.ownerAccess?.tryClaimOrVerifyP2P === 'function') {
      const claim = this.ownerAccess.tryClaimOrVerifyP2P({
        senderOpenId: normalizedMsg.senderOpenId,
        text: normalizedMsg.text,
        chatType: 'p2p',
      });
      if (claim?.handled && claim.kind === 'rebind_success') {
        await this._safeReply(
          normalizedMsg,
          '已将当前飞书账号绑定为这个助手的唯一负责人。发送「设置」可随时调整谁能使用这个助手。',
        );
        return;
      }
      if (claim?.handled && claim.kind === 'rebind_failed') {
        await this._safeReply(
          normalizedMsg,
          claim.expired
            ? '配对码连续输错次数过多已失效，请回到电脑控制页重新点击「更换负责人账号」。'
            : `配对码不对，请核对电脑控制页上的 4 位数字（还剩 ${claim.remainingAttempts} 次机会）。`,
        );
        return;
      }
      if (claim?.autoClaimedFirstOwner || claim?.claimed === true) {
        autoClaimedFirstOwner = true;
        this.logger.info('首条私聊已自动绑定负责人', {
          ownerOpenId: maskOpenId(claim.ownerOpenId || normalizedMsg.senderOpenId || ''),
        });
      }
    }

    if (normalizedMsg.chatId) {
      this._rememberChatType(normalizedMsg.chatId, normalizedMsg.chatType === 'group' ? 'group' : 'p2p');
      if (normalizedMsg.chatType !== 'group' && this._isOwnerSender(normalizedMsg.senderOpenId)) {
        this.store?.setOwnerP2pChatId?.(normalizedMsg.chatId);
      }
    }

    if (!command) {
      const chineseShortcut =
        matchBotChineseShortcut(normalizedMsg.text) || matchFallbackChineseShortcut(normalizedMsg.text);
      if (chineseShortcut) {
        command = chineseShortcut.command;
        arg = chineseShortcut.arg || '';
      }
    }

    if (!['text', 'post', 'image', 'file', 'audio', 'merge_forward'].includes(normalizedMsg.msgType)) {
      await this._safeReply(
        normalizedMsg,
        '目前支持文字、语音、图文富文本、图片、文件附件和合并转发的聊天记录。发送 /help 查看用法。',
      );
      return;
    }

    if (autoClaimedFirstOwner && command !== 'start') {
      await this._safeReply(
        normalizedMsg,
        '已自动将你设为这个助手的负责人，只有你授权的人才能控制这台电脑。发送「设置」可随时调整使用范围。',
      );
    }

    switch (command) {
      case 'start': {
        const activeHarnessLabel = this._getHarnessDisplayLabel(this.getActiveHarnessId(normalizedMsg.chatId));
        const isOwnerP2P = normalizedMsg.chatType !== 'group' && this._isCodeApprover(normalizedMsg.senderOpenId);
        await this._replyOrSendCard(
          normalizedMsg,
          buildWelcomeCard({
            activeHarnessLabel,
            autoClaimedFirstOwner,
            isOwnerP2P,
            chatId: normalizedMsg.chatId,
          }),
        );
        return;
      }

      case 'help':
        await this._replyOrSendCard(normalizedMsg, buildHelpCard(this.config));
        return;

      case 'config':
      case 'settings': {
        const configCard = this._buildConfigCardForChat(normalizedMsg.chatId, {
          chatType: normalizedMsg.chatType,
          operatorOpenId: normalizedMsg.senderOpenId,
        });
        await this._replyOrSendCard(normalizedMsg, configCard);
        return;
      }

      case 'status': {
        const q = this.runner.getQueueStatus();
        const activeHarnessId = this.getActiveHarnessId(normalizedMsg.chatId);
        const activeHarnessLabel = this._getHarnessDisplayLabel(activeHarnessId);
        const readyHarnessesLabel =
          this.getReadyHarnesses()
            .map((h) => this._getHarnessDisplayLabel(h.id))
            .join('、') || '暂无';
        const activeCooldown = this._getHarnessCooldown(activeHarnessId);
        const effectiveQuotaPaused = Boolean(this.quotaPaused || activeCooldown);
        const effectiveQuotaReason = this.quotaPauseReason
          || (activeCooldown ? `${activeHarnessLabel} ${activeCooldown.reason}（冷却约 ${activeCooldown.remainingSec} 秒）` : '');
        await this._replyOrSendCard(
          normalizedMsg,
          buildStatusCard({
            connectionState: this.feishu.getConnectionState(),
            // 同事私聊（开放私聊档）也按群版显示，不露负责人电脑上的代码目录。
            isGroup: normalizedMsg.chatType === 'group' || !this._isOwnerSender(normalizedMsg.senderOpenId),
            activeHarness: activeHarnessLabel,
            activeModel: this.getActiveModel(normalizedMsg.chatId),
            activeEffort: this.getActiveEffort(normalizedMsg.chatId),
            readyHarnesses: readyHarnessesLabel,
            sessionMode: this.getEffectiveMode(normalizedMsg.chatId),
            allowEdits: this.getEffectiveChatAllowEdits(normalizedMsg.chatId),
            repoPath: this.getEffectiveRepo(normalizedMsg.chatId),
            reportChatId: this.getReportTargetChatId(),
            activeTask: q.activeTask,
            queueLength: q.queueLength,
            nextReportTime: this.scheduler.getNextRunLabel(),
            counts: this.store.getCountsByStatus(),
            bitableEnabled: Boolean(this.bitable?.enabled),
            dailyUsage:
              typeof this.store.getDailyUsage === 'function' ? this.store.getDailyUsage() : null,
            maxDailyRuns: this.config.maxDailyRuns || 0,
            quotaPaused: effectiveQuotaPaused,
            quotaPauseReason: this._isOwnerSender(normalizedMsg.senderOpenId)
              ? effectiveQuotaReason
              : effectiveQuotaReason && this._scrubForColleagues(effectiveQuotaReason),
          }),
        );
        return;
      }
      case 'ai':
      case 'harness':
      case 'harnesses':
      case 'model':
      case 'models':
      case 'engine':
        await this._handleHarnessCommand(normalizedMsg, arg, command === 'ai' ? 'harness' : command);
        return;

      case 'stop':
        await this._handleStopCommand(normalizedMsg, arg);
        return;

      case 'bind':
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可绑定定时汇总审批推送窗口。'))) {
          return;
        }
        this.store.setReportChatId?.(normalizedMsg.chatId);
        await this._safeReply(
          normalizedMsg,
          `已将当前会话（${normalizedMsg.chatId}）绑定为定时汇总审批卡片的推送目标。`,
        );
        return;

      case 'resume':
        if (this.quotaPaused || String(arg || '').trim().toLowerCase() === 'quota') {
          if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可恢复配额暂停后的排队任务。'))) {
            return;
          }
          this.quotaPaused = false;
          this.quotaPauseReason = '';
          this._harnessCooldowns.clear();
          this.resumePendingWork();
          await this._safeReply(normalizedMsg, '已恢复运行，正在继续处理排队中的问题。');
          return;
        }
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可查看或切换这台电脑上的代码目录与本地会话。'))) {
          return;
        }
        if (normalizedMsg.chatType === 'group') {
          await this._safeReply(normalizedMsg, '为保护电脑上的私人对话与工作目录隐私，本机历史会话请在私聊中查看和接管。');
          return;
        }
        await this._handleSessionsCommand(normalizedMsg);
        return;

      case 'sessions':
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可查看或切换这台电脑上的代码目录与本地会话。'))) {
          return;
        }
        if (normalizedMsg.chatType === 'group') {
          await this._safeReply(normalizedMsg, '为保护电脑上的私人对话与工作目录隐私，本机历史会话请在私聊中查看和接管。');
          return;
        }
        await this._handleSessionsCommand(normalizedMsg);
        return;

      case 'compact':
        await this._handleCompactCommand(normalizedMsg, arg);
        return;

      case 'diff':
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可查看未提交代码改动。'))) {
          return;
        }
        if (normalizedMsg.chatType === 'group') {
          await this._safeReply(normalizedMsg, '为保护源码与工作目录隐私，查看未提交代码改动请回到私聊中使用 /diff。');
          return;
        }
        await this._handleDiffCommand(normalizedMsg);
        return;

      case 'undo':
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可撤回代码修改。'))) {
          return;
        }
        await this._handleUndoCommand(normalizedMsg);
        return;

      case 'quota':
        await this._handleQuotaCommand(normalizedMsg);
        return;

      case 'diagnose':
      case 'doctor':
        await this._handleDiagnoseCommand(normalizedMsg, arg, { isExplicitCommand: true });
        return;

      case 'cron':
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可管理定时巡检任务。'))) {
          return;
        }
        await this._handleCronCommand(normalizedMsg, arg);
        return;

      case 'list':
        await this._replyOrSendCard(
          normalizedMsg,
          normalizedMsg.chatType === 'group'
            ? buildBugListCard(this.store.listBugs({ chatId: normalizedMsg.chatId }), { isGroup: true })
            : this._isOwnerSender(normalizedMsg.senderOpenId)
              ? buildBugListCard(this.store.listBugs())
              : buildBugListCard(
                  this.store.listBugs().filter((b) => b.reporterId === normalizedMsg.senderOpenId),
                  { isGroup: true },
                ),
        );
        return;

      case 'new':
        await this._handleNewCommand(normalizedMsg, arg);
        return;

      case 'mode':
        await this._handleModeCommand(normalizedMsg, arg);
        return;

      case 'repo':
        if (!(await this._requireCodeApproverForMsg(normalizedMsg, '仅负责人可查看或切换这台电脑上的代码目录与本地会话。'))) {
          return;
        }
        if (normalizedMsg.chatType === 'group') {
          await this._safeReply(normalizedMsg, '为保护电脑目录隐私，查看或切换代码目录请回到私聊中发送「换目录」或 /repo。');
          return;
        }
        await this._handleRepoCommand(normalizedMsg, arg);
        return;

      case 'report':
        if (!this._isOwnerSender(normalizedMsg.senderOpenId)) {
          await this._safeReply(normalizedMsg, '修改方案汇总只发给负责人看。');
          return;
        }
        await this.pushDigestReport({
          chatId: normalizedMsg.chatId,
          manual: true,
          slotLabel: '手动汇总',
        });
        return;

      case 'bug':
        await this._handleBugIntake(normalizedMsg, arg);
        return;

      case 'ask':
        await this._handleDirectAsk(normalizedMsg, arg);
        return;

      default:
        break;
    }

    if (command) {
      await this._safeReply(normalizedMsg, `不认识指令 /${command}，发送 /help 查看全部可用指令。`);
      return;
    }

    // 合并转发的聊天记录：读出来交给 AI，不走报 bug 流程。
    if (normalizedMsg.msgType === 'merge_forward') {
      await this._handleDirectAsk(normalizedMsg, normalizedMsg.text);
      return;
    }

    const isGroupMsg = normalizedMsg.chatType === 'group';
    const hasAttachmentsForIntent =
      (Array.isArray(normalizedMsg.attachments) && normalizedMsg.attachments.length > 0) ||
      (Array.isArray(normalizedMsg.imageKeys) && normalizedMsg.imageKeys.length > 0);

    // 群里，或同事私聊：报故障、或同事要改代码 → 只简短确认，分析和方案私发负责人。
    const senderIsOwner = this._isOwnerSender(normalizedMsg.senderOpenId);
    if ((isGroupMsg || (!senderIsOwner && this._getOwnerOpenId())) && !detectHarnessDiagnosisIntent(normalizedMsg.text)) {
      const groupMode = this.getEffectiveMode(normalizedMsg.chatId);
      const isBugReport =
        groupMode === 'bug' || shouldRouteGroupBugReport(normalizedMsg.text, { hasAttachments: hasAttachmentsForIntent });
      const isChangeRequest =
        !isBugReport &&
        detectCodeChangeIntent(normalizedMsg.text) &&
        !this._isOwnerSender(normalizedMsg.senderOpenId);
      if (isBugReport || isChangeRequest) {
        await this._handleGroupCodeRequest(normalizedMsg, normalizedMsg.text, {
          kind: isBugReport ? 'bug' : 'change',
        });
        return;
      }
    }

    // No explicit command: follow per-session mode (defaults to DEFAULT_DM_MODE='chat').
    if (this.getEffectiveMode(normalizedMsg.chatId) === 'chat') {
      if (detectHarnessDiagnosisIntent(normalizedMsg.text)) {
        await this._handleDiagnoseCommand(normalizedMsg, normalizedMsg.text);
        return;
      }
      const hasAttachments = hasAttachmentsForIntent;
      if (detectBugFeedbackIntent(normalizedMsg.text, { hasAttachments })) {
        const repoPath = this.getEffectiveRepo(normalizedMsg.chatId);
        if (repoPath) {
          await this._handleAutoBugFeedback(normalizedMsg, normalizedMsg.text, repoPath);
          return;
        }
        await this._handleDirectAsk(normalizedMsg, normalizedMsg.text, { repoHintSuffix: true });
        return;
      }
      await this._handleDirectAsk(normalizedMsg, normalizedMsg.text);
    } else {
      await this._handleBugIntake(normalizedMsg, normalizedMsg.text);
    }
  }

  async _handleStopCommand(msg, arg = '') {
    const cleanArg = String(arg || '').trim().toLowerCase();
    const cancelAll = ['all', '全部', '所有'].includes(cleanArg) && this._isCodeApprover(msg.senderOpenId);
    const droppedQueued = this._cancelQueuedLaneEntries(msg.chatId, {
      senderOpenId: msg.senderOpenId || '',
      all: cancelAll,
    });
    const res = this._cancelActiveRun(msg.chatId, {
      fromCard: false,
      senderOpenId: msg.senderOpenId || '',
      cancelAll,
    });
    const queuedNote = droppedQueued > 0 ? `排队中的 ${droppedQueued} 条也一并取消了。` : '';
    if (res.cancelled) {
      const stoppedList = Array.isArray(res.cancelledRuns) && res.cancelledRuns.length > 0 ? res.cancelledRuns : [res.run];
      if (!stoppedList.some((r) => r?.progressCardMessageId) || queuedNote) {
        const suffix = stoppedList.length > 1 ? `（共 ${stoppedList.length} 个任务）` : '';
        await this._safeReply(msg, `已停止 ${res.run.harnessLabel} 当前正在执行的任务${suffix}。${queuedNote}`);
      }
      return;
    }
    if (droppedQueued > 0) {
      await this._safeReply(msg, `已取消排队中的 ${droppedQueued} 条。`);
      return;
    }
    if (res.unauthorized) {
      await this._safeReply(msg, '仅任务发起人本人或负责人可停止其他人正在执行的任务。');
      return;
    }
    if (this.watchdogPlugin?.commands?.['/stop']) {
      const wdRes = await this.watchdogPlugin.commands['/stop']({
        chatId: msg.chatId,
        senderOpenId: msg.senderOpenId,
      });
      await this._safeReply(msg, wdRes?.text || '当前会话没有正在执行的任务。');
      return;
    }
    await this._safeReply(msg, '当前会话没有正在执行的任务。');
  }

  /**
   * /new：私聊清空本会话记忆；群里只清发言人自己那份（话题里清这个话题那份），
   * 负责人发「/new 全群」可以清空这个群里所有人的记忆。设置（AI、目录等）都保留。
   */
  async _handleNewCommand(msg, arg = '') {
    const cleanArg = String(arg || '').trim().toLowerCase();
    const wantsAll = ['all', '全群', '全部', '所有', '所有人'].includes(cleanArg);
    if (!this._isGroupMessage(msg)) {
      this._bumpMemoryEpoch(msg.chatId);
      this.store.clearChatConversation(msg.chatId);
      this.ledger.clearChatContext(msg.chatId, { preserveHarness: true, preserveRepo: true });
      await this._safeReply(msg, '已清空前面的对话记忆，接下来发消息就会开启新会话。');
      return;
    }

    if (wantsAll && this._isOwnerSender(msg.senderOpenId)) {
      this._bumpMemoryEpoch(msg.chatId, { wholeChat: true });
      const prefix = getGroupMemoryKeyPrefix(msg.chatId);
      const removed = prefix ? this.ledger.deleteChatContextsWithPrefix?.(prefix) || 0 : 0;
      this.store.clearChatConversation(msg.chatId);
      this.ledger.clearChatContext(msg.chatId, { preserveHarness: true, preserveRepo: true });
      await this._safeReply(
        msg,
        removed > 0 ? `已清空这个群里所有人的对话记忆（共 ${removed} 份）。` : '已清空这个群的对话记忆。',
      );
      return;
    }

    const scope = resolveMemoryScope(msg);
    const memoryKey = scope.memoryKey;
    const inThread = scope.kind === 'group_thread';
    const senderId = String(msg.senderOpenId || '').trim();
    if (memoryKey && inThread && senderId) {
      // 话题是大家共享的：只删发言人自己问的那几轮，并让底层会话从记忆重建，别人的不动。
      this._bumpMemoryEpoch(memoryKey, { speakerId: senderId });
      const removed = this.ledger.removeSpeakerRounds?.(memoryKey, senderId) || 0;
      const unknown = this.ledger.countUnattributedRounds?.(memoryKey) || 0;
      const note = wantsAll ? '只有负责人能清空全群的记忆，' : '';
      let text;
      if (removed > 0) {
        text = `${note}已清空你在这个话题里的对话记忆（${removed} 轮），其他人的不受影响。`;
      } else {
        text = `${note}这个话题里没有找到你问过的内容，没有删别的。`;
      }
      if (unknown > 0) {
        text += `话题里还有 ${unknown} 轮较早的记录分不清是谁问的，没有动；确实要清，可以请负责人发 /new all（会清空整个群的记忆）。`;
      }
      await this._safeReply(msg, text);
      return;
    } else if (memoryKey) {
      this._bumpMemoryEpoch(memoryKey);
      this.ledger.clearChatContext(memoryKey, { preserveHarness: true, preserveRepo: true });
    }
    const note = wantsAll ? '只有负责人能清空全群的记忆，' : '';
    await this._safeReply(
      msg,
      inThread
        ? `${note}已清空你在这个话题里的对话记忆，其他人的不受影响。`
        : `${note}已清空你在这个群里的对话记忆，其他人的不受影响。`,
    );
  }

  async _handleSessionsCommand(msg) {
    if (!this.workspacePlugin?.commands?.['/sessions']) {
      await this._safeReply(msg, '本机历史会话扫描模块未启用。');
      return;
    }
    const res = await this.workspacePlugin.commands['/sessions']({
      chatId: msg.chatId,
      chatType: msg.chatType || 'p2p',
    });
    if (res?.card) {
      await this._replyOrSendCard(msg, res.card);
      return;
    }
    await this._safeReply(msg, res?.text || '未发现可恢复的本机历史会话。');
  }

  async _handleCompactCommand(msg, arg) {
    if (!this.workspacePlugin?.commands?.['/compact']) {
      await this._safeReply(msg, '上下文压缩模块未启用。');
      return;
    }
    const keepRounds = Number.parseInt(String(arg || '').trim(), 10);
    const res = await this.workspacePlugin.commands['/compact']({
      chatId: this._memoryKeyFor(msg),
      ...(Number.isInteger(keepRounds) && keepRounds > 0 ? { keepRecentRounds: keepRounds } : {}),
      harnessId: this.getActiveHarnessId(msg.chatId),
      modelId: this.getActiveModel(msg.chatId),
    });
    if (res?.card) {
      await this._replyOrSendCard(msg, res.card);
      return;
    }
    await this._safeReply(msg, res?.result?.message || res?.text || '上下文压缩完成。');
  }

  async _handleDiffCommand(msg) {
    if (!this.workspacePlugin?.commands?.['/diff']) {
      await this._safeReply(msg, '代码 Diff 预览模块未启用。');
      return;
    }
    const res = await this.workspacePlugin.commands['/diff']({
      chatId: msg.chatId,
      repoPath: this.getEffectiveRepo(msg.chatId),
    });
    if (res?.card) {
      await this._replyOrSendCard(msg, res.card);
      return;
    }
    await this._safeReply(msg, res?.text || '当前仓库没有未提交的代码改动。');
  }

  _findLatestUndoableFixedBug(chatId, repoPath = '') {
    if (typeof this.store?.listBugs !== 'function') return null;
    const fixedBugs = this.store.listBugs({ status: 'fixed' }) || [];
    if (!Array.isArray(fixedBugs) || fixedBugs.length === 0) return null;
    const normRepo = repoPath ? path.resolve(repoPath).toLowerCase() : '';
    const candidates = fixedBugs
      .filter((bug) => {
        const worktreePath = String(bug?.fixResult?.worktreePath || '').trim();
        const branch = String(bug?.fixResult?.branch || '').trim();
        if (!worktreePath && !branch) return false;
        if (worktreePath && !fs.existsSync(worktreePath)) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b?.updatedAt || 0) - Date.parse(a?.updatedAt || 0));

    if (candidates.length === 0) return null;
    const exactMatch = candidates.find(
      (b) =>
        (chatId && b.sourceChatId === chatId) ||
        (normRepo && b.repoPath && path.resolve(b.repoPath).toLowerCase() === normRepo),
    );
    return exactMatch || candidates[0];
  }

  async _handleUndoCommand(msg) {
    const repoPath = this.getEffectiveRepo(msg.chatId);
    const hasDiffCmd = typeof this.workspacePlugin?.commands?.['/diff'] === 'function';
    let diffRes = null;

    if (repoPath && hasDiffCmd) {
      diffRes = await this.workspacePlugin.commands['/diff']({
        chatId: msg.chatId,
        repoPath,
        intent: 'undo',
      });
      if (diffRes?.diff?.summary?.isEmpty !== true) {
        if (diffRes?.card) {
          await this._replyOrSendCard(msg, diffRes.card);
          return;
        }
        if (diffRes?.text) {
          await this._safeReply(msg, diffRes.text);
          return;
        }
      }
    }

    const latestFixed = this._findLatestUndoableFixedBug(msg.chatId, repoPath);
    if (latestFixed && typeof this.workspacePlugin?.hooks?.registerFixWorktreeUndo === 'function') {
      try {
        const undoBundle = this.workspacePlugin.hooks.registerFixWorktreeUndo({
          repoPath: latestFixed.repoPath || repoPath || '',
          worktreePath: latestFixed.fixResult?.worktreePath || '',
          branch: latestFixed.fixResult?.branch || '',
          rawDiff: latestFixed.fixResult?.rawDiff || '',
          bugId: latestFixed.id,
          chatId: msg.chatId,
        });
        if (undoBundle?.card) {
          await this._replyOrSendCard(msg, undoBundle.card);
          return;
        }
      } catch (err) {
        this.logger.warn('准备独立修改目录撤回卡片失败', {
          bugId: latestFixed.id,
          error: redactSensitive(err?.message || String(err)),
        });
      }
    }

    if (!repoPath) {
      await this._replyOrSendCard(
        msg,
        buildChatReplyCard(
          '当前还没有选定代码目录，也没有待撤回的自动修改记录。可以先发送「换目录」选好项目，或在修改结果卡片上直接点「撤回这次修改」。',
          { title: '没有需要撤回的修改', template: 'grey' },
        ),
      );
      return;
    }

    await this._replyOrSendCard(
      msg,
      buildChatReplyCard(
        '当前代码目录是干净的，没有未保存的改动，也没有待撤回的自动修改记录。',
        { title: '没有需要撤回的修改', template: 'grey' },
      ),
    );
  }

  async _handleQuotaCommand(msg) {
    const usage =
      typeof this.store?.getDailyUsage === 'function'
        ? this.store.getDailyUsage()
        : { runs: 0, totalTokens: 0 };
    const maxRuns = Number(this.config?.maxDailyRuns || 0);
    const runsText = maxRuns > 0 ? `${usage.runs} / ${maxRuns} 次` : `${usage.runs} 次（未设每日上限）`;
    const tokensText = Number(usage.totalTokens || 0).toLocaleString('en-US');
    const activeAi = this._getHarnessDisplayLabel(this.getActiveHarnessId(msg.chatId));
    const readyNames =
      this.getReadyHarnesses()
        .map((h) => this._getHarnessDisplayLabel(h.id))
        .join('、') || '暂无';
    const statusLine = this.quotaPaused
      ? `**当前状态**：已触发配额保护暂停（${this.quotaPauseReason || '今日额度已满'}），发「设置」可换用其他 AI`
      : '**当前状态**：正常可用';

    await this._replyOrSendCard(
      msg,
      buildChatReplyCard(
        [
          `**今日调用次数**：${runsText}`,
          `**今日累计用量**：约 ${tokensText} Token`,
          `**当前回答用的 AI**：${activeAi}`,
          `**可切换的备选 AI**：${readyNames}`,
          statusLine,
        ].join('\n'),
        {
          title: this.quotaPaused ? '今日用量与额度 · 已暂停' : '今日用量与额度',
          template: this.quotaPaused ? 'orange' : 'blue',
        },
      ),
    );
  }

  _buildProbeEnvWithOverrides() {
    const nextEnv = { ...process.env };
    const overrides = this.customStore?.getPathOverrides?.() || {};
    for (const [hid, binPath] of Object.entries(overrides)) {
      if (!binPath) continue;
      const desc = getHarnessDescriptor(hid);
      if (desc?.binEnvKey) {
        nextEnv[desc.binEnvKey] = binPath;
      }
    }
    return nextEnv;
  }

  async _discoverAllHarnesses() {
    const scanned = await this.discoverHarnessesFn({
      env: this._buildProbeEnvWithOverrides(),
      dataDir: this.config?.dataDir || this.customStore?.dataDir || '',
      customStore: this.customStore,
    });
    const list = Array.isArray(scanned) ? scanned.slice() : [];
    const customList = this.customStore?.listCustomHarnesses?.() || [];
    for (const item of customList) {
      if (!item || item.enabled === false) continue;
      if (list.some((existing) => this._canonicalizeHarnessId(existing?.id) === item.id)) continue;
      const isReady = item.kind === 'custom-cli' ? Boolean(item.binPath) : true;
      const customModels = Array.isArray(item.availableModels) && item.availableModels.length > 0
        ? item.availableModels.slice()
        : Array.isArray(item.models)
          ? item.models.slice()
          : [];
      list.push({
        id: item.id,
        name: item.label || item.id,
        vendor: item.presetId || 'custom',
        region: 'hybrid',
        installed: true,
        ready: isReady,
        binaryPath: item.binPath || '',
        models: customModels,
        availableModels: customModels,
        reason: isReady ? '已通过自定义配置接入' : '自定义程序路径无效',
        capabilities: { nativeResume: false, jsonSchema: false, planMode: true },
      });
    }
    if (list.length > 0) {
      this.setHarnesses(list);
    }
    return this.getHarnesses();
  }

  _buildDiagnosticCard({ diagnosticSummary = {}, adviceResult = {}, isOwner = false, targetQuery = '' } = {}) {
    const safeSummary = sanitizeDiagnosticPayload(diagnosticSummary || {});
    const rawAdvice = String(adviceResult?.advice || '').trim() || '已完成本机 AI 自检。';
    const adviceText = cleanDoctorReplyText(rawAdvice, { channel: 'feishu' });
    const findings = Array.isArray(safeSummary?.findings) ? safeSummary.findings : [];
    const readyHarnesses = Array.isArray(safeSummary?.readyHarnesses)
      ? safeSummary.readyHarnesses.filter((item) => item && (item.label || item.id))
      : this.getReadyHarnesses().map((item) => ({
          id: item.id,
          label: this._getHarnessDisplayLabel(item.id),
        }));
    const unlistedHits = findings.filter(
      (f) => f && f.category === 'found_in_unlisted_dir' && f.discoveredBinPath,
    );

    const bindTargets = [];
    if (isOwner) {
      for (const hit of unlistedHits.slice(0, 3)) {
        const payload = {
          action: 'bind_discovered_harness_path',
          harnessId: String(hit.id || '').trim().toLowerCase(),
          binPath: String(hit.discoveredBinPath || '').trim(),
        };
        if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 920) {
          bindTargets.push({ label: hit.label || hit.id, value: payload });
        }
      }
    }

    const advisorNote = adviceResult?.usedAi && adviceResult?.advisorLabel
      ? `由已就绪的 ${adviceResult.advisorLabel} 协助分析`
      : '本机自动排查结果，未向外部发送任何密钥';

    return buildDiagnosticCard({
      readyLabels: readyHarnesses.map((item) => item.label || item.id),
      adviceText,
      findings: findings
        .map((item) => ({
          label: item.label || item.id,
          message: cleanDoctorReplyText(item.message || '', { channel: 'feishu' }),
        }))
        .filter((item) => item.message),
      bindTargets,
      canOpenSelector: readyHarnesses.length > 0,
      canRediagnose: isOwner,
      targetQuery,
      advisorNote: cleanDoctorReplyText(advisorNote, { channel: 'feishu' }),
    });
  }

  async _runDiagnosisAndBuildCard({ targetQuery = '', userQuestion = '', operatorOpenId = '', chatId = '' } = {}) {
    const isOwnerOrApprover = this._isCodeApprover(operatorOpenId);
    const ownerBound = Boolean(this.ownerAccess?.getState?.()?.isBound);
    if (!isOwnerOrApprover) {
      return {
        denied: true,
        card: null,
        text: ownerBound
          ? '仅负责人可查看本机 AI 安装路径与执行自检绑定，请让负责人在私聊发「自检」排查，或发「设置」查看当前可用 AI。'
          : '请负责人先在飞书私聊发任意一句话完成绑定，再运行本机 AI 自检。',
      };
    }

    const extractedQuery = extractDiagnosisTargetQuery(targetQuery);
    let registryHarnesses = this.getHarnesses();
    try {
      const refreshed = await this._discoverAllHarnesses();
      if (Array.isArray(refreshed) && refreshed.length > 0) {
        registryHarnesses = refreshed;
      }
    } catch {
      registryHarnesses = this.getHarnesses();
    }

    const diagnosticSummary = await this.runHarnessDiagnosticsFn({
      targetQuery: extractedQuery,
      registryHarnesses,
      customStore: this.customStore,
      channel: 'feishu',
      surface: 'feishu',
    });

    const extraSecrets = [];
    const customList = this.customStore?.listCustomHarnesses?.({ includeDisabled: true }) || [];
    for (const entry of customList) {
      const k = this.customStore?.getApiKey?.(entry.id);
      if (k) extraSecrets.push(k);
    }

    const readyList = (Array.isArray(registryHarnesses) ? registryHarnesses : [])
      .filter((item) => item && (item.ready === true || item.status === 'ready'));
    const effectiveReadyList = readyList.length > 0 ? readyList : this.getReadyHarnesses();
    const DIAGNOSIS_ADVISOR_TIMEOUT_MS = 25_000;
    const invokeReadyAiFn =
      effectiveReadyList.length > 0 && typeof this.runner?.chat === 'function'
        ? async ({ prompt }) => {
            const activeId = chatId ? this.getActiveHarnessId(chatId) : this.defaultHarnessId;
            const orderedCandidates = [];
            const activeReady = effectiveReadyList.find(
              (item) => this._canonicalizeHarnessId(item.id) === activeId,
            );
            if (activeReady && !this._getHarnessCooldown(activeReady.id)) {
              orderedCandidates.push(activeReady.id);
            }
            for (const item of effectiveReadyList) {
              const cid = this._canonicalizeHarnessId(item.id);
              if (cid && !orderedCandidates.includes(cid) && !this._getHarnessCooldown(cid)) {
                orderedCandidates.push(cid);
              }
            }
            if (orderedCandidates.length === 0) {
              orderedCandidates.push(this._canonicalizeHarnessId(effectiveReadyList[0].id));
            }
            for (const candidateId of orderedCandidates.slice(0, 2)) {
              let timeoutTimer = null;
              try {
                const res = await Promise.race([
                  this.runner.chat({
                    prompt,
                    repoPath: '',
                    allowEdits: false,
                    harnessId: candidateId,
                    skipFeishuPromptHint: true,
                  }),
                  new Promise((resolve) => {
                    timeoutTimer = setTimeout(() => resolve({ timedOut: true }), DIAGNOSIS_ADVISOR_TIMEOUT_MS);
                    timeoutTimer.unref?.();
                  }),
                ]);
                if (!res?.timedOut && res && res.reply && !res.quotaExhausted && !res.authRequired) {
                  return {
                    ok: true,
                    text: res.reply,
                    harnessId: res.harnessId || candidateId,
                    label: this._getHarnessDisplayLabel(res.harnessId || candidateId),
                  };
                }
              } catch {
                // try next ready candidate
              } finally {
                if (timeoutTimer) clearTimeout(timeoutTimer);
              }
            }
            return { ok: false, text: '', harnessId: orderedCandidates[0] || '', label: '' };
          }
        : null;

    const adviceResult = await this.askReadyAiForDiagnosisFn({
      userQuestion: userQuestion || extractedQuery,
      targetQuery: extractedQuery,
      diagnosticSummary,
      invokeReadyAiFn,
      extraSecrets,
      channel: 'feishu',
      surface: 'feishu',
    });

    return {
      denied: false,
      diagnosticSummary,
      adviceResult,
      card: this._buildDiagnosticCard({
        diagnosticSummary,
        adviceResult,
        isOwner: isOwnerOrApprover,
        targetQuery: extractedQuery,
      }),
    };
  }

  async _handleDiagnoseCommand(msg, arg = '', { isExplicitCommand = false } = {}) {
    const cleanArg = String(arg || '').trim();
    const res = await this._runDiagnosisAndBuildCard({
      targetQuery: isExplicitCommand ? cleanArg : cleanArg || msg.text || '',
      userQuestion: isExplicitCommand ? cleanArg : msg.text || cleanArg || '',
      operatorOpenId: msg.senderOpenId,
      chatId: msg.chatId || '',
    });
    if (res.denied || !res.card) {
      await this._safeReply(msg, res.text || '仅负责人可执行本机 AI 自检。');
      return;
    }
    await this._replyOrSendCard(msg, res.card);
  }

  async _handleCronCommand(msg, arg) {
    if (!this.cronPlugin?.commands?.['/cron']) {
      await this._safeReply(msg, '持久化定时巡检模块未启用。');
      return;
    }
    const res = await this.cronPlugin.commands['/cron']({
      args: arg,
      senderOpenId: msg.senderOpenId,
      chatId: msg.chatId,
    });
    if (res?.card) {
      await this._replyOrSendCard(msg, res.card);
      return;
    }
    await this._safeReply(msg, res?.text || '定时巡检操作完成。');
  }

  async _handleModeCommand(msg, arg) {
    const sub = String(arg || '').trim().toLowerCase();
    const currentMode = this.getEffectiveMode(msg.chatId);
    const currentEdits = this.getEffectiveChatAllowEdits(msg.chatId);

    const activeAi = this._getHarnessDisplayLabel(this.getActiveHarnessId(msg.chatId));

    if (!sub) {
      const modeText = MODE_LABELS[currentMode] || MODE_LABELS.chat;
      const editText = currentEdits ? PERMISSION_LABELS.edits : PERMISSION_LABELS.readonly;
      await this._safeReply(
        msg,
        [
          `当前工作方式：${modeText}｜改文件权限：${editText}`,
          '切换方式（也可以直接发「设置」点按钮）：',
          `- /mode chat ：直接发消息就问 ${activeAi}（默认）`,
          '- /mode bug ：直接发消息自动记下问题并查原因',
          '- /mode edits 或 /mode readonly ：切换是否允许直接改文件',
        ].join('\n'),
      );
      return;
    }

    if (this._isGroupMessage(msg) && ['chat', 'bug'].includes(sub) && !this._isOwnerSender(msg.senderOpenId)) {
      await this._safeReply(msg, '群里的工作方式只有负责人能改。');
      return;
    }

    if (sub === 'chat') {
      this.store.setChatSession(msg.chatId, { mode: 'chat' });
      await this._safeReply(
        msg,
        `已切到「${MODE_LABELS.chat}」。直接发消息就会问 ${activeAi}；要查代码问题可发 \`/bug <描述>\`。`,
      );
      return;
    }

    if (sub === 'bug') {
      this.store.setChatSession(msg.chatId, { mode: 'bug' });
      await this._safeReply(
        msg,
        `已切到「${MODE_LABELS.bug}」。直接发消息会自动记下问题并先查原因；平时聊天可发 \`/ask <问题>\`。`,
      );
      return;
    }

    if (['edits', 'edit', 'rw', 'allow-edits'].includes(sub)) {
      if (!this._isOwnerSender(msg.senderOpenId)) {
        await this._safeReply(msg, '只有负责人本人能开启直接改文件。');
        return;
      }
      this.store.setChatSession(msg.chatId, { allowEdits: true });
      await this._safeReply(
        msg,
        this._isGroupMessage(msg)
          ? `已开启「${PERMISSION_LABELS.edits}」，只对你本人的消息生效，同事的消息始终只读。可随时发 \`/mode readonly\` 恢复。`
          : `已开启当前聊天的「${PERMISSION_LABELS.edits}」。可随时发 \`/mode readonly\` 恢复只读保护。`,
      );
      return;
    }

    if (['readonly', 'ro', 'plan', 'safe'].includes(sub)) {
      this.store.setChatSession(msg.chatId, { allowEdits: false });
      await this._safeReply(msg, `已恢复「${PERMISSION_LABELS.readonly}」。`);
      return;
    }

    await this._safeReply(msg, '用法：/mode [chat | bug | edits | readonly]');
  }

  async _handleRepoCommand(msg, arg) {
    if (!arg) {
      if (this.workspacePlugin?.commands?.['/repo']) {
        const res = await this.workspacePlugin.commands['/repo']({
          chatId: msg.chatId,
          arg: '',
          chatType: msg.chatType || 'p2p',
        });
        if (res?.card) {
          await this._replyOrSendCard(msg, res.card);
          return;
        }
      }
      const current = this.getEffectiveRepo(msg.chatId);
      await this._safeReply(
        msg,
        current
          ? `当前目标仓库：${current}\n切换方式：/repo <仓库绝对路径>`
          : '当前还没指定代码目录（平时聊天不需要；如需自动改代码，发 `/repo <文件夹路径>` 就行）。',
      );
      return;
    }

    if (this.workspacePlugin?.commands?.['/repo']) {
      const res = await this.workspacePlugin.commands['/repo']({
        chatId: msg.chatId,
        arg,
        chatType: msg.chatType || 'p2p',
      });
      if (!res?.ok) {
        await this._safeReply(msg, res?.text || `目录不存在或不是文件夹：${arg}`);
        return;
      }
      this.store.setChatSession(msg.chatId, { repoFollowsGlobal: false });
      if (res.card) {
        await this._replyOrSendCard(msg, res.card);
        return;
      }
      await this._safeReply(msg, res.text || `已切换当前会话目标仓库为：${arg}`);
      return;
    }

    const resolved = path.resolve(arg);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      await this._safeReply(msg, `目录不存在或不是文件夹：${resolved}`);
      return;
    }

    this.store.setChatSession(msg.chatId, { repoPath: resolved, conversationId: '', repoFollowsGlobal: false });
    this.ledger.setActiveRepoPath(msg.chatId, resolved);
    await this._safeReply(msg, `已把代码目录换到：${resolved}（前面的对话记忆已保留）`);
  }

  async _handleHarnessCommand(msg, arg, command = 'harness') {
    const rawTarget = String(arg || '').trim();
    if (!rawTarget) {
      if (this.getReadyHarnesses().length === 0) {
        await this._discoverAllHarnesses().catch(() => {});
      }
      const card = this._buildModelSelectorCard(msg.chatId);
      await this._replyOrSendCard(msg, card);
      return;
    }

    const normalized = this._canonicalizeHarnessId(rawTarget);
    const matchesHarness =
      this.harnesses.some((h) => this._canonicalizeHarnessId(h?.id) === normalized) ||
      Boolean(getHarnessDescriptor(normalized));

    if (!matchesHarness && (command === 'model' || command === 'models')) {
      const switchedModel = this.switchChatModel(msg.chatId, rawTarget);
      if (!switchedModel.ok) {
        await this._safeReply(msg, switchedModel.error);
        return;
      }
      await this._safeReply(
        msg,
        `已切换当前会话模型为 \`${switchedModel.activeModel}\`（${TERMS.aiModelSpoken}：${switchedModel.displayName}）。`,
      );
      return;
    }

    const switched = this.switchChatHarness(msg.chatId, rawTarget);
    if (!switched.ok) {
      await this._safeReply(msg, switched.error);
      return;
    }

    if (msg.chatType !== 'group' && this._isCodeApprover(msg.senderOpenId)) {
      this.setDefaultHarness(switched.activeHarness);
    }

    await this._safeReply(
      msg,
      `已切到 ${switched.displayName}，前文 ${switched.inheritedRounds} 轮上下文已自动继承。`,
    );
  }

  async _handleAutoBugFeedback(msg, rawInput, repoPath) {
    const quotaCheck = this._checkDailyQuota();
    if (!quotaCheck.allowed) {
      await this._safeReply(msg, `⚠️ ${quotaCheck.reason}，暂时无法继续调用电脑上的 AI。`);
      return;
    }
    if (this.quotaPaused) {
      await this._safeReply(
        msg,
        `${TERMS.quotaPaused}（${this.quotaPauseReason}），恢复后发送 /resume 再试。`,
      );
      return;
    }
    const qStatus = this.runner.getQueueStatus();
    const maxQueue = qStatus.maxQueueLength || this.config.maxQueueLength || 20;
    if (qStatus.queueLength >= maxQueue) {
      await this._safeReply(msg, `当前排队已满（上限 ${maxQueue} 条），请稍后再试。`);
      return;
    }

    const activeHarnessId = this.getActiveHarnessId(msg.chatId);
    const activeModel = this.getActiveModel(msg.chatId);
    const activeEffort = this.getActiveEffort(msg.chatId);
    const harnessLabel = this._getHarnessDisplayLabel(activeHarnessId);

    const run = this._beginActiveRun(msg, {
      harnessId: activeHarnessId,
      harnessLabel,
      activeModel,
      activeEffort,
      progressTitle: cjkSpace(`${harnessLabel}正在查原因…`),
      stageText: '正在查看代码定位原因（未点同意不会改文件），查完后会把方案直接显示在这张卡片里。',
    });

    let bugId = '';
    try {
      let attachmentPaths = [];
      let voiceTranscript = '';
      try {
        const downloaded = await this._downloadIncomingAttachments(msg);
        attachmentPaths = downloaded.paths;
        const voiceOutcome = await this._resolveVoiceDownloadResult(msg, downloaded, run);
        if (voiceOutcome.handledFailure) return;
        voiceTranscript = voiceOutcome.transcript;
      } catch (attErr) {
        this.logger.warn('下载自然语言报 Bug 附件失败（继续分析文本）', {
          chatId: msg.chatId,
          error: redactSensitive(attErr?.message || String(attErr)),
        });
      }

      if (run.cancelled) return;

      const combinedInput = [String(rawInput || '').trim(), voiceTranscript].filter(Boolean).join('\n');
      const text =
        combinedInput ||
        (attachmentPaths.length > 0 ? '（附件反馈，请结合附图/附件排查）' : '');

      const { duplicate, bug } = this.store.addBug({
        sourceChatId: msg.chatId,
        sourceMessageId: msg.messageId,
        reporterId: msg.senderOpenId,
        rawText: text,
        imagePaths: attachmentPaths,
        repoPath,
      });

      if (duplicate) {
        await this._settleProgressCard(run);
        const dupMsg = `检测到已有高度相似的问题：${bug.id}（当前状态：${getStatusLabel(bug.status)}，已归并第 ${bug.reportCount || 2} 次上报），未重复分析。`;
        if (run.progressCardMessageId) {
          const patched = await this._updateCardMessage(
            run.progressCardMessageId,
            buildChatReplyCard(dupMsg, { title: `${bug.id} 已归并`, template: 'blue' }),
          ).catch(() => null);
          if (!patched) {
            await this._replyOrSendText(msg, dupMsg);
          }
        } else {
          await this._replyOrSendText(msg, dupMsg);
        }
        return;
      }

      bugId = bug.id;
      this._analyzingIds.add(bugId);
      this.store.updateBug(bugId, { status: 'analyzing' });
      void this._syncBugToBitable(bugId);

      const enrichedBug = this._buildEnrichedBugForAnalysis(bug);
      const { plan, conversationId, usage, harnessId: usedHarnessId } = await this.runner.analyzeBug(
        enrichedBug,
        {
          harnessId: activeHarnessId,
          model: activeModel,
          effort: activeEffort,
          activeModel,
          activeEffort,
        },
      );

      if (run.cancelled) {
        this.store.updateBug(bugId, {
          status: 'failed',
          fixResult: { error: '已手动中止只读排查', finishedAt: new Date().toISOString() },
        });
        void this._syncBugToBitable(bugId);
        return;
      }

      this._recordUsage(usage);
      const updated = this.store.updateBug(bugId, {
        status: 'reported',
        plan,
        agyConversationId: conversationId,
        harnessId: usedHarnessId || activeHarnessId,
      });
      if (updated?.sourceChatId) {
        this.ledger.linkBugToChat(updated.sourceChatId, updated.id);
      }
      void this._syncBugToBitable(bugId);

      const digestId = this.store.saveDigest?.([updated.id]) || '';
      const approvalCard = buildDigestCard([updated], {
        slotLabel: '排查方案',
        digestId,
        isGroup: this._isGroupMessage(msg),
      });

      await this._settleProgressCard(run);
      if (run.progressCardMessageId) {
        const patched = await this._updateCardMessage(
          run.progressCardMessageId,
          approvalCard,
        ).catch((patchErr) => {
          this.logger.warn('原位替换排查审批卡片失败，降级为发送新审批卡片', {
            chatId: msg.chatId,
            bugId,
            error: redactSensitive(patchErr?.message || String(patchErr)),
          });
          return null;
        });
        if (!patched) {
          await this._replyOrSendCard(msg, approvalCard);
        }
      } else {
        await this._replyOrSendCard(msg, approvalCard);
      }
    } catch (err) {
      if (run.cancelled) return;
      const errMsg = redactSensitive(err?.message || String(err));
      if (bugId) {
        if (isQuotaOrRateLimitError(errMsg)) {
          this.quotaPaused = true;
          this.quotaPauseReason = errMsg;
          this._markHarnessCooldown(activeHarnessId, errMsg, 60_000);
          this.store.updateBug(bugId, { status: 'queued' });
          void this._syncBugToBitable(bugId);
        } else {
          this.store.updateBug(bugId, {
            status: 'failed',
            fixResult: { error: `排查失败：${errMsg}`, finishedAt: new Date().toISOString() },
          });
          void this._syncBugToBitable(bugId);
        }
      }
      this.logger.error('自然语言排查 Bug 失败', {
        chatId: msg.chatId,
        bugId,
        error: errMsg,
      });
      await this._settleProgressCard(run);
      const failText = `${bugId ? `${bugId} ` : ''}排查失败：${errMsg}`;
      if (run.progressCardMessageId) {
        const patched = await this._updateCardMessage(
          run.progressCardMessageId,
          buildChatReplyCard(failText, { title: '排查失败', template: 'red' }),
        ).catch(() => null);
        if (!patched) {
          await this._replyOrSendText(msg, failText);
        }
      } else {
        await this._replyOrSendText(msg, failText);
      }
    } finally {
      if (bugId) {
        this._analyzingIds.delete(bugId);
      }
      await this._finishActiveRun(run);
    }
  }

  /**
   * 同事转给负责人的单人限流：每人每小时最多 OWNER_ROUTE_PER_HOUR 条会立刻打扰负责人，负责人本人不限。
   * 返回 0 表示还有额度；否则返回距离腾出一个额度还要等多少毫秒。只看不记，真正转过去了再 _recordOwnerRoute。
   * 记录落盘，重启不清零；重复发的同一句话（被去重）不计数。
   */
  _ownerRouteWaitMs(openId) {
    const id = String(openId || '').trim();
    if (!id || this._isOwnerSender(id) || typeof this.store?.getOwnerRouteHits !== 'function') return 0;
    const now = Date.now();
    const recent = this.store.getOwnerRouteHits(id, now);
    if (recent.length < OWNER_ROUTE_PER_HOUR) return 0;
    const oldest = Math.min(...recent);
    return Math.max(1000, oldest + 60 * 60 * 1000 - now);
  }

  _recordOwnerRoute(openId) {
    const id = String(openId || '').trim();
    if (!id || this._isOwnerSender(id)) return;
    this.store?.addOwnerRouteHit?.(id);
  }

  /**
   * 超出单人限流的那条：已登记、先不打扰负责人。到点再看一次这个人的额度，有额度才转（记一次），
   * 没有就接着等，所以超额的会按先后一条条转，不会一起涌给负责人。重启后由 resumePendingWork 接上。
   */
  _deferRateLimitedRoute(bugId, waitMs) {
    if (!this._deferredRouteTimers) this._deferredRouteTimers = new Map();
    if (this._deferredRouteTimers.has(bugId)) return;
    const timer = setTimeout(() => {
      this._deferredRouteTimers.delete(bugId);
      const bug = this.store.getBug?.(bugId);
      if (!bug || bug.status !== 'queued' || !bug.routeDeferred) return;
      const wait = this._ownerRouteWaitMs(bug.reporterId);
      if (wait > 0) {
        this._deferRateLimitedRoute(bugId, wait);
        return;
      }
      this._recordOwnerRoute(bug.reporterId);
      this.store.updateBug(bugId, { routeDeferred: false });
      const msg = {
        chatId: bug.sourceChatId,
        chatType: bug.sourceChatType === 'p2p' ? 'p2p' : 'group',
        senderOpenId: bug.reporterId,
        messageId: bug.sourceMessageId || '',
      };
      Promise.resolve()
        .then(() =>
          this._forwardCodeRequestToOwner(msg, bug, {
            kind: bug.requestKind === 'change' ? 'change' : 'bug',
            text: String(bug.rawText || ''),
            repoPath: bug.repoPath || '',
          }),
        )
        .catch((err) =>
          this.logger.warn('限流后补转负责人失败', { bugId, error: redactSensitive(err?.message || String(err)) }),
        );
    }, Math.max(0, waitMs));
    timer.unref?.();
    this._deferredRouteTimers.set(bugId, timer);
  }

  /** 分类用的空目录：分类调用只读、不给项目目录，AI 就算想看文件也没有可看的。每次用完清空。 */
  _classifySandboxDir() {
    const base = String(this.config?.dataDir || '').trim() || path.join(process.cwd(), 'data');
    const dir = path.join(base, 'classify-sandbox');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // 建不了就交给 runner 回落到默认目录（只读模式仍生效）
    }
    return dir;
  }

  /** 分类跑完把空目录里可能留下的东西清掉（命令行偶尔会写缓存或临时文件），目录本身留着下次用。 */
  _clearClassifySandbox(dir) {
    try {
      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch {
      // 清不掉也不影响分类结果
    }
  }

  /**
   * 同事消息分类：单独问一次 AI，只许回 {"category":"question|bug|change"}。只读、不续接会话、在空目录里跑、限时。
   * 结果不合法、超时、出错一律按报故障（宁可多转，不漏转），并记一条分类异常（日志 + 数据里的 routeMisses）。
   * 返回 { category, anomaly }。
   */
  async _classifyColleagueMessage(msg, { text = '', hasAttachments = false, harnessId = '', activeModel = '', activeEffort = '' } = {}) {
    const body = [String(text || '').trim(), hasAttachments ? '（另外附带了图片或文件）' : ''].filter(Boolean).join('\n');
    const prompt = buildColleagueClassifyPrompt(body);
    const timeoutMs = Number(this.config?.colleagueClassifyTimeoutMs) > 0 ? Number(this.config.colleagueClassifyTimeoutMs) : COLLEAGUE_CLASSIFY_TIMEOUT_MS;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    const sandboxDir = this._classifySandboxDir();
    const anomaly = (reason, detail = '') => {
      const record = {
        at: new Date().toISOString(),
        chatId: msg?.chatId || '',
        messageId: msg?.messageId || '',
        requester: String(msg?.senderOpenId || '').slice(-4),
        reason,
        ...(detail ? { detail: redactSensitive(String(detail)).slice(0, 200) } : {}),
      };
      this.logger.warn('同事消息分类异常，已按报故障转给负责人', record);
      this.store?.addRouteMiss?.(record);
      return { category: 'bug', anomaly: reason };
    };
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort();
          reject(Object.assign(new Error('分类超时'), { code: 'CLASSIFY_TIMEOUT' }));
        }, timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([
        this.runner.chat({
          prompt,
          repoPath: sandboxDir,
          conversationId: '',
          allowEdits: false,
          isGroup: true,
          // 和豆包转交一样：不依赖用户自己的 CLI 配置，显式加各家只读开关。
          strictReadonly: true,
          harnessId,
          activeModel,
          activeEffort,
          chatId: msg?.chatId || '',
          sessionKey: `classify:${msg?.chatId || ''}:${msg?.senderOpenId || ''}`,
          requesterOpenId: msg?.senderOpenId || '',
          suppressStopCard: true,
          skipFeishuPromptHint: true,
          ...(controller ? { signal: controller.signal } : {}),
        }),
        timeout,
      ]);
      if (result?.usage) this._recordUsage(result.usage);
      if (!result || result.ok === false || result.quotaExhausted || result.authRequired) {
        return anomaly('error', result?.error || '分类调用没有成功');
      }
      const parsed = parseColleagueClassification(result.reply);
      if (!parsed.ok) return anomaly('invalid', `${parsed.reason}: ${String(result.reply || '').slice(0, 120)}`);
      return { category: parsed.category, anomaly: '' };
    } catch (err) {
      return anomaly(err?.code === 'CLASSIFY_TIMEOUT' ? 'timeout' : 'error', err?.message || String(err));
    } finally {
      if (timer) clearTimeout(timer);
      this._clearClassifySandbox(sandboxDir);
    }
  }

  /** 群里或同事私聊：报错、额度、登录失效这类文字要清洗后再显示（负责人本人私聊照原样）。 */
  _scrubForColleagues(text) {
    return scrubGroupErrorText(text);
  }

  _hidesInternals(msg) {
    return this._isGroupMessage(msg) || !this._isOwnerSender(msg?.senderOpenId);
  }


  /** 私发负责人失败后自动补推汇总：间隔 1、2、3…分钟，最多 5 次；同一时间只排一个。 */
  _scheduleOwnerDigestRetry() {
    if (this._ownerDigestRetryTimer) return;
    this._ownerDigestRetryCount = (this._ownerDigestRetryCount || 0) + 1;
    if (this._ownerDigestRetryCount > 5) return;
    const delayMs = 60_000 * this._ownerDigestRetryCount;
    this._ownerDigestRetryTimer = setTimeout(() => {
      this._ownerDigestRetryTimer = null;
      void this.pushDigestReport({ slotLabel: '补发' }).catch(() => {});
    }, delayMs);
    this._ownerDigestRetryTimer.unref?.();
  }

  /** 群名（给负责人看「来自哪个群」用），拿不到就返回空。 */
  async _getChatDisplayName(chatId) {
    const cid = String(chatId || '').trim();
    if (!cid || typeof this.feishu?.openApiRequest !== 'function') return '';
    if (!this._chatNameCache) this._chatNameCache = new Map();
    if (this._chatNameCache.has(cid)) return this._chatNameCache.get(cid);
    let name = '';
    try {
      const res = await this.feishu.openApiRequest({ method: 'GET', url: `/open-apis/im/v1/chats/${encodeURIComponent(cid)}` });
      if (Number(res?.code ?? 0) === 0) name = String(res?.data?.name || '').trim();
    } catch {
      name = '';
    }
    this._chatNameCache.set(cid, name);
    return name;
  }

  /** 在原群里简短说一声（回复到原消息的话题里），失败就算了。 */
  async _notifySourceGroup(bug, text) {
    const chatId = String(bug?.sourceChatId || '').trim();
    if (!chatId) return null;
    try {
      const sourceMessageId = String(bug?.sourceMessageId || '').trim();
      if (sourceMessageId && typeof this.feishu.replyText === 'function') {
        const res = await this.feishu.replyText(sourceMessageId, text, { replyInThread: true });
        if (res) {
          this._rememberBotMessageId(res);
          return res;
        }
      }
      const res = await this.feishu.sendText(chatId, text);
      this._rememberBotMessageId(res);
      return res;
    } catch (err) {
      this.logger.warn('在原群回告进展失败', {
        bugId: bug?.id,
        error: redactSensitive(err?.message || String(err)),
      });
      return null;
    }
  }

  _isGroupSourcedBug(bug) {
    if (!bug) return false;
    // 只认登记时明确标记的来源；多维表格、豆包等其他入口的问题保持原来的通知方式。
    return Boolean(bug.routedToOwner || bug.sourceChatType === 'group');
  }

  /**
   * 群里有人报故障、或同事要改代码：群里只简短确认一句；
   * 只读排查在后台跑，排查方案和审批卡私聊发给负责人，负责人批了才动手，修好后回原群说一声。
   */
  async _handleGroupCodeRequest(
    msg,
    rawInput,
    { kind = 'bug', ack = null, attachmentPaths: givenPaths = null, extraContext = '' } = {},
  ) {
    const reply = typeof ack === 'function' ? ack : (text) => this._safeReply(msg, text);
    let attachmentPaths = Array.isArray(givenPaths) ? givenPaths.slice() : [];
    let voiceTranscript = '';
    if (!Array.isArray(givenPaths)) {
      try {
        const downloaded = await this._downloadIncomingAttachments(msg);
        attachmentPaths = downloaded.paths;
        const voiceOutcome = await this._resolveVoiceDownloadResult(msg, downloaded, null);
        if (voiceOutcome.handledFailure) return;
        voiceTranscript = voiceOutcome.transcript || '';
      } catch (attErr) {
        this.logger.warn('下载群聊报修附件失败（继续登记文字）', {
          chatId: msg.chatId,
          error: redactSensitive(attErr?.message || String(attErr)),
        });
      }
    }

    const text =
      [String(rawInput || '').trim(), voiceTranscript].filter(Boolean).join('\n').trim() ||
      (attachmentPaths.length > 0 ? '（附件反馈，请结合附图/附件排查）' : '');
    if (!text) {
      await reply('请补一句具体是什么问题，例如：@我 登录后列表一直转圈。');
      return;
    }
    const routeWaitMs = this._ownerRouteWaitMs(msg.senderOpenId);
    if (routeWaitMs > 0) {
      // 排队也有上限：同一个人最多先排 OWNER_ROUTE_MAX_DEFERRED 条，再多就不登记，请他等负责人处理一些。
      const waiting = this.store
        .listBugs({ status: 'queued' })
        .filter((b) => b.routeDeferred && b.reporterId === msg.senderOpenId).length;
      if (waiting >= OWNER_ROUTE_MAX_DEFERRED) {
        await reply(`你已经有 ${waiting} 条排着等负责人了，先等负责人处理一些再发。`);
        return;
      }
    }

    const repoPath = this.getEffectiveRepo(msg.chatId);
    const { duplicate, bug } = this.store.addBug({
      sourceChatId: msg.chatId,
      sourceMessageId: msg.messageId,
      reporterId: msg.senderOpenId,
      rawText: text,
      imagePaths: attachmentPaths,
      repoPath,
      meta: {
        requestKind: kind === 'change' ? 'change' : 'bug',
        routedToOwner: true,
        sourceChatType: this._isGroupMessage(msg) ? 'group' : 'p2p',
        extraContext,
      },
    });

    if (duplicate) {
      await reply(`这个已经记下了（${bug.id}），负责人会一起处理。`);
      return;
    }

    const ownerOpenId = this._getOwnerOpenId();
    if (!ownerOpenId) {
      void this._syncBugToBitable(bug.id);
      await reply(`已记下（${bug.id}）。这个助手还没绑定负责人，暂时转不过去。`);
      return;
    }

    if (routeWaitMs > 0) {
      // 超出单人限流：照样登记，先不打扰负责人，等额度腾出来自动转过去。
      await reply(
        `已记为 ${bug.id}。你这一小时已经转给负责人 ${OWNER_ROUTE_PER_HOUR} 条了，这条先排着，额度腾出来后会按先后自动转给负责人。`,
      );
      this.store.updateBug(bug.id, { routeDeferred: true });
      this._deferRateLimitedRoute(bug.id, routeWaitMs);
      return;
    }
    this._recordOwnerRoute(msg.senderOpenId);

    await reply(
      kind === 'change'
        ? `收到，已记为 ${bug.id}，转给负责人确认了，改好会在这里说一声。`
        : `收到，已记为 ${bug.id}，转给负责人看了，修好会在这里说一声。`,
    );
    await this._forwardCodeRequestToOwner(msg, bug, { kind, text, repoPath });
  }

  /** 把同事的报故障 / 改需求转给负责人：没指定目录或额度不够时只发一句话，否则排队分析、方案私发负责人。 */
  async _forwardCodeRequestToOwner(msg, bug, { kind, text, repoPath }) {
    // 真转给负责人时才同步多维表格；限流排着的那几条等轮到再同步。
    void this._syncBugToBitable(bug.id);
    const noun = kind === 'change' ? '修改需求' : '问题';
    const groupName = this._isGroupMessage(msg) ? await this._getChatDisplayName(msg.chatId) : '';
    const from = this._isGroupMessage(msg)
      ? `${groupName ? `群「${groupName}」` : '群里'}的${this._speakerLabelFor(msg) || '同事'}`
      : `同事${String(msg.senderOpenId || '').slice(-4)}（私聊）`;
    const quoted = text.length > 300 ? `${text.slice(0, 300)}…` : text;

    if (!repoPath) {
      await this._sendToOwner({
        text: `${from}报了一个${noun}（${bug.id}）：\n「${quoted}」\n这个群还没指定代码目录，私聊发 /repo <目录> 指定后，再发 /report 就能看到排查方案。`,
      });
      return;
    }

    const quotaCheck = this._checkDailyQuota();
    const qStatus = this.runner.getQueueStatus();
    const maxQueue = qStatus.maxQueueLength || this.config.maxQueueLength || 20;
    if (!quotaCheck.allowed || this.quotaPaused || qStatus.queueLength >= maxQueue) {
      const why = !quotaCheck.allowed
        ? quotaCheck.reason
        : this.quotaPaused
          ? `${TERMS.quotaPaused}（${this.quotaPauseReason}）`
          : `当前排队已满（上限 ${maxQueue} 条）`;
      await this._sendToOwner({
        text: `${from}报了一个${noun}（${bug.id}）：\n「${quoted}」\n${why}，先登记着，恢复后发 /report 查看。`,
      });
      return;
    }

    this._scheduleBugAnalysis(bug.id, { ownerSourceNote: `${from}：「${quoted}」` });
  }

  async _handleBugIntake(msg, rawInput) {
    if (this._isGroupMessage(msg) || (!this._isOwnerSender(msg.senderOpenId) && this._getOwnerOpenId())) {
      await this._handleGroupCodeRequest(msg, rawInput, { kind: 'bug' });
      return;
    }
    const repoPath = this.getEffectiveRepo(msg.chatId);

    const downloaded = await this._downloadIncomingAttachments(msg);
    const voiceOutcome = await this._resolveVoiceDownloadResult(msg, downloaded, null);
    if (voiceOutcome.handledFailure) return;

    const attachmentPaths = downloaded.paths;
    const skippedCount = downloaded.skippedCount;
    const combinedInput = [String(rawInput || '').trim(), voiceOutcome.transcript].filter(Boolean).join('\n');
    const text =
      combinedInput ||
      (attachmentPaths.length > 0 ? '（附件反馈，请结合附图/附件排查）' : '');

    if (!text) {
      await this._safeReply(msg, '请附上具体的问题描述、截图或日志附件，例如：`/bug 登录后列表接口返回 500`');
      return;
    }

    const { duplicate, bug } = this.store.addBug({
      sourceChatId: msg.chatId,
      sourceMessageId: msg.messageId,
      reporterId: msg.senderOpenId,
      rawText: text,
      imagePaths: attachmentPaths,
      repoPath,
    });

    if (duplicate) {
      await this._safeReply(
        msg,
        `检测到已有高度相似的问题：${bug.id}（当前状态：${getStatusLabel(bug.status)}，已归并第 ${bug.reportCount || 2} 次上报），未重复入队。`,
      );
      return;
    }

    void this._syncBugToBitable(bug.id);

    const attachmentNote =
      attachmentPaths.length > 0
        ? `（含 ${attachmentPaths.length} 个附件${skippedCount > 0 ? `，另有 ${skippedCount} 个超限/失败已跳过` : ''}）`
        : skippedCount > 0
          ? `（有 ${skippedCount} 个附件超限或下载失败已跳过）`
          : '';

    const qStatus = this.runner.getQueueStatus();
    const maxQueue = qStatus.maxQueueLength || this.config.maxQueueLength || 20;
    if (this.quotaPaused) {
      await this._safeReply(
        msg,
        `已记下 ${bug.id}${attachmentNote}。${TERMS.quotaPaused}（${this.quotaPauseReason}），发送 /resume 后会自动继续排查。`,
      );
      return;
    }
    if (qStatus.queueLength >= maxQueue) {
      await this._safeReply(
        msg,
        `已登记 ${bug.id}${attachmentNote}。当前排队已满（上限 ${maxQueue} 条），已归档待下一批次处理。`,
      );
      return;
    }

    const reactionPromise = this._addTypingReaction(msg.messageId);
    this._scheduleBugAnalysis(bug.id, {
      sourceMessageId: msg.messageId,
      reactionPromise,
    });
  }

  _scheduleBugAnalysis(bugId, { sourceMessageId = '', reactionPromise = null, ownerSourceNote = '' } = {}) {
    if (this.quotaPaused) return;
    if (this._analyzingIds.has(bugId)) return;

    const quotaCheck = this._checkDailyQuota();
    if (!quotaCheck.allowed) {
      this.quotaPaused = true;
      this.quotaPauseReason = quotaCheck.reason;
      const notifyChatId = this.getReportTargetChatId();
      if (notifyChatId) {
        void this.feishu.sendText(
          notifyChatId,
          `⚠️ 配额保护已触发：${quotaCheck.reason}。已暂停自动分析队列，确认恢复后请发送 /resume。`,
        );
      }
      return;
    }

    this._analyzingIds.add(bugId);

    void (async () => {
      try {
        const bug = this.store.getBug(bugId);
        if (!bug || !['queued', 'analyzing'].includes(bug.status)) return;

        this.store.updateBug(bugId, { status: 'analyzing' });
        void this._syncBugToBitable(bugId);

        const bugHarnessId = bug.harnessId || this.getActiveHarnessId(bug.sourceChatId);
        const activeModel = this.getActiveModel(bug.sourceChatId);
        const activeEffort = this.getActiveEffort(bug.sourceChatId);
        const enrichedBug = this._buildEnrichedBugForAnalysis(bug);
        const { plan, conversationId, usage, harnessId: usedHarnessId } = await this.runner.analyzeBug(
          enrichedBug,
          {
            harnessId: bugHarnessId,
            model: activeModel,
            effort: activeEffort,
            activeModel,
            activeEffort,
          },
        );
        this._recordUsage(usage);

        const routedToOwner = this._isGroupSourcedBug(bug);
        const updated = this.store.updateBug(bugId, {
          status: routedToOwner ? 'reported' : 'planned',
          plan,
          agyConversationId: conversationId,
          harnessId: usedHarnessId || bugHarnessId,
        });
        if (updated?.sourceChatId && !routedToOwner) {
          this.ledger.linkBugToChat(updated.sourceChatId, updated.id);
        }
        void this._syncBugToBitable(bugId);

        if (routedToOwner && updated) {
          const digestId = this.store.saveDigest?.([updated.id]) || '';
          const sent = await this._sendToOwner({
            card: buildDigestCard([updated], {
              slotLabel: updated.requestKind === 'change' ? '群里的修改需求' : '群里报来的问题',
              digestId,
              isGroup: false,
              sourceNote: ownerSourceNote || '来自群聊',
            }),
          });
          if (!sent) {
            this.store.updateBug(bugId, { status: 'planned' });
            this._ownerDigestRetryCount = 0;
            this._scheduleOwnerDigestRetry();
          }
        } else if (updated?.sourceChatId) {
          await this.feishu.sendText(
            updated.sourceChatId,
            this._getChatType(updated.sourceChatId) === 'group'
              ? `${updated.id} 已查出原因，方案已放进待汇总列表，等负责人确认。`
              : `${updated.id} 已查出原因：${plan.summary}\n风险：${plan.risk}｜预计涉及 ${plan.files.length} 个文件。\n已放进待汇总列表，等待定时推送（或随时发送 /report 立即查看）。`,
          );
        }
      } catch (err) {
        const errMsg = redactSensitive(err?.message || String(err));
        if (err?.code === 'QUEUE_FULL') {
          this.store.updateBug(bugId, { status: 'queued' });
          void this._syncBugToBitable(bugId);
          return;
        }
        if (isQuotaOrRateLimitError(errMsg)) {
          this.quotaPaused = true;
          this.quotaPauseReason = errMsg;
          this.logger.warn('检测到配额/限流错误，已自动暂停排队排查', { bugId, error: errMsg });
          this.store.updateBug(bugId, { status: 'queued' });
          void this._syncBugToBitable(bugId);
          const pausedBug = this.store.getBug(bugId);
          const pausedText = `⚠️ ${TERMS.quotaUsedUp}或触发限流（${errMsg}），已暂停自动排查并保留 ${bugId} 待处理；恢复后发送 /resume 即可继续。`;
          if (pausedBug && this._isGroupSourcedBug(pausedBug)) {
            await this._sendToOwner({ text: pausedText });
          } else {
            const notifyChatId = this.getReportTargetChatId(pausedBug?.sourceChatId);
            if (notifyChatId) {
              await this.feishu.sendText(notifyChatId, pausedText);
            }
          }
          return;
        }

        this.logger.error('Bug 排查失败', { bugId, error: errMsg });
        const failed = this.store.updateBug(bugId, {
          status: 'failed',
          fixResult: { error: `排查失败：${errMsg}`, finishedAt: new Date().toISOString() },
        });
        void this._syncBugToBitable(bugId);

        if (failed && this._isGroupSourcedBug(failed)) {
          await this._sendToOwner({ text: `${bugId} 排查失败：${errMsg}` });
        } else if (failed?.sourceChatId) {
          await this.feishu.sendText(failed.sourceChatId, `${bugId} 排查失败：${errMsg}`);
        }
      } finally {
        this._analyzingIds.delete(bugId);
        if (sourceMessageId && reactionPromise) {
          const reactionId = await reactionPromise.catch(() => '');
          if (reactionId) {
            await this._removeTypingReaction(sourceMessageId, reactionId);
          }
        }
      }
    })();
  }

  _needsRichMarkdownCard(text) {
    const str = String(text || '');
    if (str.length > CHAT_CARD_THRESHOLD) return true;
    // GFM pipe table
    if (/^\|.+\|\s*\r?\n\|[\s:|-]+\|/m.test(str)) return true;
    // Long fenced code block (>30 lines)
    const fenceRe = /```[^\r\n]*\r?\n([\s\S]*?)```/g;
    let m;
    while ((m = fenceRe.exec(str)) !== null) {
      if (m[1].split(/\r?\n/).length > 30) return true;
    }
    return false;
  }

  async _sendChatReply(
    chatId,
    replyText,
    { harnessLabel = HARNESS_LABELS.agy, replyMsg = null, compactHintElements = [], durationSec = 0 } = {},
  ) {
    const safeReply = redactSensitive(String(replyText || '').trim()) || `（${harnessLabel} 未返回文本内容）`;
    const canSendCard = typeof this.feishu.sendCard === 'function';
    const sendTextFn = async (text) => {
      const res = replyMsg ? await this._replyOrSendText(replyMsg, text) : await this.feishu.sendText(chatId, text);
      this._rememberBotMessageId(res);
      return res;
    };
    const sendCardFn = async (card) => {
      const res = replyMsg ? await this._replyOrSendCard(replyMsg, card) : await this.feishu.sendCard(chatId, card);
      this._rememberBotMessageId(res);
      return res;
    };

    const hasCompactHints = Array.isArray(compactHintElements) && compactHintElements.length > 0;
    if (!hasCompactHints && !this._needsRichMarkdownCard(safeReply)) {
      await sendTextFn(safeReply);
      return;
    }

    const titleSuffix = durationSec >= 45 ? `（耗时 ${durationSec} 秒）` : '';
    if (canSendCard) {
      try {
        const chunked = buildChunkedFeishuCards(safeReply, {
          title: `${harnessLabel} 回复${titleSuffix}`,
          template: 'blue',
          suffixElements: hasCompactHints ? compactHintElements : [],
        });
        for (const card of chunked.cards) {
          await sendCardFn(card);
        }
        return;
      } catch (err) {
        this.logger.warn('发送对话卡片失败，降级为分段纯文本回复', {
          chatId,
          error: redactSensitive(err?.message || String(err)),
        });
      }
    }

    const textChunks = splitTextNaturally(safeReply, CHAT_TEXT_CHUNK_CHARS);
    for (const chunk of textChunks) {
      await sendTextFn(chunk);
    }
  }

  async _deliverFinalChatOutcome(
    msg,
    run,
    finalReply,
    { harnessLabel = HARNESS_LABELS.agy, compactHintElements = [], durationSec = 0 } = {},
  ) {
    const safeReply =
      redactSensitive(String(finalReply || '').trim()) || `（${harnessLabel} 未返回文本内容）`;
    const hasCompactHints = Array.isArray(compactHintElements) && compactHintElements.length > 0;

    if (run?.streamingSession) {
      try {
        const finalRes = await run.streamingSession.finalize(safeReply, {
          suffixElements: hasCompactHints ? compactHintElements : [],
        });
        this._rememberBotMessageId(run.streamingSession.messageId || finalRes);
        return;
      } catch (err) {
        this.logger.warn('流式卡片终态落卡失败，降级为常规回复', {
          chatId: msg.chatId,
          error: redactSensitive(err?.message || String(err)),
        });
      }
    }

    const titleSuffix = durationSec >= 45 ? `（耗时 ${durationSec} 秒）` : '';
    if (run?.progressCardMessageId) {
      try {
        const chunked = buildChunkedFeishuCards(safeReply, {
          title: `${harnessLabel} 回复${titleSuffix}`,
          template: 'blue',
          suffixElements: hasCompactHints ? compactHintElements : [],
        });
        const [firstCard, ...restCards] = chunked.cards;
        const patched = await this._updateCardMessage(run.progressCardMessageId, firstCard);
        if (patched !== null && patched !== undefined) {
          for (const extraCard of restCards) {
            await this._replyOrSendCard(msg, extraCard);
          }
          return;
        }
      } catch (err) {
        this.logger.warn('原位更新慢任务回复卡片失败，降级为发送新消息', {
          chatId: msg.chatId,
          messageId: run.progressCardMessageId,
          error: redactSensitive(err?.message || String(err)),
        });
      }
    }

    await this._sendChatReply(msg.chatId, safeReply, {
      harnessLabel,
      replyMsg: msg,
      compactHintElements,
      durationSec,
    });
  }

  async runPortableChat({
    chatId,
    prompt,
    repoPath = undefined,
    imagePaths = [],
    allowEdits = undefined,
    harnessId = '',
    activeModel = undefined,
    activeEffort = undefined,
    model = undefined,
    effort = undefined,
    requesterOpenId = '',
    onDelta = null,
    isCancelled = null,
    isGroup = undefined,
    hasProgressCard = false,
    memoryKey = '',
    speaker = '',
    sourceMessageId = '',
    runId = '',
    promptSuffix = '',
    onRetry = null,
    strictReadonly = false,
    skipFeishuPromptHint = false,
  } = {}) {
    const effectiveChatId = String(chatId || 'default').trim();
    // 记忆按 memoryKey 存（群里每人 / 每个话题一份）；AI、模型、目录等设置仍按会话 chatId 读。
    const effectiveMemoryKey = String(memoryKey || effectiveChatId).trim();
    const epochAtStart = this._memoryEpoch(effectiveMemoryKey, String(requesterOpenId || '').trim());
    const cleanPrompt = String(prompt || '').trim() || '请结合附带图片或文件回答问题';
    const targetHarnessId = this._canonicalizeHarnessId(harnessId || this.getActiveHarnessId(effectiveChatId)) || this.defaultHarnessId;
    const effectiveRepo = repoPath !== undefined ? String(repoPath || '').trim() : this.getEffectiveRepo(effectiveChatId);
    const effectiveIsGroup =
      typeof isGroup === 'boolean' ? isGroup : this._getChatType(effectiveChatId) === 'group';
    const requester = String(requesterOpenId || '').trim();
    const requesterIsOwner = requester ? this._isOwnerSender(requester) : false;
    // 来自飞书真人的消息（带发言人或在群里）才做负责人校验；豆包、定时巡检等本机调用不受影响。
    const fromFeishuPerson = Boolean(requester) || effectiveIsGroup;
    const requestedAllowEdits =
      typeof allowEdits === 'boolean' ? allowEdits : this.getEffectiveChatAllowEdits(effectiveChatId);
    // 改文件只认负责人本人：非负责人的消息永远只读。
    const effectiveAllowEdits = fromFeishuPerson ? Boolean(requestedAllowEdits && requesterIsOwner) : requestedAllowEdits;
    // 路径边界：非负责人的消息永远加；负责人在群里只读时也加。
    const needsPathBoundary =
      fromFeishuPerson && (!requesterIsOwner || (effectiveIsGroup && !effectiveAllowEdits));
    const effectiveModel =
      String(activeModel ?? model ?? this.getActiveModel(effectiveChatId) ?? '').trim();
    const effectiveEffort =
      String(activeEffort ?? effort ?? this.getActiveEffort(effectiveChatId) ?? '').trim();

    const prepared = this.ledger.preparePrompt({
      chatId: effectiveMemoryKey,
      userText: cleanPrompt,
      targetHarnessId,
      targetModel: effectiveModel || undefined,
      targetEffort: effectiveEffort || undefined,
      cwd: effectiveRepo,
      discoveredModels: this._getDiscoveredModelsForHarness(targetHarnessId),
    });

    const customApiEntry = this.customStore?.getCustomHarness?.(targetHarnessId) || null;
    const isCustomApi = Boolean(
      customApiEntry &&
        customApiEntry.enabled !== false &&
        (customApiEntry.kind === 'openai-compatible' || customApiEntry.kind === 'anthropic-compatible'),
    );

    const applyGroupBoundary = (rawText) => {
      if (!needsPathBoundary) {
        return rawText;
      }
      return `${GROUP_READONLY_PATH_BOUNDARY_PREFIX}\n\n${rawText}`;
    };

    const invokeRunner = async (promptToSend, nativeSessionId) => {
      const guardedPrompt = promptSuffix
        ? `${applyGroupBoundary(promptToSend)}\n\n${promptSuffix}`
        : applyGroupBoundary(promptToSend);
      if (isCustomApi) {
        const apiKey = this.customStore.getApiKey(customApiEntry.id);
        const apiPrompt = `${FEISHU_ASSISTANT_CONTEXT_HINT}\n\n${guardedPrompt}`;
        const apiRes = await runApiHarnessTask({
          provider: customApiEntry,
          apiKey,
          prompt: apiPrompt,
          model: effectiveModel || customApiEntry.defaultModel,
          onStreamText: typeof onDelta === 'function' ? onDelta : null,
        });
        if (!apiRes.ok) {
          return {
            ok: false,
            quotaExhausted: Boolean(apiRes.quotaExhausted),
            authRequired: Boolean(apiRes.authRequired),
            error: apiRes.error || '自定义接口调用失败',
          };
        }
        return {
          ok: true,
          reply: apiRes.text,
          conversationId: '',
          usage: apiRes.usage || null,
          harnessId: targetHarnessId,
        };
      }
      return this.runner.chat({
        prompt: guardedPrompt,
        repoPath: effectiveRepo,
        conversationId: nativeSessionId || '',
        imagePaths,
        allowEdits: effectiveAllowEdits,
        isGroup: effectiveIsGroup,
        harnessId: targetHarnessId,
        activeModel: effectiveModel,
        activeEffort: effectiveEffort,
        model: effectiveModel,
        effort: effectiveEffort,
        chatId: effectiveChatId,
        sessionKey: effectiveMemoryKey,
        ...(runId ? { runId } : {}),
        requesterOpenId,
        strictReadonly: Boolean(strictReadonly),
        skipFeishuPromptHint: Boolean(skipFeishuPromptHint),
        hasProgressCard: Boolean(hasProgressCard),
        suppressStopCard: Boolean(hasProgressCard),
        ...(hasProgressCard ? { stopButtonDelayMs: 0 } : {}),
        ...(typeof onDelta === 'function' ? { onDelta } : {}),
      });
    };

    const buildQuotaOutcome = (errorMsg) => {
      const safeErr = redactSensitive(String(errorMsg || `${targetHarnessId} 额度已耗尽或触发限流`));
      this._markHarnessCooldown(targetHarnessId, safeErr, 60_000);
      const pendingPromptId = this.ledger.savePendingPrompt({
        chatId: effectiveChatId,
        userText: cleanPrompt,
        cwd: effectiveRepo,
        attachments: imagePaths,
        failedHarnessId: targetHarnessId,
        memoryKey: effectiveMemoryKey,
        requesterOpenId: requester,
        isGroup: effectiveIsGroup,
        sourceMessageId,
      });
      const readyAlternatives = this.getReadyHarnesses().filter(
        (h) => this._canonicalizeHarnessId(h.id) !== targetHarnessId,
      );
      return {
        ok: false,
        quotaExhausted: true,
        authRequired: false,
        harnessId: targetHarnessId,
        error: safeErr,
        pendingPromptId,
        readyAlternatives,
      };
    };

    let result;
    try {
      result = await invokeRunner(
        prepared.finalPrompt,
        prepared.useNativeResume ? prepared.nativeSessionId : '',
      );
    } catch (err) {
      if (isCancelled?.()) {
        throw err;
      }
      const errMsg = redactSensitive(err?.message || String(err));
      if (err?.quotaExhausted || isQuotaOrRateLimitError(errMsg)) {
        return buildQuotaOutcome(errMsg);
      }

      if (err?.authRequired) {
        this._markHarnessAuthRequired(targetHarnessId, errMsg);
      }

      if (prepared.useNativeResume && !err?.authRequired) {
        this.logger.warn('原生会话续接失败，正在使用对话记忆自动重建并重试一次', {
          chatId: effectiveChatId,
          harnessId: targetHarnessId,
          error: errMsg,
        });
        const fallbackPrep = this.ledger.buildFallbackPromptOnResumeFailure({
          chatId: effectiveMemoryKey,
          userText: cleanPrompt,
          targetHarnessId,
          cwd: effectiveRepo,
          failedSessionId: prepared.nativeSessionId,
          errorMessage: errMsg,
        });
        try {
          if (typeof onRetry === 'function') onRetry();
          result = await invokeRunner(fallbackPrep.finalPrompt, '');
        } catch (retryErr) {
          if (isCancelled?.()) {
            throw retryErr;
          }
          const retryMsg = redactSensitive(retryErr?.message || String(retryErr));
          if (retryErr?.quotaExhausted || isQuotaOrRateLimitError(retryMsg)) {
            return buildQuotaOutcome(retryMsg);
          }
          if (retryErr?.authRequired) {
            this._markHarnessAuthRequired(targetHarnessId, retryMsg);
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }

    if (isCancelled?.()) {
      return {
        ok: false,
        cancelled: true,
        quotaExhausted: false,
        authRequired: false,
        harnessId: targetHarnessId,
      };
    }

    if (result?.quotaExhausted) {
      return buildQuotaOutcome(result.error || `${targetHarnessId} 额度已耗尽或触发限流`);
    }

    if (result?.authRequired) {
      const safeAuthErr = redactSensitive(result.error || `${targetHarnessId} 未登录或认证失效`);
      this._markHarnessAuthRequired(targetHarnessId, safeAuthErr);
      return {
        ok: false,
        quotaExhausted: false,
        authRequired: true,
        harnessId: targetHarnessId,
        error: safeAuthErr,
      };
    }

    this._recordUsage(result.usage);
    const nextConversationId = result.conversationId || (prepared.useNativeResume ? prepared.nativeSessionId : '');
    const clearedMeanwhile = this._memoryEpoch(effectiveMemoryKey, String(requesterOpenId || '').trim()) !== epochAtStart;
    if (clearedMeanwhile) {
      this.logger.info('这一轮跑的时候对方清空了记忆，结果不写回记忆', { chatId: effectiveChatId });
    }
    if (!clearedMeanwhile) this.ledger.recordTurn(effectiveMemoryKey, {
      userText: cleanPrompt,
      assistantText: result.reply,
      harnessId: targetHarnessId,
      nativeSessionId: nextConversationId,
      cwd: effectiveRepo,
      attachments: imagePaths,
      speaker,
      speakerId: String(requesterOpenId || '').trim(),
      messageId: sourceMessageId,
    });
    // 原生会话号属于记忆：群里每人各一份时不写进群级会话设置，只同步群里当前用的 AI。
    if (!clearedMeanwhile) this.store.setChatSession(
      effectiveChatId,
      effectiveMemoryKey === effectiveChatId
        ? { conversationId: nextConversationId, harnessId: targetHarnessId }
        : { harnessId: targetHarnessId },
    );

    return {
      ok: true,
      quotaExhausted: false,
      authRequired: false,
      harnessId: targetHarnessId,
      reply: result.reply,
      conversationId: nextConversationId,
      handoffInjected: prepared.handoffInjected,
      inheritedTurnsCount: prepared.inheritedTurnsCount,
      usage: result.usage,
    };
  }

  async _handleDirectAsk(msg, promptText, { repoHintSuffix = false } = {}) {
    const prompt = String(promptText || '').trim();
    const hasIncomingMedia =
      msg.msgType === 'audio' ||
      msg.msgType === 'merge_forward' ||
      (Array.isArray(msg.attachments) && msg.attachments.length > 0) ||
      (Array.isArray(msg.imageKeys) && msg.imageKeys.length > 0);
    if (!prompt && !hasIncomingMedia) {
      await this._safeReply(msg, '请直接发送想问的内容或图片，例如：`帮我解释一下这个报错`');
      return;
    }

    const quotaCheck = this._checkDailyQuota();
    if (!quotaCheck.allowed) {
      await this._safeReply(msg, `⚠️ ${quotaCheck.reason}，暂时无法继续调用电脑上的 AI。`);
      return;
    }

    const activeHarnessId = this.getActiveHarnessId(msg.chatId);
    const harnessLabel = this._getHarnessDisplayLabel(activeHarnessId);
    const memoryKey = this._memoryKeyFor(msg);

    const activeCooldown = this._getHarnessCooldown(activeHarnessId);
    if (activeCooldown) {
      const readyAlternatives = this.getReadyHarnesses().filter(
        (h) => this._canonicalizeHarnessId(h.id) !== activeHarnessId,
      );
      const pendingPromptId = this.ledger.savePendingPrompt({
        chatId: msg.chatId,
        userText: prompt || '请结合附带图片或文件回答问题',
        cwd: this.getEffectiveRepo(msg.chatId),
        attachments: [],
        failedHarnessId: activeHarnessId,
        memoryKey,
        requesterOpenId: msg.senderOpenId || '',
        isGroup: this._isGroupMessage(msg),
        sourceMessageId: msg.messageId || '',
      });
      if (readyAlternatives.length > 0) {
        await this._replyOrSendCard(
          msg,
          buildQuotaFallbackCard({
            failedHarnessId: activeHarnessId,
            errorSummary: `${harnessLabel} 刚刚触发限流冷却（剩余 ${activeCooldown.remainingSec} 秒）：${this._hidesInternals(msg) ? this._scrubForColleagues(activeCooldown.reason) : activeCooldown.reason}`,
            readyAlternatives,
            pendingPromptId,
          }),
        );
      } else {
        await this._safeReply(
          msg,
          `${harnessLabel} 刚刚触发上游接口限流，正在冷却中（还剩 ${activeCooldown.remainingSec} 秒），请稍后再试或发「换AI」切换其他模型。`,
        );
      }
      return;
    }

    const laneOutcome = await this._runInMemoryLane(
      memoryKey,
      {
        chatId: msg.chatId,
        senderOpenId: msg.senderOpenId || '',
        messageId: msg.messageId || '',
        onQueued: (ahead) =>
          this._safeReply(msg, `排队中：前面还有 ${ahead} 条在处理，轮到这条会自动开始。`),
      },
      () => this._runDirectAskTask(msg, prompt, { repoHintSuffix, hasIncomingMedia, memoryKey }),
    );
    if (laneOutcome?.rejected === 'full') {
      await this._safeReply(msg, `前面已经排了 ${MAX_MEMORY_LANE_WAITERS} 条，等它们处理完再发吧。`);
    }
  }

  /** 是否允许这条消息改文件：只有负责人本人，且这个会话开了改文件。 */
  _resolveAllowEditsFor(chatId, requesterOpenId) {
    return Boolean(this.getEffectiveChatAllowEdits(chatId) && this._isOwnerSender(requesterOpenId));
  }

  _isBotMessageId(messageId) {
    const id = String(messageId || '').trim();
    if (!id) return false;
    return this._botSentMessageIds.has(id) || Boolean(this.feishu?.isBotMessageId?.(id));
  }

  /**
   * 读出消息里带的飞书内容：合并转发的聊天记录、被引用的那条消息、消息里的飞书文档链接。
   * 返回 { section, hints, readAnything }：section 拼进提示词，hints 告诉对方读不到的原因。
   */
  async _collectLinkedContext(msg, promptText) {
    const request =
      typeof this.feishu?.openApiRequest === 'function' ? (opts) => this.feishu.openApiRequest(opts) : null;
    const sections = [];
    const hints = [];
    if (!request) return { section: '', hints, readAnything: false };

    try {
      if (msg.msgType === 'merge_forward' && msg.messageId) {
        const mf = await readMergeForwardMessage(request, msg.messageId);
        if (mf.ok) {
          sections.push(`以下是用户转发的聊天记录（共 ${mf.messageCount} 条）：\n${mf.transcript}`);
        } else if (mf.hint) {
          hints.push(mf.hint);
        }
      }

      let quotedText = '';
      const parentId = String(msg.parentId || '').trim();
      const parentAlreadyInMemory = parentId ? Boolean(this.ledger?.getMemoryKeyForMessage?.(parentId)) : false;
      if (parentId && msg.msgType !== 'merge_forward' && !this._isBotMessageId(parentId) && !parentAlreadyInMemory) {
        const quoted = await readQuotedMessage(request, parentId);
        if (quoted.ok && quoted.msgType === 'merge_forward') {
          const mf = await readMergeForwardMessage(request, parentId);
          if (mf.ok) {
            sections.push(`以下是用户引用的那段转发聊天记录（共 ${mf.messageCount} 条）：\n${mf.transcript}`);
          } else if (mf.hint) {
            hints.push(mf.hint);
          }
        } else if (quoted.ok && quoted.text) {
          quotedText = quoted.text;
          sections.push(`用户引用的那条消息：\n${quoted.text.slice(0, 3000)}`);
        } else if (!quoted.ok && (quoted.reason === 'no_access' || quoted.reason === 'no_scope')) {
          // 飞书只让机器人读群里 @ 它的消息，读不到被引用的那条（含合并转发）。
          hints.push(
            this._isGroupMessage(msg)
              ? '你引用的那条消息我读不到（飞书不让机器人读群里别的消息），要我看的话私聊转发给我。'
              : '你引用的那条消息我读不到，可以直接把内容转发给我。',
          );
        }
      }

      const docSource = [promptText, quotedText].filter(Boolean).join('\n');
      if (extractFeishuDocLinks(docSource).length > 0) {
        const docs = await readLinkedFeishuDocs(request, docSource);
        if (docs.promptSection) sections.push(docs.promptSection);
        for (const h of docs.hints) {
          if (!hints.includes(h)) hints.push(h);
        }
      }
    } catch (err) {
      this.logger.warn('读取消息里的飞书内容失败（继续回答文字部分）', {
        chatId: msg.chatId,
        error: redactSensitive(err?.message || String(err)),
      });
    }
    return { section: sections.join('\n\n'), hints, readAnything: sections.length > 0 };
  }

  async _runDirectAskTask(msg, initialPrompt, { repoHintSuffix = false, hasIncomingMedia = false, memoryKey = '' } = {}) {
    let prompt = String(initialPrompt || '').trim();
    const allowEdits = this._resolveAllowEditsFor(msg.chatId, msg.senderOpenId);
    const activeHarnessId = this.getActiveHarnessId(msg.chatId);
    const activeModel = this.getActiveModel(msg.chatId);
    const activeEffort = this.getActiveEffort(msg.chatId);
    const harnessLabel = this._getHarnessDisplayLabel(activeHarnessId);
    const run = this._beginActiveRun(msg, {
      memoryKey,
      harnessId: activeHarnessId,
      harnessLabel,
      activeModel,
      activeEffort,
      suppressWatchdogStopCard: true,
      stageText: allowEdits
        ? `电脑上的 **${harnessLabel}**（${PERMISSION_LABELS.edits}）正在处理，完成后会直接把回答显示在这张卡片里。`
        : `电脑上的 **${harnessLabel}** 正在思考，完成后会直接把回答显示在这张卡片里。`,
    });

    try {
      let attachmentPaths = [];
      let skippedCount = 0;
      let voiceHint = '';
      let archivePromptSection = '';
      let archiveSummaryHint = '';
      if (hasIncomingMedia) {
        try {
          const downloaded = await this._downloadIncomingAttachments(msg);
          attachmentPaths = downloaded.paths;
          skippedCount = downloaded.skippedCount;
          archivePromptSection = downloaded.archivePromptSection || '';
          archiveSummaryHint = downloaded.archiveSummaryHint || '';

          const voiceOutcome = await this._resolveVoiceDownloadResult(msg, downloaded, run);
          if (voiceOutcome.handledFailure) return;
          voiceHint = voiceOutcome.displayHint;
          if (voiceOutcome.transcript) {
            prompt = prompt ? `${prompt}\n${voiceOutcome.transcript}` : voiceOutcome.transcript;
          }
        } catch (attErr) {
          this.logger.warn('下载对话图片/附件失败（继续处理文本）', {
            chatId: msg.chatId,
            messageId: msg.messageId,
            error: redactSensitive(attErr?.message || String(attErr)),
          });
        }
      }

      if (run.cancelled) return;

      const linked = await this._collectLinkedContext(msg, prompt);
      if (run.cancelled) return;
      const linkHints = linked.hints;
      const promptWithoutLinks = prompt.replace(/https?:\/\/\S+/g, '').trim();
      if (!linked.readAnything && linkHints.length > 0 && !promptWithoutLinks && attachmentPaths.length === 0) {
        // 只发了读不到的链接：直接告诉对方怎么开权限，不白跑一次 AI。
        await this._settleProgressCard(run);
        const notice = linkHints.join('\n');
        if (run.progressCardMessageId) {
          await this._updateCardMessage(
            run.progressCardMessageId,
            buildChatReplyCard(notice, { title: '暂时读不到', template: 'orange' }),
          ).catch(() => this._safeReply(msg, notice));
        } else {
          await this._safeReply(msg, notice);
        }
        return;
      }
      if (!prompt && msg.msgType === 'merge_forward' && linked.readAnything) {
        prompt = MERGE_FORWARD_DEFAULT_PROMPT;
      }

      if (!prompt && attachmentPaths.length === 0 && !archivePromptSection && !linked.readAnything) {
        await this._settleProgressCard(run);
        const notice =
          skippedCount > 0
            ? '附带的图片/文件未能成功下载，请重新发送或补充文字说明。'
            : '请直接发送想问的内容或图片，例如：`帮我解释一下这个报错`';
        if (run.progressCardMessageId) {
          await this._updateCardMessage(
            run.progressCardMessageId,
            buildChatReplyCard(notice, { title: '提示', template: 'orange' }),
          ).catch(() => this._safeReply(msg, notice));
        } else {
          await this._safeReply(msg, notice);
        }
        return;
      }

      const effectivePrompt = [prompt || '请结合附带图片或文件回答问题', archivePromptSection, linked.section]
        .filter(Boolean)
        .join('\n\n');

      const isGroupChat = this._isGroupMessage(msg);
      // 同事的消息（群里 @、同事私聊）先单独分类：报故障 / 要改代码就转负责人，普通问题照常回答。负责人本人的消息不分类。
      const classifyForOwner =
        !this._isOwnerSender(msg.senderOpenId) && (isGroupChat || (Boolean(msg.senderOpenId) && Boolean(this._getOwnerOpenId())));
      if (classifyForOwner) {
        const classification = await this._classifyColleagueMessage(msg, {
          text: effectivePrompt,
          hasAttachments: attachmentPaths.length > 0,
          harnessId: activeHarnessId,
          activeModel,
          activeEffort,
        });
        if (run.cancelled) return;
        if (classification.category === 'bug' || classification.category === 'change') {
          await this._settleProgressCard(run);
          const ack = async (text) => {
            if (run.progressCardMessageId) {
              const patched = await this._updateCardMessage(
                run.progressCardMessageId,
                buildChatReplyCard(text, { title: '已转给负责人', template: 'blue' }),
              ).catch(() => null);
              if (patched) return patched;
            }
            return this._safeReply(msg, text);
          };
          await this._handleGroupCodeRequest(msg, String(prompt || initialPrompt || '').trim(), {
            kind: classification.category,
            ack,
            attachmentPaths,
            // 引用消息、文档正文只给排查用，不写进会同步到多维表格的 BUG 原文。
            extraContext: linked.section ? linked.section.slice(0, 2000) : '',
          });
          return;
        }
      }
      const canUseCardKitStreaming = Boolean(this.feishu?.client && this.config?.enableCardKitStreaming !== false);
      const onDelta = canUseCardKitStreaming
        ? (chunk) => {
            try {
              if (run.cancelled || run.finished || !chunk) return;
              let textChunk = typeof chunk === 'string' ? chunk : String(chunk ?? '');
              if (!textChunk.trim() || isRawHarnessJsonEnvelope(textChunk)) {
                return;
              }
              if (!run.streamingSession && !run.progressCardMessageId) {
                if (run.timer) {
                  clearTimeout(run.timer);
                  run.timer = null;
                }
                try {
                  run.streamingSession = this.createStreamingSession({
                    client: this.feishu.client,
                    chatId: msg.chatId,
                    replyToMessageId: msg.messageId || '',
                    replyInThread: this._isGroupMessage(msg),
                    title: `${harnessLabel} 回复`,
                    template: 'blue',
                    logger: this.logger,
                  });
                } catch {
                  run.streamingSession = null;
                }
              }
              if (run.streamingSession) {
                const streamFn =
                  typeof run.streamingSession.appendDelta === 'function'
                    ? run.streamingSession.appendDelta.bind(run.streamingSession)
                    : typeof run.streamingSession.pushDelta === 'function'
                      ? run.streamingSession.pushDelta.bind(run.streamingSession)
                      : null;
                if (streamFn) {
                  streamFn(textChunk);
                }
              }
            } catch (streamErr) {
              this.logger.warn('流式增量渲染跳过异常片段（不影响最终回答）', {
                chatId: msg.chatId,
                error: redactSensitive(streamErr?.message || String(streamErr)),
              });
            }
          }
        : null;

      const outcome = await this.runPortableChat({
        chatId: msg.chatId,
        memoryKey,
        prompt: effectivePrompt,
        repoPath: this.getEffectiveRepo(msg.chatId),
        imagePaths: attachmentPaths,
        allowEdits,
        harnessId: activeHarnessId,
        activeModel,
        activeEffort,
        requesterOpenId: msg.senderOpenId || '',
        speaker: this._speakerLabelFor(msg),
        sourceMessageId: msg.messageId || '',
        runId: run.runId,
        isGroup: this._isGroupMessage(msg),
        hasProgressCard: true,
        onDelta,
        isCancelled: () => run.cancelled,
      });

      if (run.cancelled) {
        if (run.streamingSession) {
          await run.streamingSession.abort('已停止本次回答。').catch(() => {});
        }
        return;
      }

      await this._settleProgressCard(run);

      if (outcome.quotaExhausted) {
        const quotaCard = buildQuotaFallbackCard({
          failedHarnessId: outcome.harnessId,
          errorSummary: this._hidesInternals(msg) ? this._scrubForColleagues(outcome.error) : outcome.error,
          readyAlternatives: outcome.readyAlternatives,
          pendingPromptId: outcome.pendingPromptId,
        });
        if (run.progressCardMessageId) {
          const patched = await this._updateCardMessage(
            run.progressCardMessageId,
            quotaCard,
          ).catch(() => null);
          if (!patched) {
            await this._replyOrSendCard(msg, quotaCard);
          }
        } else {
          await this._replyOrSendCard(msg, quotaCard);
        }
        return;
      }

      if (outcome.authRequired) {
        const hint = getHarnessMeta(outcome.harnessId).loginHint;
        const authErr = this._hidesInternals(msg) ? this._scrubForColleagues(outcome.error) : outcome.error;
        const authMsg = `${harnessLabel} 需要重新登录：${authErr}\n建议：${hint}，或发「设置」换用其他可用的 AI。`;
        if (run.progressCardMessageId) {
          const patched = await this._updateCardMessage(
            run.progressCardMessageId,
            buildChatReplyCard(authMsg, { title: `${harnessLabel} 需要登录`, template: 'orange' }),
          ).catch(() => null);
          if (!patched) {
            await this._replyOrSendText(msg, authMsg);
          }
        } else {
          await this._replyOrSendText(msg, authMsg);
        }
        return;
      }

      const prefixHints = [voiceHint, archiveSummaryHint, ...linkHints.map((h) => `提示：${h}`)]
        .filter(Boolean)
        .join('\n');
      const replyCore = prefixHints
        ? `${prefixHints}\n\n${String(outcome.reply || '').trim()}`
        : String(outcome.reply || '').trim();
      const replyWithHint = repoHintSuffix
        ? `${replyCore}\n\n> 提示：当前还没指定代码目录。如需让助手直接看代码定位原因并给出修改方案，可发送 \`/repo <文件夹路径>\` 指定目录。`
        : replyCore;

      let compactHintElements = [];
      try {
        const budgetCheck = this.workspacePlugin?.hooks?.onBeforePrompt?.({
          chatId: msg.chatId,
          userText: '',
          harnessId: activeHarnessId,
          modelId: activeModel,
        });
        if (Array.isArray(budgetCheck?.compactHintElements) && budgetCheck.compactHintElements.length > 0) {
          compactHintElements = budgetCheck.compactHintElements;
        }
      } catch {
        // non-fatal budget hint
      }

      const durationSec = Math.round(Math.max(0, Date.now() - run.startedAt) / 1000);
      await this._deliverFinalChatOutcome(msg, run, replyWithHint, {
        harnessLabel,
        compactHintElements,
        durationSec,
      });
    } catch (err) {
      if (run.cancelled) {
        if (run.streamingSession) {
          await run.streamingSession.abort('已停止本次回答。').catch(() => {});
        }
        return;
      }
      const safeErr = redactSensitive(err?.message || String(err));
      this.logger.error('飞书直接对话失败', { chatId: msg.chatId, harnessId: activeHarnessId, error: safeErr });
      await this._settleProgressCard(run);
      const errText = `${harnessLabel} 调用失败：${this._hidesInternals(msg) ? this._scrubForColleagues(safeErr) : safeErr}`;
      if (run.streamingSession) {
        await run.streamingSession.finalize(errText).catch(() => this._replyOrSendText(msg, errText));
      } else if (run.progressCardMessageId) {
        const patched = await this._updateCardMessage(
          run.progressCardMessageId,
          buildChatReplyCard(errText, { title: `${harnessLabel} 调用失败`, template: 'red' }),
        ).catch(() => null);
        if (!patched) {
          await this._replyOrSendText(msg, errText);
        }
      } else {
        await this._replyOrSendText(msg, errText);
      }
    } finally {
      await this._finishActiveRun(run);
    }
  }

  async _executeSwitchAndRetry({ chatId, targetHarnessId, pending }) {
    const harnessLabel = this._getHarnessDisplayLabel(targetHarnessId);
    const memoryKey = String(pending?.memoryKey || chatId).trim();
    const laneOutcome = await this._runInMemoryLane(
      memoryKey,
      { chatId, senderOpenId: pending?.requesterOpenId || '' },
      () => this._executeSwitchAndRetryTask({ chatId, targetHarnessId, pending, memoryKey, harnessLabel }),
    );
    if (laneOutcome?.rejected === 'full') {
      await this.feishu.sendText(chatId, `前面已经排了 ${MAX_MEMORY_LANE_WAITERS} 条，等它们处理完再重试吧。`);
    }
  }

  async _executeSwitchAndRetryTask({ chatId, targetHarnessId, pending, memoryKey, harnessLabel }) {
    const requesterOpenId = String(pending?.requesterOpenId || '').trim();
    const pendingIsGroup = pending?.isGroup === true || this._getChatType(chatId) === 'group';
    // 群里和同事私聊的报错都要清洗：提示词里带了安全边界，个别命令行会把它回显进报错。
    const hideInternals = pendingIsGroup || !this._isOwnerSender(requesterOpenId);
    try {
      // 这条在第一次回答之前已经分过类（是普通问题才会走到回答、才会留下待重跑的记录），这里直接换 AI 回答。
      const outcome = await this.runPortableChat({
        chatId,
        memoryKey,
        prompt: pending.userText,
        repoPath: pending.cwd || this.getEffectiveRepo(chatId),
        imagePaths: pending.attachments || [],
        allowEdits: this.getEffectiveChatAllowEdits(chatId),
        harnessId: targetHarnessId,
        requesterOpenId,
        ...(typeof pending?.isGroup === 'boolean' ? { isGroup: pending.isGroup } : {}),
        sourceMessageId: pending?.sourceMessageId || '',
      });

      if (outcome.quotaExhausted) {
        await this.feishu.sendCard(
          chatId,
          buildQuotaFallbackCard({
            failedHarnessId: outcome.harnessId,
            errorSummary: hideInternals ? this._scrubForColleagues(outcome.error) : outcome.error,
            readyAlternatives: outcome.readyAlternatives,
            pendingPromptId: outcome.pendingPromptId,
          }),
        );
        return;
      }

      if (outcome.authRequired) {
        await this.feishu.sendText(
          chatId,
          `${harnessLabel} 未登录或认证失效：${hideInternals ? this._scrubForColleagues(outcome.error) : outcome.error}`,
        );
        return;
      }

      await this._sendChatReply(chatId, outcome.reply, { harnessLabel });
    } catch (err) {
      const safeErr = redactSensitive(err?.message || String(err));
      this.logger.error('切换 AI 后异步重跑失败', { chatId, targetHarnessId, error: safeErr });
      const shownErr = hideInternals ? this._scrubForColleagues(safeErr) : safeErr;
      await this.feishu.sendText(chatId, `切换到 ${harnessLabel} 重跑失败：${shownErr}`);
    }
  }

  /** 会话类型：内存和落盘都没有时，调飞书「获取群信息」接口确认一次并记下。拿不到返回空。 */
  async _ensureChatType(chatId) {
    const cid = String(chatId || '').trim();
    if (!cid) return '';
    const known = this._getChatType(cid);
    if (known) return known;
    if (typeof this.feishu?.openApiRequest !== 'function') return '';
    try {
      const res = await this.feishu.openApiRequest({ method: 'GET', url: `/open-apis/im/v1/chats/${encodeURIComponent(cid)}` });
      if (Number(res?.code ?? -1) === 0 && res?.data) {
        const mode = String(res.data.chat_mode || '').trim();
        const type = mode === 'p2p' ? 'p2p' : 'group';
        this._rememberChatType(cid, type);
        return type;
      }
    } catch {
      // 查不到就按不确定处理
    }
    return '';
  }

  /**
   * 发带内部信息的卡片（方案、审批按钮、修复结果）：只发给确认是私聊的会话；
   * 是群或拿不准时一律私发负责人，群里最多只说一句不含细节的话。负责人还没绑定时才退回发群级版本。
   */
  async _sendInternalCard(targetChatId, buildCard, { groupNotice = '' } = {}) {
    const cid = String(targetChatId || '').trim();
    const type = cid ? await this._ensureChatType(cid) : '';
    // 只有「负责人本人的私聊」才直接发；同事的私聊（开了「同事私聊也可用」时）和群一样，改按负责人 open_id 私发。
    const ownerChatId = String(this.store?.getOwnerP2pChatId?.() || '').trim();
    if (cid && type === 'p2p' && cid === ownerChatId) {
      const res = await this.feishu.sendCard(cid, buildCard(false));
      this._rememberBotMessageId(res);
      return { delivered: 'chat', res };
    }
    const sent = await this._sendToOwner({ card: buildCard(false) });
    if (sent) {
      if (cid && type === 'group' && groupNotice) {
        await this.feishu.sendText(cid, groupNotice).catch(() => null);
      }
      return { delivered: 'owner', res: sent };
    }
    if (!this._getOwnerOpenId() && cid) {
      const res = await this.feishu.sendCard(cid, buildCard(true));
      this._rememberBotMessageId(res);
      return { delivered: 'chat_group_safe', res };
    }
    return { delivered: '' };
  }

  async pushDigestReport({ chatId = '', manual = false, slotLabel = '' } = {}) {
    const plannedBugs = this.store.listBugs({ status: 'planned' });
    const targetChatId = this.getReportTargetChatId(chatId);
    const groupNotice = '有新的修改方案，已私发给负责人确认。';

    if (plannedBugs.length === 0) {
      if (manual && (targetChatId || this._getOwnerOpenId())) {
        const reportedBugs = this.store.listBugs({ status: 'reported' });
        if (reportedBugs.length > 0) {
          const digestId = this.store.saveDigest?.(reportedBugs.map((b) => b.id)) || '';
          const out = await this._sendInternalCard(
            targetChatId,
            (isGroup) => buildDigestCard(reportedBugs, { slotLabel: slotLabel || '待审批重发', digestId, isGroup }),
            { groupNotice: '待确认的修改方案已私发给负责人。' },
          );
          return { pushed: Boolean(out.delivered), count: reportedBugs.length, delivered: out.delivered };
        }
        if (targetChatId) await this.feishu.sendText(targetChatId, '当前没有待审批的新方案。');
      }
      return { pushed: false, count: 0 };
    }

    if (!targetChatId && !this._getOwnerOpenId()) {
      this.logger.warn('有待汇总 Bug 但未找到目标会话 chat_id，请在飞书发送 /bind 或在 .env 配置 REPORT_CHAT_ID');
      return { pushed: false, count: plannedBugs.length };
    }

    const digestIdsBefore = plannedBugs.map((b) => b.id);
    const digestId = this.store.saveDigest?.(digestIdsBefore) || '';
    const out = await this._sendInternalCard(
      targetChatId,
      (isGroup) =>
        buildDigestCard(
          plannedBugs.map((b) => ({ ...b, status: 'reported' })),
          { slotLabel, digestId, isGroup },
        ),
      { groupNotice },
    );
    if (!out.delivered) {
      this.logger.warn('汇总方案没能私发给负责人，保留待下次推送', { count: plannedBugs.length });
      this._scheduleOwnerDigestRetry();
      return { pushed: false, count: plannedBugs.length };
    }
    this._ownerDigestRetryCount = 0;
    for (const bug of plannedBugs) {
      this.store.updateBug(bug.id, { status: 'reported' });
      void this._syncBugToBitable(bug.id);
    }
    this.logger.info('已推送 Bug 汇总审批卡片', { delivered: out.delivered, count: plannedBugs.length });
    return { pushed: true, count: plannedBugs.length, delivered: out.delivered };
  }

  _dispatchAsyncCardAction(act, { pendingToast = '正在处理操作…', handler }) {
    setImmediate(() => {
      void (async () => {
        try {
          const res = await handler(act);
          if (res?.card?.data && act?.messageId) {
            await this._updateCardMessage(act.messageId, res.card.data).catch((patchErr) => {
              this.logger.warn('异步卡片动作原位刷新失败', {
                action: act?.value?.action,
                messageId: act.messageId,
                error: redactSensitive(patchErr?.message || String(patchErr)),
              });
            });
          } else if (res?.card?.data && (act?.chatId || act?.value?.chatId)) {
            await this.feishu.sendCard(act.chatId || act.value.chatId, res.card.data).catch(() => {});
          }
        } catch (err) {
          this.logger.error('异步卡片动作执行失败', {
            action: act?.value?.action,
            error: redactSensitive(err?.message || String(err)),
          });
        }
      })();
    });
    return {
      toast: { type: 'info', content: pendingToast },
    };
  }

  _normalizeCardAction(rawAct) {
    const act = rawAct && typeof rawAct === 'object' ? rawAct : {};
    const baseValue =
      act.value && typeof act.value === 'object' && !Array.isArray(act.value) ? { ...act.value } : {};
    const rawOptionCandidate =
      (typeof act.option === 'string' && act.option.trim()) ||
      (typeof act.action?.option === 'string' && act.action.option.trim()) ||
      (Array.isArray(act.options) && typeof act.options[0] === 'string' && act.options[0].trim()) ||
      (Array.isArray(act.action?.options) && typeof act.action.options[0] === 'string' && act.action.options[0].trim()) ||
      (typeof baseValue.option === 'string' && baseValue.option.trim()) ||
      (typeof baseValue.selectedOption === 'string' && baseValue.selectedOption.trim()) ||
      '';
    const controlName = String(act.name || act.action?.name || baseValue.name || '').trim().toLowerCase();
    const isSelectStatic =
      String(act.tag || act.action?.tag || '').trim().toLowerCase() === 'select_static' ||
      Boolean(rawOptionCandidate);

    let selectedOption = rawOptionCandidate;
    if (selectedOption.startsWith('{') && selectedOption.endsWith('}')) {
      try {
        const parsedOpt = JSON.parse(selectedOption);
        if (parsedOpt && typeof parsedOpt === 'object' && !Array.isArray(parsedOpt)) {
          Object.assign(baseValue, parsedOpt);
          selectedOption = String(
            parsedOpt.option ||
              parsedOpt.value ||
              parsedOpt.harnessId ||
              parsedOpt.model ||
              parsedOpt.effort ||
              parsedOpt.repoId ||
              parsedOpt.sessionRef ||
              parsedOpt.target ||
              parsedOpt.accessMode ||
              '',
          ).trim();
        }
      } catch {
        // treat as plain option string
      }
    }

    let action = String(baseValue.action || '').trim();
    if (!action && selectedOption) {
      const prefixMatch = /^([a-zA-Z0-9_-]+):(.*)$/.exec(selectedOption);
      if (prefixMatch) {
        const prefix = prefixMatch[1].toLowerCase();
        const rest = prefixMatch[2].trim();
        if (['harness', 'ai', 'switch_harness'].includes(prefix)) {
          action = 'switch_harness';
          selectedOption = rest;
        } else if (['model', 'switch_model'].includes(prefix)) {
          action = 'switch_model';
          selectedOption = rest;
        } else if (['effort', 'switch_effort'].includes(prefix)) {
          action = 'switch_effort';
          selectedOption = rest;
        } else if (['repo', 'switch_repo'].includes(prefix)) {
          action = 'switch_repo';
          selectedOption = rest;
        } else if (['session', 'resume_native_session', 'switch_session'].includes(prefix)) {
          action = 'resume_native_session';
          selectedOption = rest;
        } else if (['perm', 'permission', 'edits', 'toggle_edits'].includes(prefix)) {
          action = 'toggle_edits';
          selectedOption = rest;
        } else if (['mode', 'toggle_mode'].includes(prefix)) {
          action = 'toggle_mode';
          selectedOption = rest;
        } else if (['access', 'access_mode', 'set_access_mode'].includes(prefix)) {
          action = 'set_access_mode';
          selectedOption = rest;
        }
      }
    }

    if (!action && controlName) {
      const nameActionMap = {
        select_harness: 'switch_harness',
        harness_select: 'switch_harness',
        switch_harness: 'switch_harness',
        select_ai: 'switch_harness',
        select_model: 'switch_model',
        model_select: 'switch_model',
        switch_model: 'switch_model',
        select_effort: 'switch_effort',
        effort_select: 'switch_effort',
        switch_effort: 'switch_effort',
        select_repo: 'switch_repo',
        repo_select: 'switch_repo',
        switch_repo: 'switch_repo',
        select_session: 'resume_native_session',
        session_select: 'resume_native_session',
        switch_session: 'resume_native_session',
        resume_native_session: 'resume_native_session',
        select_permission: 'toggle_edits',
        permission_select: 'toggle_edits',
        switch_permission: 'toggle_edits',
        toggle_edits: 'toggle_edits',
        select_mode: 'toggle_mode',
        mode_select: 'toggle_mode',
        toggle_mode: 'toggle_mode',
        select_access_mode: 'set_access_mode',
        access_mode_select: 'set_access_mode',
        set_access_mode: 'set_access_mode',
      };
      action = nameActionMap[controlName] || '';
    }

    // Normalize select_static alias action names & fill value field from selectedOption
    const actionAliasMap = {
      select_harness: 'switch_harness',
      select_ai: 'switch_harness',
      select_model: 'switch_model',
      select_effort: 'switch_effort',
      select_repo: 'switch_repo',
      select_session: 'resume_native_session',
      switch_session: 'resume_native_session',
      select_permission: 'toggle_edits',
      switch_permission: 'toggle_edits',
      set_permission: 'toggle_edits',
      select_mode: 'toggle_mode',
      switch_mode: 'toggle_mode',
      select_access_mode: 'set_access_mode',
      switch_access_mode: 'set_access_mode',
    };
    if (actionAliasMap[action]) {
      action = actionAliasMap[action];
    }

    if (isSelectStatic && selectedOption) {
      if ((action === 'switch_harness' || action === 'switch_and_retry') && !baseValue.harnessId) {
        baseValue.harnessId = selectedOption;
      } else if (action === 'switch_model' && !baseValue.model && !baseValue.modelId && !baseValue.activeModel) {
        baseValue.model = selectedOption;
      } else if (action === 'switch_effort' && !baseValue.effort && !baseValue.activeEffort) {
        baseValue.effort = selectedOption;
      } else if (action === 'switch_repo' && !baseValue.repoId) {
        baseValue.repoId = selectedOption;
      } else if (action === 'resume_native_session' && !baseValue.sessionRef) {
        baseValue.sessionRef = selectedOption;
      } else if (action === 'toggle_edits') {
        const lowerOpt = selectedOption.toLowerCase();
        if (VALID_ACCESS_MODES.has(lowerOpt)) {
          action = 'set_access_mode';
          baseValue.accessMode = lowerOpt;
        } else if (!baseValue.target) {
          baseValue.target = ['edits', 'edit', 'allow_edits', 'write', 'readwrite', 'rw', 'true', '1', 'on'].includes(lowerOpt)
            ? 'edits'
            : 'readonly';
        }
      } else if (action === 'toggle_mode' && !baseValue.target) {
        const lowerOpt = selectedOption.toLowerCase();
        baseValue.target = ['bug', 'fix', 'issue'].includes(lowerOpt) ? 'bug' : 'chat';
      } else if (action === 'set_access_mode' && !baseValue.accessMode) {
        baseValue.accessMode = selectedOption.toLowerCase();
      }
    }

    if (action) {
      baseValue.action = action;
    }

    return {
      ...act,
      option: selectedOption,
      value: baseValue,
    };
  }

  handleCardAction(rawAct) {
    const act = this._normalizeCardAction(rawAct);
    if (act?.chatId && !this._isChatAllowed(act.chatId)) {
      return { toast: { type: 'warning', content: '当前会话未授权操作此卡片' } };
    }
    const resolved = resolveCardActionPayload(act);
    const normalizedAct = resolved.normalizedAct;
    const action = resolved.action;
    const {
      bugId,
      bugIds,
      digestBugIds,
      digestId,
      pendingPromptId,
      runId,
    } = resolved.value;
    const harnessId = resolved.harnessId;
    const resolvedModel = resolved.model;
    const resolvedEffort = resolved.effort;

    const isApprovalEntryAction = [
      'approve_bug',
      'approve',
      'reject_bug',
      'defer',
      'reopen_bug',
      'approve_all',
    ].includes(action);
    const rawTargetChatId = act?.chatId || resolved.value.chatId || '';
    const activeRunForCard =
      (runId ? this._activeRuns.get(runId) : null) ||
      (rawTargetChatId ? this._getLatestActiveRunForChat(rawTargetChatId) : null);
    const knownChatType =
      activeRunForCard?.chatType || (rawTargetChatId ? this._getChatType(rawTargetChatId) : '');
    const cardChatType = act?.chatType || knownChatType || (resolved.value.scope === 'chat' ? 'group' : 'p2p');

    if (act?.operatorOpenId && !isApprovalEntryAction) {
      const cardAccess = this._evaluateIncomingAccess({
        senderOpenId: act.operatorOpenId,
        chatType: cardChatType,
      });
      if (!cardAccess.allowed) {
        return { toast: { type: 'warning', content: '当前助手仅对授权成员开放' } };
      }
    }

    const isOperatorApprover = this._isCodeApprover(act?.operatorOpenId);
    const ownerBound = Boolean(this.ownerAccess?.getState?.()?.isBound);

    // Independent async 3-button high-risk permission approval (never blocked by runner queue)
    if (action === 'perm_decide') {
      if (!this.permissionPlugin?.cardActions?.perm_decide) {
        return { toast: { type: 'warning', content: '远程权限审批服务未启用' } };
      }
      if (act?.operatorOpenId && !isOperatorApprover) {
        return {
          toast: {
            type: 'warning',
            content: ownerBound
              ? '只有负责人可以审批高危工具执行权限'
              : '请负责人先在飞书私聊发任意一句话完成绑定，再执行审批操作',
          },
        };
      }
      return this.permissionPlugin.cardActions.perm_decide(normalizedAct);
    }

    if (action === 'runtime_stop_run') {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || '';
      const activeRun =
        (runId
          ? this._activeRuns.get(runId) || this._getActiveRunsForChat(targetChatId).find((r) => r.runId === runId)
          : null) || (targetChatId ? this._getLatestActiveRunForChat(targetChatId) : null);
      if (act?.operatorOpenId && activeRun && !activeRun.cancelled && !activeRun.finished) {
        const isRequester = Boolean(activeRun.requesterOpenId && activeRun.requesterOpenId === act.operatorOpenId);
        if (!isRequester && !isOperatorApprover) {
          return { toast: { type: 'warning', content: '仅任务发起人本人或负责人可停止当前任务' } };
        }
      }
      if (this.watchdogPlugin?.cardActions?.runtime_stop_run) {
        return this._dispatchAsyncCardAction(normalizedAct, {
          pendingToast: '正在停止当前任务并释放排队…',
          handler: (a) => this.watchdogPlugin.cardActions.runtime_stop_run(a),
        });
      }
      const res = targetChatId
        ? this._cancelActiveRun(targetChatId, { runId: activeRun?.runId || runId, fromCard: true })
        : { cancelled: false };
      return res.cancelled
        ? {
            toast: { type: 'info', content: '已停止本次任务' },
            card: { type: 'raw', data: buildCancelledCard({ harnessLabel: res.run?.harnessLabel }) },
          }
        : { toast: { type: 'info', content: '该任务已结束或已停止' } };
    }

    if (action === 'cancel_active_run') {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || '';
      const activeRun =
        (runId
          ? this._activeRuns.get(runId) || this._getActiveRunsForChat(targetChatId).find((r) => r.runId === runId)
          : null) || (targetChatId ? this._getLatestActiveRunForChat(targetChatId) : null);
      if (act?.operatorOpenId && activeRun && !activeRun.cancelled && !activeRun.finished) {
        const isRequester = Boolean(activeRun.requesterOpenId && activeRun.requesterOpenId === act.operatorOpenId);
        if (!isRequester && !isOperatorApprover) {
          return { toast: { type: 'warning', content: '仅任务发起人本人或负责人可停止当前任务' } };
        }
      }
      const res = targetChatId
        ? this._cancelActiveRun(targetChatId, { runId: activeRun?.runId || runId, fromCard: true })
        : { cancelled: false };
      if (!res.cancelled) {
        return {
          toast: { type: 'info', content: '该任务已结束或已停止' },
        };
      }
      return {
        toast: { type: 'info', content: '已停止本次任务' },
        card: {
          type: 'raw',
          data: buildCancelledCard({ harnessLabel: res.run?.harnessLabel }),
        },
      };
    }

    if (['open_repo_switcher', 'switch_repo', 'refresh_repos', 'resume_native_session', 'open_sessions_card'].includes(action)) {
      if (!isOperatorApprover) {
        return {
          toast: {
            type: 'warning',
            content: ownerBound
              ? '仅负责人可查看或切换这台电脑上的代码目录与本地会话'
              : '请负责人先在飞书私聊发任意一句话完成绑定，再查看代码目录与本地会话',
          },
        };
      }
      if (cardChatType === 'group') {
        return {
          toast: {
            type: 'warning',
            content: '为保护电脑隐私，切换代码目录和历史会话请在私聊卡片中操作',
          },
        };
      }
      if (action === 'open_repo_switcher' && typeof this.workspacePlugin?.commands?.['/repo'] === 'function') {
        const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
        return this._dispatchAsyncCardAction(normalizedAct, {
          pendingToast: '正在扫描电脑上的代码目录…',
          handler: () => this.workspacePlugin.commands['/repo']({ chatId: targetChatId, arg: '', chatType: cardChatType }),
        });
      }
      if (action === 'open_sessions_card' && typeof this.workspacePlugin?.commands?.['/sessions'] === 'function') {
        const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
        return this._dispatchAsyncCardAction(normalizedAct, {
          pendingToast: '正在读取本机历史会话…',
          handler: () => this.workspacePlugin.commands['/sessions']({ chatId: targetChatId, chatType: cardChatType }),
        });
      }
    }

    // Feishu 3-second callback iron law: potentially >150ms card actions return Toast synchronously
    // and execute via setImmediate + in-place card patch.
    if (
      ['switch_repo', 'refresh_repos', 'request_undo_diff', 'cancel_undo_diff', 'confirm_undo_diff', 'resume_native_session', 'compact_context'].includes(
        action,
      ) &&
      typeof this.workspacePlugin?.cardActions?.[action] === 'function'
    ) {
      if (
        ['request_undo_diff', 'cancel_undo_diff', 'confirm_undo_diff'].includes(action) &&
        !isOperatorApprover
      ) {
        return { toast: { type: 'warning', content: '你不在允许撤回代码修改的成员名单中' } };
      }
      const toastMap = {
        switch_repo: '正在切换仓库并刷新卡片…',
        refresh_repos: '正在扫描本机 Git 仓库…',
        request_undo_diff: '正在准备撤回确认…',
        cancel_undo_diff: '已取消撤回操作',
        confirm_undo_diff: '正在执行安全撤回并刷新卡片…',
        resume_native_session: '正在接力本机会话…',
        compact_context: '正在压缩当前对话上下文…',
      };
      return this._dispatchAsyncCardAction(normalizedAct, {
        pendingToast: toastMap[action] || '正在处理…',
        handler: (a) => this.workspacePlugin.cardActions[action](a),
      });
    }

    if (['cron_toggle', 'cron_delete'].includes(action) && this.cronPlugin?.cardActions?.[action]) {
      if (!isOperatorApprover) {
        return { toast: { type: 'warning', content: '只有负责人可以修改定时巡检任务' } };
      }
      return this.cronPlugin.cardActions[action](normalizedAct);
    }

    if (action === 'cron_run_now' && this.cronPlugin?.cardActions?.cron_run_now) {
      if (!isOperatorApprover) {
        return { toast: { type: 'warning', content: '只有负责人可以触发立即巡检' } };
      }
      return this._dispatchAsyncCardAction(normalizedAct, {
        pendingToast: '已触发立即巡检，完成后自动刷新卡片…',
        handler: (a) => this.cronPlugin.cardActions.cron_run_now(a),
      });
    }

    const isCodeApprovalAction = [
      'approve_bug',
      'approve',
      'reject_bug',
      'defer',
      'reopen_bug',
      'approve_all',
    ].includes(action);

    if (isCodeApprovalAction && !this._isOwnerSender(act?.operatorOpenId)) {
      return {
        toast: {
          type: 'warning',
          content: ownerBound
            ? '你不在允许审批代码修改的成员名单中'
            : '请负责人先在飞书私聊发任意一句话完成绑定，再审批代码修改',
        },
      };
    }

    const parsedDigestBugIds = parseCardBugIdList(digestBugIds || resolved.value.digestBugIdsCsv);
    const parsedBugIds = parseCardBugIdList(bugIds || resolved.value.bugIdsCsv);
    const resolvedDigestIds =
      (digestId && this.store.getDigest?.(digestId)?.length > 0
        ? this.store.getDigest(digestId)
        : parsedDigestBugIds);

    const isConfigOrigin = resolved.value.from === 'config';
    // Never trust client-supplied scope: only authenticated approvers in non-group chats get global scope
    const effectiveScope = isOperatorApprover && cardChatType !== 'group' ? 'global' : 'chat';

    if (action === 'set_access_mode') {
      if (!isOperatorApprover) {
        return { toast: { type: 'warning', content: '只有负责人可以修改使用范围' } };
      }
      const nextMode = String(resolved.accessMode || '').trim().toLowerCase();
      if (!VALID_ACCESS_MODES.has(nextMode)) {
        return { toast: { type: 'warning', content: '不支持的使用范围选项' } };
      }
      this.setAccessMode(nextMode);
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      const modeToastMap = {
        solo: '已设为：仅我自己用',
        group_collab: '已设为：群里同事可用（私聊仅你自己）',
        org_open: '已设为：同事私聊也可用',
      };
      return {
        toast: { type: 'success', content: modeToastMap[nextMode] },
        card: {
          type: 'raw',
          data: this._buildConfigCardForChat(targetChatId, {
            chatType: cardChatType,
            operatorOpenId: act.operatorOpenId,
          }),
        },
      };
    }

    if (action === 'open_harness_selector' || action === 'open_model_selector') {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      return {
        toast: { type: 'info', content: '已打开 AI 切换面板' },
        card: {
          type: 'raw',
          data: this._buildModelSelectorCard(targetChatId),
        },
      };
    }

    if (action === 'diagnose_harnesses') {
      if (!isOperatorApprover) {
        return {
          toast: {
            type: 'warning',
            content: ownerBound
              ? '仅负责人可运行本机 AI 自检与路径排查'
              : '请负责人先在飞书私聊发任意一句话完成绑定，再运行本机 AI 自检',
          },
        };
      }
      const targetQuery = String(resolved.value.targetQuery || resolved.value.query || harnessId || '').trim();
      return this._dispatchAsyncCardAction(normalizedAct, {
        pendingToast: '正在全面排查本机 AI 与连接状态…',
        handler: async () => {
          const diag = await this._runDiagnosisAndBuildCard({
            targetQuery,
            userQuestion: targetQuery,
            operatorOpenId: act.operatorOpenId,
            chatId: rawTargetChatId || this.getReportTargetChatId() || '',
          });
          return diag.card ? { card: { type: 'raw', data: diag.card } } : {};
        },
      });
    }

    if (action === 'bind_discovered_harness_path') {
      if (!isOperatorApprover) {
        return {
          toast: {
            type: 'warning',
            content: ownerBound
              ? '只有负责人可以绑定本机 AI 程序路径'
              : '请负责人先在飞书私聊发任意一句话完成绑定，再绑定程序路径',
          },
        };
      }
      const targetHarnessId = String(harnessId || resolved.value.targetHarnessId || '').trim().toLowerCase();
      const targetBinPath = String(resolved.value.binPath || '').trim();
      let bound;
      try {
        bound = this.customStore.setPathOverride(targetHarnessId, targetBinPath);
      } catch (err) {
        return {
          toast: {
            type: 'warning',
            content: redactSensitive(err?.message || '程序路径无效，绑定失败'),
          },
        };
      }
      const label = this._getHarnessDisplayLabel(bound.harnessId);
      return this._dispatchAsyncCardAction(normalizedAct, {
        pendingToast: `正在绑定并启用 ${label}…`,
        handler: async () => {
          await this._discoverAllHarnesses().catch(() => {});
          return {
            card: {
              type: 'raw',
              data: buildChatReplyCard(
                `已绑定并启用 **${label}**（路径：${bound.binPath}），现在发送「设置」或「换AI」即可切换使用。`,
                { title: '绑定成功', template: 'green' },
              ),
            },
          };
        },
      });
    }

    if (action === 'rescan_harnesses') {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      if (!isOperatorApprover) {
        const currentCard = isConfigOrigin
          ? this._buildConfigCardForChat(targetChatId, {
              chatType: cardChatType,
              operatorOpenId: act.operatorOpenId,
            })
          : this._buildModelSelectorCard(targetChatId);
        return {
          toast: { type: 'info', content: '仅负责人可重新扫描本机 AI，已为你展示当前可用列表' },
          card: { type: 'raw', data: currentCard },
        };
      }
      return this._dispatchAsyncCardAction(normalizedAct, {
        pendingToast: '正在重新扫描本机已登录 AI，完成后自动刷新卡片…',
        handler: async () => {
          await this._discoverAllHarnesses();
          const refreshedCard = isConfigOrigin
            ? this._buildConfigCardForChat(targetChatId, {
                chatType: cardChatType,
                operatorOpenId: act.operatorOpenId,
              })
            : this._buildModelSelectorCard(targetChatId);
          return { card: { type: 'raw', data: refreshedCard } };
        },
      });
    }

    if (action === 'toggle_mode') {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      const rawModeTarget = String(resolved.modeTarget || '').trim().toLowerCase();
      if (rawModeTarget && !['chat', 'bug'].includes(rawModeTarget)) {
        return { toast: { type: 'warning', content: '不支持的工作方式选项' } };
      }
      const targetMode = rawModeTarget === 'bug' ? 'bug' : 'chat';
      this.store.setChatSession(targetChatId, { mode: targetMode });
      return {
        toast: {
          type: 'success',
          content: targetMode === 'bug' ? '已切到排查改码模式' : '已切到日常聊天模式',
        },
        card: {
          type: 'raw',
          data: this._buildConfigCardForChat(targetChatId, {
            chatType: cardChatType,
            operatorOpenId: act.operatorOpenId,
          }),
        },
      };
    }

    if (action === 'clear_context') {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      if (cardChatType === 'group') {
        const ownKey = resolveMemoryScope({
          chatId: targetChatId,
          chatType: 'group',
          senderOpenId: act?.operatorOpenId || '',
        }).memoryKey;
        if (ownKey && ownKey !== targetChatId) {
          this._bumpMemoryEpoch(ownKey);
          this.ledger.clearChatContext(ownKey, { preserveHarness: true, preserveRepo: true });
        }
      } else {
        this._bumpMemoryEpoch(targetChatId);
        this.store.clearChatConversation(targetChatId);
        this.ledger.clearChatContext(targetChatId, { preserveHarness: true, preserveRepo: true });
      }
      return {
        toast: {
          type: 'success',
          content: cardChatType === 'group' ? '已清空你在这个群里的对话记忆' : '已清空当前对话记忆，可以开新话题了',
        },
        card: {
          type: 'raw',
          data: this._buildConfigCardForChat(targetChatId, {
            chatType: cardChatType,
            operatorOpenId: act.operatorOpenId,
          }),
        },
      };
    }

    if (action === 'toggle_edits') {
      if (!isOperatorApprover) {
        return { toast: { type: 'warning', content: '你不在允许修改代码的成员名单中' } };
      }
      if (effectiveScope === 'chat') {
        return { toast: { type: 'warning', content: '群聊默认锁定只读保护，请在私聊中调整改文件权限' } };
      }
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      const rawEditsTarget = String(resolved.editsTarget || '').trim().toLowerCase();
      const enableEdits =
        resolved.value.allowEdits === true ||
        ['edits', 'edit', 'rw', 'allow', 'true'].includes(rawEditsTarget);
      if (
        rawEditsTarget &&
        !['edits', 'edit', 'rw', 'allow', 'true', 'readonly', 'ro', 'deny', 'false'].includes(rawEditsTarget)
      ) {
        return { toast: { type: 'warning', content: '不支持的改文件权限选项' } };
      }
      this.store.setChatSession(targetChatId, { allowEdits: enableEdits });
      return {
        toast: {
          type: 'success',
          content: enableEdits ? '已开启直接改文件权限' : '已恢复只读保护',
        },
        card: {
          type: 'raw',
          data: this._buildConfigCardForChat(targetChatId, {
            chatType: cardChatType,
            operatorOpenId: act.operatorOpenId,
          }),
        },
      };
    }

    if (action === 'bind_report_chat') {
      if (!isOperatorApprover) {
        return { toast: { type: 'warning', content: '仅管理员可修改定时汇总接收窗口' } };
      }
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || '';
      if (!targetChatId) {
        return { toast: { type: 'warning', content: '未识别当前窗口编号，请发送 /bind 完成绑定' } };
      }
      this.store.setReportChatId?.(targetChatId);
      return {
        toast: { type: 'success', content: '已把定时汇总接收窗绑定到当前窗口' },
        card: {
          type: 'raw',
          data: this._buildConfigCardForChat(targetChatId, {
            chatType: cardChatType,
            operatorOpenId: act.operatorOpenId,
          }),
        },
      };
    }

    if (action === 'switch_harness' && isConfigOrigin) {
      if (!harnessId) {
        return { toast: { type: 'warning', content: '没有选中要换的 AI' } };
      }
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      const switched = this.switchChatHarness(targetChatId, harnessId);
      if (!switched.ok) {
        return { toast: { type: 'warning', content: switched.error } };
      }
      if (effectiveScope === 'global' && isOperatorApprover) {
        this.setDefaultHarness(switched.activeHarness);
      }
      return {
        toast: {
          type: 'success',
          content: `已换用 ${switched.displayName}，前文 ${switched.inheritedRounds} 轮对话已继承`,
        },
        card: {
          type: 'raw',
          data: this._buildConfigCardForChat(targetChatId, {
            chatType: cardChatType,
            operatorOpenId: act.operatorOpenId,
          }),
        },
      };
    }

    if (['switch_harness', 'switch_model', 'switch_effort'].includes(action)) {
      const targetChatId = rawTargetChatId || this.getReportTargetChatId() || 'default';
      if (typeof handleModelCardAction === 'function') {
        const normalizedValue = {
          ...resolved.value,
          action,
          ...(harnessId ? { harnessId } : {}),
          ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
          ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
        };
        const handled = handleModelCardAction({
          action,
          value: normalizedValue,
          chatId: targetChatId,
          ledger: this.ledger,
          harnesses: this.harnesses,
          activeRepoPath: this.getEffectiveRepo(targetChatId),
          onSwitchHarness: (hid, cid) => {
            this.store.setChatSession(cid, { harnessId: hid });
            if (effectiveScope === 'global' && isOperatorApprover) {
              this.setDefaultHarness(hid);
            }
          },
        });
        if (handled?.handled) {
          if (handled.ok && handled.selection) {
            const sel = handled.selection;
            const effectiveM = sel.cliModel || sel.activeModel || '';
            const effectiveE = sel.effectiveEffort || sel.activeEffort || '';
            this.store.setChatSession(targetChatId, {
              harnessId: sel.harnessId,
              activeModel: effectiveM,
              model: effectiveM,
              activeEffort: effectiveE,
              effort: effectiveE,
            });
            if (action === 'switch_harness' && effectiveScope === 'global' && isOperatorApprover && sel.harnessId) {
              this.setDefaultHarness(sel.harnessId);
            }
          }
          return handled.response;
        }
      }

      if (action === 'switch_harness' && harnessId) {
        const switched = this.switchChatHarness(targetChatId, harnessId);
        if (!switched.ok) {
          return { toast: { type: 'warning', content: switched.error } };
        }
        if (effectiveScope === 'global' && isOperatorApprover) {
          this.setDefaultHarness(switched.activeHarness);
        }
        return {
          toast: {
            type: 'success',
            content: `已切到 ${switched.displayName}，前文 ${switched.inheritedRounds} 轮上下文已自动继承`,
          },
          card: { type: 'raw', data: this._buildModelSelectorCard(targetChatId, switched.stats) },
        };
      }
      if (action === 'switch_model') {
        const switched = this.switchChatModel(targetChatId, String(resolvedModel ?? '').trim(), harnessId || '');
        if (!switched.ok) {
          return { toast: { type: 'warning', content: switched.error } };
        }
        return {
          toast: { type: 'success', content: `已切换模型为 ${switched.activeModel || '跟随默认'}` },
          card: { type: 'raw', data: this._buildModelSelectorCard(targetChatId, switched.stats) },
        };
      }
      const switched = this.switchChatEffort(targetChatId, String(resolvedEffort ?? '').trim());
      if (!switched.ok) {
        return { toast: { type: 'warning', content: switched.error } };
      }
      return {
        toast: { type: 'success', content: `已切换推理深度为 ${switched.activeEffort}` },
        card: { type: 'raw', data: this._buildModelSelectorCard(targetChatId, switched.stats) },
      };
    }

    if (action === 'switch_and_retry' && harnessId) {
      const pending = pendingPromptId ? this.ledger.consumePendingPrompt(pendingPromptId) : null;
      const targetChatId = pending?.chatId || rawTargetChatId || this.getReportTargetChatId() || 'default';
      const switched = this.switchChatHarness(targetChatId, harnessId);
      if (!switched.ok) {
        return { toast: { type: 'warning', content: switched.error } };
      }
      if (effectiveScope === 'global' && isOperatorApprover) {
        this.setDefaultHarness(switched.activeHarness);
      }

      if (!pending) {
        return {
          toast: {
            type: 'info',
            content: `已切到 ${switched.displayName}（原待重跑消息已处理或过期，可直接发送新消息）`,
          },
          card: {
            type: 'raw',
            data: buildChatReplyCard(
              `已切换到 **${switched.displayName}**，前文 **${switched.inheritedRounds} 轮** 对话记忆已自动继承。`,
              { title: `已切换至 ${switched.displayName}`, template: 'green' },
            ),
          },
        };
      }

      setImmediate(() => {
        void this._executeSwitchAndRetry({
          chatId: targetChatId,
          targetHarnessId: switched.activeHarness,
          pending,
        });
      });

      return {
        toast: {
          type: 'success',
          content: `已切到 ${switched.displayName}，正带着前文 ${switched.inheritedRounds} 轮记忆继续回答`,
        },
        card: {
          type: 'raw',
          data: buildChatReplyCard(
            `已切换到 **${switched.displayName}**，正在带着前文 **${switched.inheritedRounds} 轮** 完整记忆继续回答刚才的问题，请稍候…`,
            { title: `已切到 ${switched.displayName} · 正在继续`, template: 'blue' },
          ),
        },
      };
    }

    if ((action === 'approve_bug' || action === 'approve') && bugId) {
      const bug = this.store.getBug(bugId);
      if (!bug) {
        return { toast: { type: 'error', content: `未找到 ${bugId}` } };
      }
      if (!['planned', 'reported', 'failed'].includes(bug.status)) {
        return {
          toast: { type: 'info', content: `${bugId} 当前已是「${getStatusLabel(bug.status)}」，无需重复操作` },
        };
      }

      const effectiveRepo = bug.repoPath || this.getEffectiveRepo(bug.sourceChatId);
      if (!effectiveRepo) {
        const tipChatId = this._isGroupSourcedBug(bug) ? rawTargetChatId : bug.sourceChatId;
        if (tipChatId) {
          void this.feishu.sendText(
            tipChatId,
            '请先用 `/repo <仓库路径>` 指定一个 Git 代码仓库再自动改代码。',
          );
        }
        return {
          toast: {
            type: 'warning',
            content: '请先用 /repo <仓库路径> 指定一个 Git 代码仓库再自动改代码',
          },
        };
      }

      if (rawTargetChatId && cardChatType !== 'group') this.store?.setOwnerP2pChatId?.(rawTargetChatId);
      this.store.updateBug(bugId, {
        status: 'approved',
        ...(rawTargetChatId && cardChatType !== 'group' ? { approvalChatId: rawTargetChatId } : {}),
      });
      void this._syncBugToBitable(bugId);
      this._scheduleBugFix(bugId);

      const updatedCard = this._rebuildDigestOrSingleCard(
        resolvedDigestIds,
        bugId,
        '已同意修改，正在切独立分支执行修复…',
        digestId,
        { isGroup: cardChatType === 'group' },
      );
      return {
        toast: { type: 'success', content: `已同意修改 ${bugId}，开始独立分支修复` },
        card: { type: 'raw', data: updatedCard },
      };
    }

    if ((action === 'reject_bug' || action === 'defer') && bugId) {
      const bug = this.store.getBug(bugId);
      if (!bug) {
        return { toast: { type: 'error', content: `未找到 ${bugId}` } };
      }
      if (!['planned', 'reported', 'failed'].includes(bug.status)) {
        return {
          toast: { type: 'info', content: `${bugId} 当前已是「${getStatusLabel(bug.status)}」，无需重复操作` },
        };
      }
      this.store.updateBug(bugId, { status: 'rejected' });
      void this._syncBugToBitable(bugId);
      const updatedCard = this._rebuildDigestOrSingleCard(
        resolvedDigestIds,
        bugId,
        '已标记为先不改（改主意了随时点「撤回」）',
        digestId,
        { includeReopen: true, isGroup: cardChatType === 'group' },
      );
      return {
        toast: { type: 'info', content: `已将 ${bugId} 标为先不改，改主意了随时点「撤回」恢复` },
        card: { type: 'raw', data: updatedCard },
      };
    }

    if (action === 'reopen_bug' && bugId) {
      const bug = this.store.getBug(bugId);
      if (!bug) {
        return { toast: { type: 'error', content: `未找到 ${bugId}` } };
      }
      if (bug.status !== 'rejected') {
        return {
          toast: { type: 'info', content: `${bugId} 当前已是「${getStatusLabel(bug.status)}」，无需撤回` },
        };
      }
      this.store.updateBug(bugId, { status: 'reported' });
      void this._syncBugToBitable(bugId);
      const updatedCard = this._rebuildDigestOrSingleCard(
        resolvedDigestIds,
        bugId,
        '已撤回，重新进入待确认列表',
        digestId,
        { includeReopen: true, isGroup: cardChatType === 'group' },
      );
      return {
        toast: { type: 'success', content: `已撤回 ${bugId}，可重新选择批准修改或先不改` },
        card: { type: 'raw', data: updatedCard },
      };
    }

    if (action === 'approve_all') {
      const ids = parsedBugIds.length > 0 ? parsedBugIds : resolvedDigestIds;
      let approvedCount = 0;
      let missingRepoCount = 0;
      for (const id of ids) {
        const bug = this.store.getBug(id);
        if (!bug || !['planned', 'reported', 'failed'].includes(bug.status)) continue;
        const effectiveRepo = bug.repoPath || this.getEffectiveRepo(bug.sourceChatId);
        if (!effectiveRepo) {
          missingRepoCount += 1;
          continue;
        }
        this.store.updateBug(id, {
          status: 'approved',
          ...(rawTargetChatId && cardChatType !== 'group' ? { approvalChatId: rawTargetChatId } : {}),
        });
        void this._syncBugToBitable(id);
        this._scheduleBugFix(id);
        approvedCount += 1;
      }

      const cardIds = resolvedDigestIds.length > 0 ? resolvedDigestIds : ids;
      const bugs = cardIds.map((id) => this.store.getBug(id)).filter(Boolean);
      return {
        toast: {
          type: approvedCount > 0 ? 'success' : 'warning',
          content:
            approvedCount > 0
              ? `已全部同意修改（${approvedCount} 条），将按顺序在独立分支修复`
              : missingRepoCount > 0
                ? '请先用 /repo <仓库路径> 指定一个 Git 代码仓库再自动改代码'
                : '没有待审批的 Bug',
        },
        ...(bugs.length > 0
          ? { card: { type: 'raw', data: buildDigestCard(bugs, { digestId, isGroup: cardChatType === 'group' }) } }
          : {}),
      };
    }

    return {
      toast: { type: 'warning', content: '未识别的按钮操作' },
    };
  }

  _buildConfigCardForChat(chatId, { chatType = 'p2p', operatorOpenId = '' } = {}) {
    const activeHarnessId = this.getActiveHarnessId(chatId);
    const stats = typeof this.ledger.getChatStats === 'function' ? this.ledger.getChatStats(chatId) : null;
    const isGroup = chatType === 'group';
    const ctx =
      typeof this.ownerAccess?.getConfigCardContext === 'function'
        ? this.ownerAccess.getConfigCardContext({ operatorOpenId, chatType: isGroup ? 'group' : 'p2p' })
        : {
            isOwner: false,
            isAdmin: false,
            scope: 'chat',
            accessMode: 'group_collab',
            ownerBound: false,
          };
    const isAdmin = Boolean(ctx?.isAdmin);
    const scope = isGroup || !isAdmin ? 'chat' : ctx?.scope || 'global';
    return buildConfigCard({
      online: !this.quotaPaused && String(this.feishu.getConnectionState?.() || '') !== '已停止',
      currentHarnessId: activeHarnessId,
      currentHarnessName: this._getHarnessDisplayLabel(activeHarnessId),
      harnesses: this.getHarnesses(),
      totalRounds: Number(stats?.totalRounds || 0),
      sessionMode: this.getEffectiveMode(chatId),
      allowEdits: this.getEffectiveChatAllowEdits(chatId),
      repoPath: isAdmin ? this.getEffectiveRepo(chatId) : '',
      reportChatId: isAdmin ? this.getReportTargetChatId() : '',
      reportScheduleLabel: this.scheduler?.getNextRunLabel?.() || '',
      chatType: isGroup ? 'group' : 'p2p',
      isAdmin,
      isOwner: Boolean(ctx?.isOwner),
      scope,
      accessMode: ctx?.accessMode || 'group_collab',
      ownerBound: Boolean(ctx?.ownerBound),
    });
  }

  _buildEnrichedBugForAnalysis(rawBug) {
    // 消息里附带的引用 / 文档内容只在排查时拼进去，不落到 BUG 原文。
    const bug =
      rawBug && rawBug.extraContext && !String(rawBug.rawText || '').includes(rawBug.extraContext)
        ? { ...rawBug, rawText: `${rawBug.rawText}\n\n（消息里附带的内容）\n${rawBug.extraContext}` }
        : rawBug;
    if (!bug || !bug.repoPath || !fs.existsSync(bug.repoPath)) {
      return bug;
    }
    const baseText = String(bug.rawText || '');
    if (baseText.includes('【项目规范与背景资料】')) {
      return bug;
    }
    try {
      const harness = this.loadProjectHarnessFn(bug.repoPath, {
        feedbackContext: {
          title: baseText.slice(0, 120),
          description: baseText,
          source: bug.source || 'employee',
        },
      });
      if (harness && Array.isArray(harness.documents) && harness.documents.length > 0 && harness.promptContext) {
        this.logger.info('缺陷只读排查已自动注入项目规范资料', {
          bugId: bug.id,
          loadedDocs: harness.documents.map((doc) => doc.relativePath),
          missingCategories: (harness.missingCategories || []).map((item) => item.category),
        });
        return {
          ...bug,
          rawText: `${baseText}\n\n${harness.promptContext}`.trim(),
          projectHarnessDocs: harness.documents.map((doc) => doc.relativePath),
        };
      }
    } catch (err) {
      this.logger.warn('加载项目六大规范资料失败，降级为直接排查', {
        bugId: bug.id,
        error: redactSensitive(err?.message || String(err)),
      });
    }
    return bug;
  }

  _crystallizeFixedBug(bug, fixResult) {
    if (!bug || !fixResult) return null;
    try {
      const targetWorktree =
        fixResult.worktreePath && fs.existsSync(fixResult.worktreePath) ? fixResult.worktreePath : '';
      const crystallized = this.crystallizeFixOutcomeFn(
        {
          bugId: bug.id,
          title: bug.plan?.summary || String(bug.rawText || bug.id).slice(0, 80),
          symptom: bug.rawText || '',
          rootCause: bug.plan?.rootCause || '',
          fixSummary: fixResult.responseSummary || bug.plan?.fixPlan || '已完成独立分支修复',
          changedFiles: Array.isArray(fixResult.changedFiles)
            ? fixResult.changedFiles
            : Array.isArray(bug.plan?.files)
              ? bug.plan.files
              : [],
          branch: fixResult.branch || '',
          verificationResult: {
            passed: true,
            command: fixResult.verificationCommand || 'worktree-branch-fix',
            summary: fixResult.diffStat || fixResult.responseSummary || '独立分支修复已完成',
          },
          reporter: {
            name: bug.reporterId || '',
          },
        },
        targetWorktree ? { repoPath: targetWorktree } : { dryRun: true },
      );
      if (crystallized?.ok && crystallized.regressionCase) {
        const regressionCaseId = crystallized.regressionCase.caseId || crystallized.regressionCase.anchorId || '';
        this.logger.info('修复完成后已自动沉淀回归验收条目', {
          bugId: bug.id,
          regressionCaseId,
          written: Boolean(crystallized.persistence?.written),
        });
        return { ...crystallized, regressionCaseId };
      }
    } catch (err) {
      this.logger.warn('自动沉淀回归验收条目失败（不影响修复主结果）', {
        bugId: bug.id,
        error: redactSensitive(err?.message || String(err)),
      });
    }
    return null;
  }

  async handleClaimedBitableFeedback(claimedEnvelope, poller = null) {
    const bug = claimedEnvelope?.bug;
    if (!bug?.id) return null;

    const isSyntheticSource = !bug.sourceChatId || /^(?:bitable:|doubao:)/i.test(String(bug.sourceChatId));
    const targetChatId = this.getReportTargetChatId(isSyntheticSource ? '' : bug.sourceChatId);
    const effectiveRepo = bug.repoPath || this.getEffectiveRepo(targetChatId);
    const activeHarnessId = bug.harnessId || this.getActiveHarnessId(targetChatId || 'bitable:poller');
    const activeModel = this.getActiveModel(targetChatId || 'bitable:poller');
    const activeEffort = this.getActiveEffort(targetChatId || 'bitable:poller');

    const analysisBug = {
      ...bug,
      repoPath: effectiveRepo,
      rawText: claimedEnvelope.combinedPrompt || bug.rawText,
    };

    const { plan, conversationId, usage, harnessId: usedHarnessId } = await this.runner.analyzeBug(
      analysisBug,
      {
        harnessId: activeHarnessId,
        model: activeModel,
        effort: activeEffort,
        activeModel,
        activeEffort,
      },
    );
    this._recordUsage(usage);

    const updated = this.store.updateBug(bug.id, {
      status: 'planned',
      plan,
      repoPath: effectiveRepo,
      agyConversationId: conversationId,
      harnessId: usedHarnessId || activeHarnessId,
    });

    if (poller && typeof poller.reportAnalysisCompleted === 'function' && claimedEnvelope.recordId) {
      await poller.reportAnalysisCompleted(claimedEnvelope.recordId, {
        bugId: updated.id,
        summary: plan.summary,
        rootCause: plan.rootCause,
        fixPlan: plan.fixPlan,
        files: plan.files,
        risk: plan.risk,
      });
    }

    if (targetChatId) {
      const digestId = this.store.saveDigest?.([updated.id]) || '';
      await this._sendInternalCard(
        targetChatId,
        (isGroup) => buildDigestCardWithReopen([updated], { slotLabel: '多维表格已确认反馈方案', digestId, isGroup }),
        { groupNotice: '多维表格里有新的反馈方案，已私发给负责人确认。' },
      );
    }

    return updated;
  }

  _rebuildDigestOrSingleCard(
    digestBugIds,
    fallbackBugId,
    note,
    digestId = '',
    { includeReopen = false, isGroup = false } = {},
  ) {
    if (Array.isArray(digestBugIds) && digestBugIds.length > 0) {
      const bugs = digestBugIds.map((id) => this.store.getBug(id)).filter(Boolean);
      if (bugs.length > 0) {
        if (includeReopen || bugs.some((b) => b.status === 'rejected')) {
          return buildDigestCardWithReopen(bugs, { digestId, isGroup });
        }
        return buildDigestCard(bugs, { digestId, isGroup });
      }
    }
    const bug = this.store.getBug(fallbackBugId);
    if (bug && (includeReopen || bug.status === 'rejected')) {
      return buildDigestCardWithReopen([bug], {
        slotLabel: bug.status === 'rejected' ? '已搁置（可撤回）' : '待审批方案',
        digestId,
        isGroup,
      });
    }
    return buildBugDecisionCard(bug, note, { isGroup });
  }

  _scheduleBugFix(bugId) {
    if (this._fixingIds.has(bugId)) return;
    this._fixingIds.add(bugId);

    void (async () => {
      try {
        const bug = this.store.getBug(bugId);
        if (!bug || bug.status !== 'approved') return;

        const effectiveRepo = bug.repoPath || this.getEffectiveRepo(bug.sourceChatId);
        const targetBug = effectiveRepo === bug.repoPath ? bug : { ...bug, repoPath: effectiveRepo };

        this.store.updateBug(bugId, { status: 'fixing' });
        void this._syncBugToBitable(bugId);

        const fixHarnessId = targetBug.harnessId || this.getActiveHarnessId(targetBug.sourceChatId);
        const activeModel = this.getActiveModel(targetBug.sourceChatId);
        const activeEffort = this.getActiveEffort(targetBug.sourceChatId);
        const fixStartedAt = Date.now();
        const fixResult = await this.runner.fixBug(targetBug, {
          harnessId: fixHarnessId,
          model: activeModel,
          effort: activeEffort,
          activeModel,
          activeEffort,
        });
        this._recordUsage(fixResult.usage);

        const crystallized = this._crystallizeFixedBug(targetBug, fixResult);
        const regressionCaseId =
          crystallized?.regressionCaseId ||
          crystallized?.regressionCase?.caseId ||
          crystallized?.regressionCase?.anchorId ||
          '';
        const enrichedFixResult = regressionCaseId
          ? {
              ...fixResult,
              regressionCaseId,
              evalCrystallized: true,
            }
          : fixResult;

        const updated = this.store.updateBug(bugId, {
          status: 'fixed',
          fixResult: enrichedFixResult,
          agyConversationId: fixResult.conversationId || bug.agyConversationId,
          harnessId: fixResult.harnessId || fixHarnessId,
        });
        void this._syncBugToBitable(bugId);

        const routedToOwner = this._isGroupSourcedBug(updated);
        const preferredChatId = routedToOwner
          ? String(updated.approvalChatId || '').trim()
          : this.getReportTargetChatId(updated.sourceChatId);
        const doneText = `${updated.id} 已经${updated.requestKind === 'change' ? '改' : '修'}好了，等负责人验收后上线。`;
        if (routedToOwner) {
          void this._notifySourceGroup(updated, doneText);
        }
        // 结果卡和撤回卡里有改动文件和差异：只进确认是私聊的会话，群或拿不准一律私发负责人。
        const delivery = await this._sendInternalCard(
          preferredChatId,
          (isGroup) => buildFixResultCard(updated, { isGroup }),
          { groupNotice: routedToOwner ? '' : doneText },
        );
        const notifyChatId = delivery.delivered === 'chat' ? preferredChatId : '';
        if (notifyChatId) {
          if (
            fixResult.worktreePath &&
            fixResult.branch &&
            fixResult.rawDiff &&
            this.workspacePlugin?.hooks?.registerFixWorktreeUndo
          ) {
            try {
              const undoBundle = this.workspacePlugin.hooks.registerFixWorktreeUndo({
                repoPath: targetBug.repoPath,
                worktreePath: fixResult.worktreePath,
                branch: fixResult.branch,
                rawDiff: fixResult.rawDiff,
                bugId: updated.id,
                chatId: notifyChatId,
              });
              if (undoBundle?.card) {
                await this.feishu.sendCard(notifyChatId, undoBundle.card);
              }
            } catch (diffErr) {
              this.logger.warn('推送改码 Diff 预览与撤回卡片失败（不影响主结果）', {
                bugId,
                error: redactSensitive(diffErr?.message || String(diffErr)),
              });
            }
          }
          const fixDurationMs = Math.max(0, Date.now() - fixStartedAt);
          if (this.longTaskNotifier && fixDurationMs >= this.longTaskNotifier.thresholdMs) {
            void this.longTaskNotifier
              .notifyIfLongTask({
                chatId: notifyChatId,
                requesterOpenId: updated.reporterId || '',
                taskLabel: `分支修复 ${updated.id}`,
                durationMs: fixDurationMs,
                status: 'succeeded',
                summary: fixResult.responseSummary?.slice(0, 160) || `分支 ${fixResult.branch} 已完成修改`,
              })
              .catch(() => {});
          }
        }
      } catch (err) {
        const errMsg = redactSensitive(err?.message || String(err));
        this.logger.error('Bug 分支修复失败', { bugId, error: errMsg });
        const failed = this.store.updateBug(bugId, {
          status: 'failed',
          fixResult: {
            error: errMsg,
            finishedAt: new Date().toISOString(),
          },
        });
        void this._syncBugToBitable(bugId);

        if (failed) {
          const failTarget = this._isGroupSourcedBug(failed)
            ? String(failed.approvalChatId || '').trim()
            : this.getReportTargetChatId(failed.sourceChatId);
          await this._sendInternalCard(failTarget, (isGroup) => buildFixResultCard(failed, { isGroup }));
        }
      } finally {
        this._fixingIds.delete(bugId);
      }
    })();
  }
}
