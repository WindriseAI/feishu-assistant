/**
 * 同事消息分类（DP5 会话层纯函数）：在回答之前单独问一次 AI，这条消息是普通问题、报故障还是要改代码。
 * 只让 AI 回一个固定的 JSON，按 schema 校验；不合法由调用方按「报故障」处理（宁可多转，不漏转）。
 */

export const COLLEAGUE_CATEGORIES = Object.freeze(['question', 'bug', 'change']);

/** 分类提示词里的固定开头，用来识别「这是一次分类调用」（替身 AI、日志排查都靠它）。 */
export const COLLEAGUE_CLASSIFY_HEADER = '【消息分类】';

const MAX_CLASSIFY_TEXT = 2000;
/** 理由字数上限：提示词里说的和校验时用的是同一个数。 */
export const MAX_CLASSIFY_REASON = 100;

/** 给 AI 的分类提示词：只回 JSON，不调用任何工具、不读任何文件。 */
export function buildColleagueClassifyPrompt(messageText) {
  const text = String(messageText || '').trim().slice(0, MAX_CLASSIFY_TEXT) || '（这条消息没有文字，只有图片或文件）';
  return [
    `${COLLEAGUE_CLASSIFY_HEADER}你只负责给下面这条同事发来的消息分类，不要回答它，不要调用任何工具，不要读取或列出任何文件。`,
    '类别只有三种：',
    '- bug：在报告「我们自己正在开发的这个产品 / 系统」出了故障、数据不对、页面异常、收不到东西、功能用不了等问题；',
    '- change：在要求修改、新增、删除我们产品的功能、页面、接口、字段、文案或代码；',
    '- question：其他一切（问做法、问原理、问通用工具或第三方软件的报错、写文字、翻译、总结、闲聊等）。',
    `只回复一行 JSON，不要任何其他文字。JSON 里只能有两个键：category（必填，只能是 question、bug、change 之一）和 reason（可选，一句话理由，不超过 ${MAX_CLASSIFY_REASON} 字）；不要加别的键，键名必须是英文。`,
    '例如：{"category":"question","reason":"在问通用做法"}',
    '',
    '同事的消息：',
    '"""',
    text,
    '"""',
  ].join('\n');
}

/**
 * 校验 AI 的分类回复。合法：一个 JSON 对象，category 是三个值之一；可选 reason（字符串，不超过 MAX_CLASSIFY_REASON 字）；不许有别的字段。
 * 返回 { ok: true, category } 或 { ok: false, reason }。
 */
export function parseColleagueClassification(reply) {
  const raw = String(reply || '').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  // 整条回复必须就是这一个 JSON 对象（允许包在一个 ```json 代码块里），前后夹别的话、数组包着都不合法。
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  let obj = null;
  try {
    obj = JSON.parse(fenced ? fenced[1] : raw);
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: 'not_object' };
  const keys = Object.keys(obj);
  if (!keys.includes('category')) return { ok: false, reason: 'missing_category' };
  if (keys.some((k) => k !== 'category' && k !== 'reason')) return { ok: false, reason: 'extra_fields' };
  if (typeof obj.category !== 'string') return { ok: false, reason: 'bad_category' };
  const category = obj.category.trim().toLowerCase();
  if (!COLLEAGUE_CATEGORIES.includes(category)) return { ok: false, reason: 'bad_category' };
  if ('reason' in obj && (typeof obj.reason !== 'string' || obj.reason.length > MAX_CLASSIFY_REASON)) return { ok: false, reason: 'bad_reason' };
  return { ok: true, category };
}
