import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const VALID_RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);

export const VALID_HEADER_TEMPLATES = Object.freeze([
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
  'default',
]);

export const VALID_BUTTON_TYPES = Object.freeze([
  'default',
  'primary',
  'danger',
  'text',
  'primary_text',
  'danger_text',
  'primary_filled',
  'danger_filled',
  'laser',
]);

export const CARD_MAX_BYTES = 30 * 1024;
export const CARD_WARN_BYTES = 24 * 1024;
export const CARD_MAX_ELEMENTS = 200;
export const DEFAULT_MAX_ACTION_VALUE_BYTES = 1024;

export const PLAN_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'rootCause', 'fixPlan', 'files', 'risk'],
  properties: {
    summary: {
      type: 'string',
      description: '一句话概括问题现象与影响',
    },
    rootCause: {
      type: 'string',
      description: '定位到的根本原因与触发条件',
    },
    fixPlan: {
      type: 'string',
      description: '具体可执行的修改步骤说明',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '预计涉及的仓库内相对文件路径列表',
    },
    risk: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
      description: '改动风险评级',
    },
  },
});

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeResult(errors, warnings = [], extra = {}) {
  const ok = errors.length === 0;
  return {
    ok,
    valid: ok,
    errors,
    warnings,
    ...extra,
  };
}

function isSensitiveEnvPath(filePath) {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase();
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') {
    return false;
  }
  return base === '.env' || base.startsWith('.env.');
}

/**
 * 校验反重力阶段一只读规划输出 JSON Schema
 * @param {unknown} plan
 * @param {{ allowEmptyFiles?: boolean, strictKeys?: boolean }} [options]
 */
export function validatePlanJson(plan, options = {}) {
  const errors = [];
  const warnings = [];
  const { allowEmptyFiles = false, strictKeys = false } = options;

  if (!isPlainObject(plan)) {
    return makeResult(['plan 必须是非空普通对象（plain object）']);
  }

  if (strictKeys) {
    const allowed = new Set(['summary', 'rootCause', 'fixPlan', 'files', 'risk']);
    for (const key of Object.keys(plan)) {
      if (!allowed.has(key)) {
        errors.push(`plan 包含未声明的多余字段: "${key}"`);
      }
    }
  }

  if (typeof plan.summary !== 'string' || plan.summary.trim().length === 0) {
    errors.push('plan.summary 必须是非空字符串');
  } else if (plan.summary.length > 1000) {
    errors.push(`plan.summary 长度不能超过 1000 字符（当前 ${plan.summary.length}）`);
  }

  if (typeof plan.rootCause !== 'string' || plan.rootCause.trim().length === 0) {
    errors.push('plan.rootCause 必须是非空字符串');
  } else if (plan.rootCause.length > 8000) {
    errors.push(`plan.rootCause 长度不能超过 8000 字符（当前 ${plan.rootCause.length}）`);
  }

  if (typeof plan.fixPlan === 'string') {
    if (plan.fixPlan.trim().length === 0) {
      errors.push('plan.fixPlan 字符串不能为空白');
    } else if (plan.fixPlan.length > 12000) {
      errors.push(`plan.fixPlan 长度不能超过 12000 字符（当前 ${plan.fixPlan.length}）`);
    }
  } else if (Array.isArray(plan.fixPlan)) {
    if (plan.fixPlan.length === 0) {
      errors.push('plan.fixPlan 数组不能为空');
    } else if (plan.fixPlan.length > 50) {
      errors.push(`plan.fixPlan 步骤数不能超过 50 条（当前 ${plan.fixPlan.length}）`);
    } else {
      plan.fixPlan.forEach((step, idx) => {
        if (typeof step !== 'string' || step.trim().length === 0) {
          errors.push(`plan.fixPlan[${idx}] 必须是非空字符串`);
        }
      });
    }
  } else {
    errors.push('plan.fixPlan 必须是非空字符串或非空字符串数组');
  }

  if (!Array.isArray(plan.files)) {
    errors.push('plan.files 必须是字符串数组');
  } else {
    if (!allowEmptyFiles && plan.files.length === 0) {
      errors.push('plan.files 至少应包含 1 个目标文件路径');
    }
    if (plan.files.length > 100) {
      errors.push(`plan.files 文件数量不能超过 100（当前 ${plan.files.length}）`);
    }
    plan.files.forEach((file, idx) => {
      if (typeof file !== 'string' || file.trim().length === 0) {
        errors.push(`plan.files[${idx}] 必须是非空字符串`);
        return;
      }
      if (file.includes('\0')) {
        errors.push(`plan.files[${idx}] 含有非法空字节`);
      }
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)) {
        errors.push(`plan.files[${idx}] 含有越界路径段 "..": "${file}"`);
      }
      if (isSensitiveEnvPath(file)) {
        errors.push(`plan.files[${idx}] 严禁指向敏感密钥文件: "${file}"`);
      }
    });
  }

  if (typeof plan.risk !== 'string' || !VALID_RISK_LEVELS.includes(plan.risk)) {
    errors.push(
      `plan.risk 必须是枚举值 ${VALID_RISK_LEVELS.map((r) => `"${r}"`).join(' | ')} 之一（当前: ${JSON.stringify(plan.risk)}）`
    );
  }

  return makeResult(errors, warnings);
}

/**
 * 从 `agy --print --mode plan --output-format json` 的原始输出中提取并校验规划对象
 * @param {string} rawStdout
 */
export function extractPlanFromAgyOutput(rawStdout) {
  if (typeof rawStdout !== 'string' || rawStdout.trim().length === 0) {
    return makeResult(['agy 标准输出为空']);
  }

  let parsedOuter;
  try {
    parsedOuter = JSON.parse(rawStdout.trim());
  } catch {
    const lines = rawStdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const candidate = JSON.parse(lines[i]);
        if (isPlainObject(candidate)) {
          parsedOuter = candidate;
          break;
        }
      } catch {
        // 继续尝试上一行
      }
    }
  }

  if (!isPlainObject(parsedOuter)) {
    return makeResult(['无法从 agy 输出中解析出有效 JSON 对象']);
  }

  const envelope =
    parsedOuter.event === 'result' && isPlainObject(parsedOuter.result)
      ? parsedOuter.result
      : parsedOuter;

  if (typeof envelope.status === 'string' && envelope.status.toUpperCase() !== 'SUCCESS') {
    return makeResult([
      `agy 返回非成功状态 (${envelope.status}): ${envelope.error || '未知错误'}`,
    ]);
  }

  let candidatePlan = null;
  if (isPlainObject(envelope.structured_output)) {
    candidatePlan = envelope.structured_output;
  } else if (typeof envelope.response === 'string') {
    const trimmedResp = envelope.response.trim();
    const fencedMatch = trimmedResp.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonText = fencedMatch ? fencedMatch[1].trim() : trimmedResp;
    try {
      candidatePlan = JSON.parse(jsonText);
    } catch {
      const firstBrace = jsonText.indexOf('{');
      const lastBrace = jsonText.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          candidatePlan = JSON.parse(jsonText.slice(firstBrace, lastBrace + 1));
        } catch {
          return makeResult(['agy response 字段内不包含合法 JSON 对象']);
        }
      } else {
        return makeResult(['agy response 字段无法解析为 JSON']);
      }
    }
  } else if ('summary' in envelope && 'risk' in envelope) {
    candidatePlan = envelope;
  }

  const validation = validatePlanJson(candidatePlan);
  return {
    ...validation,
    plan: validation.ok ? candidatePlan : null,
    meta: {
      conversationId: envelope.conversation_id ?? null,
      durationSeconds: envelope.duration_seconds ?? null,
      usage: envelope.usage ?? null,
    },
  };
}

function validateCallbackValue(val, pathLabel, maxActionValueBytes, allowedActions, errors) {
  if (!isPlainObject(val)) {
    errors.push(
      `${pathLabel} 必须是非空普通对象（飞书开放平台 SDK 在 Card 2.0 下仅支持 object 类型的回传 value）`
    );
    return null;
  }

  let byteLength = 0;
  try {
    byteLength = Buffer.byteLength(JSON.stringify(val), 'utf8');
  } catch {
    errors.push(`${pathLabel} 无法被 JSON 序列化`);
    return null;
  }

  if (byteLength > maxActionValueBytes) {
    errors.push(
      `${pathLabel} 序列化后大小为 ${byteLength} 字节，超出上限 ${maxActionValueBytes} 字节（禁止在按钮回调中塞入完整方案或大段文本）`
    );
  }

  if (Object.keys(val).length > 16) {
    errors.push(`${pathLabel} 字段数过多（${Object.keys(val).length} > 16）`);
  }

  if (typeof val.action !== 'string' || val.action.trim().length === 0) {
    errors.push(`${pathLabel}.action 必须是非空字符串`);
  } else if (val.action !== val.action.trim()) {
    errors.push(`${pathLabel}.action 首尾不能包含空白字符`);
  } else if (val.action.length > 64 || !/^[a-zA-Z0-9_:-]+$/.test(val.action)) {
    errors.push(`${pathLabel}.action 长度须 <= 64 且仅含字母、数字、下划线、冒号或连字符`);
  } else if (Array.isArray(allowedActions) && !allowedActions.includes(val.action)) {
    errors.push(
      `${pathLabel}.action "${val.action}" 不在允许集合 [${allowedActions.join(', ')}] 内`
    );
  }

  if (typeof val.bugId !== 'string' || val.bugId.trim().length === 0) {
    errors.push(`${pathLabel}.bugId 必须是非空字符串`);
  } else if (val.bugId !== val.bugId.trim()) {
    errors.push(`${pathLabel}.bugId 首尾不能包含空白字符`);
  } else if (val.bugId.length > 128 || /[\r\n\0]/.test(val.bugId)) {
    errors.push(`${pathLabel}.bugId 长度须 <= 128 且不能含换行或控制字符`);
  }

  return { byteLength, action: val.action, bugId: val.bugId };
}

/**
 * 校验飞书 Card JSON 2.0 定时汇总互动卡片结构
 * @param {unknown} card
 * @param {{
 *   maxActionValueBytes?: number,
 *   allowedActions?: string[],
 *   allowReadOnlyCard?: boolean
 * }} [options]
 */
export function validateSummaryCardPayload(card, options = {}) {
  const errors = [];
  const warnings = [];
  const {
    maxActionValueBytes = DEFAULT_MAX_ACTION_VALUE_BYTES,
    allowedActions,
    allowReadOnlyCard = false,
  } = options;

  if (!isPlainObject(card)) {
    return makeResult(['card 必须是非空普通对象']);
  }

  let serializedCard = '';
  try {
    serializedCard = JSON.stringify(card);
  } catch {
    return makeResult(['card 含有循环引用或无法 JSON 序列化的值']);
  }

  const cardBytes = Buffer.byteLength(serializedCard, 'utf8');
  if (cardBytes > CARD_MAX_BYTES) {
    errors.push(`card UTF-8 字节数为 ${cardBytes}，超过飞书卡片硬上限 ${CARD_MAX_BYTES} 字节`);
  } else if (cardBytes > CARD_WARN_BYTES) {
    warnings.push(`card UTF-8 字节数为 ${cardBytes}，接近 30KB 上限，建议精简摘要或分批发送`);
  }

  if (card.schema !== '2.0') {
    errors.push(`card.schema 必须显式声明为字符串 "2.0"（当前: ${JSON.stringify(card.schema)}）`);
  }

  if (card.config !== undefined) {
    if (!isPlainObject(card.config)) {
      errors.push('card.config 必须是普通对象');
    } else if ('update_multi' in card.config && card.config.update_multi !== true) {
      errors.push('飞书 Card JSON 2.0 仅支持共享卡片，card.config.update_multi 只能设为 true');
    }
  }

  if (!isPlainObject(card.header)) {
    errors.push('card.header 必须是非空普通对象');
  } else {
    if (!isPlainObject(card.header.title)) {
      errors.push('card.header.title 必须是非空普通对象');
    } else {
      if (!['plain_text', 'lark_md'].includes(card.header.title.tag)) {
        errors.push('card.header.title.tag 必须是 "plain_text" 或 "lark_md"');
      }
      if (
        typeof card.header.title.content !== 'string' ||
        card.header.title.content.trim().length === 0
      ) {
        errors.push('card.header.title.content 必须是非空字符串');
      } else if (card.header.title.content.length > 200) {
        errors.push('card.header.title.content 长度不能超过 200 字符');
      }
    }

    if (
      card.header.template !== undefined &&
      !VALID_HEADER_TEMPLATES.includes(card.header.template)
    ) {
      errors.push(`card.header.template "${card.header.template}" 不是合法的飞书标题配色模板`);
    }
  }

  if (!isPlainObject(card.body)) {
    errors.push('card.body 必须是非空普通对象');
  } else if (!Array.isArray(card.body.elements) || card.body.elements.length === 0) {
    errors.push('card.body.elements 必须是非空组件数组');
  }

  let elementCount = 0;
  const elementIds = new Set();
  const callbackActions = [];

  function walkElements(elements, containerPath) {
    if (!Array.isArray(elements)) {
      errors.push(`${containerPath} 必须是数组`);
      return;
    }

    elements.forEach((el, idx) => {
      const currentPath = `${containerPath}[${idx}]`;
      if (!isPlainObject(el)) {
        errors.push(`${currentPath} 必须是普通对象`);
        return;
      }

      elementCount += 1;

      if (typeof el.tag !== 'string' || el.tag.trim().length === 0) {
        errors.push(`${currentPath}.tag 必须是非空字符串`);
        return;
      }

      if (el.tag === 'action') {
        errors.push(
          `${currentPath} 使用了已废弃的 "action" 模块；飞书 Card JSON 2.0 已移除 tag="action"，请直接将 button 放入 elements 或 column_set 中`
        );
        return;
      }

      if (el.element_id !== undefined) {
        if (
          typeof el.element_id !== 'string' ||
          !/^[a-zA-Z][a-zA-Z0-9_]{0,19}$/.test(el.element_id)
        ) {
          errors.push(
            `${currentPath}.element_id "${el.element_id}" 不合法（须以字母开头、仅含字母数字下划线且不超过 20 字符）`
          );
        } else if (elementIds.has(el.element_id)) {
          errors.push(`${currentPath}.element_id "${el.element_id}" 在同一张卡片内重复`);
        } else {
          elementIds.add(el.element_id);
        }
      }

      if (el.tag === 'button') {
        if (!isPlainObject(el.text)) {
          errors.push(`${currentPath}.text 必须是普通对象`);
        } else {
          if (!['plain_text', 'lark_md'].includes(el.text.tag)) {
            errors.push(`${currentPath}.text.tag 必须是 "plain_text" 或 "lark_md"`);
          }
          if (typeof el.text.content !== 'string' || el.text.content.trim().length === 0) {
            errors.push(`${currentPath}.text.content 必须是非空字符串`);
          }
        }

        if (el.type !== undefined && !VALID_BUTTON_TYPES.includes(el.type)) {
          errors.push(`${currentPath}.type "${el.type}" 不是合法的飞书按钮样式`);
        }

        const hasBehaviors = Array.isArray(el.behaviors) && el.behaviors.length > 0;
        if (!hasBehaviors) {
          if (el.value !== undefined) {
            errors.push(
              `${currentPath} 仅设置了裸 value 而缺少 behaviors；飞书 Card JSON 2.0 必须配置 behaviors: [{ type: "callback", value: {...} }] 才会触发回传`
            );
          } else if (el.form_action_type === undefined && el.disabled !== true) {
            errors.push(`${currentPath} 按钮缺少 behaviors 交互定义`);
          }
        } else {
          el.behaviors.forEach((bh, bIdx) => {
            const bPath = `${currentPath}.behaviors[${bIdx}]`;
            if (!isPlainObject(bh) || typeof bh.type !== 'string') {
              errors.push(`${bPath} 必须是包含 type 字符串的对象`);
              return;
            }
            if (bh.type === 'callback') {
              const checked = validateCallbackValue(
                bh.value,
                `${bPath}.value`,
                maxActionValueBytes,
                allowedActions,
                errors
              );
              if (checked) {
                callbackActions.push(checked);
              }
            } else if (bh.type === 'open_url') {
              if (typeof bh.default_url !== 'string' || bh.default_url.trim().length === 0) {
                errors.push(`${bPath}.default_url 必须是非空字符串`);
              }
            } else {
              errors.push(`${bPath}.type "${bh.type}" 不是受支持的交互行为类型`);
            }
          });

          if (el.value !== undefined) {
            validateCallbackValue(
              el.value,
              `${currentPath}.value`,
              maxActionValueBytes,
              allowedActions,
              errors
            );
          }
        }
      }

      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        el.columns.forEach((col, cIdx) => {
          const colPath = `${currentPath}.columns[${cIdx}]`;
          if (!isPlainObject(col)) {
            errors.push(`${colPath} 必须是普通对象`);
            return;
          }
          elementCount += 1;
          if (Array.isArray(col.elements)) {
            walkElements(col.elements, `${colPath}.elements`);
          }
        });
      } else if (Array.isArray(el.elements)) {
        walkElements(el.elements, `${currentPath}.elements`);
      }
    });
  }

  if (isPlainObject(card.body) && Array.isArray(card.body.elements)) {
    walkElements(card.body.elements, 'card.body.elements');
  }

  if (elementCount > CARD_MAX_ELEMENTS) {
    errors.push(
      `card 元素总数 (${elementCount}) 超过飞书 Card JSON 2.0 单卡上限 ${CARD_MAX_ELEMENTS}`
    );
  }

  if (!allowReadOnlyCard && callbackActions.length === 0) {
    errors.push('互动汇总卡片至少需要包含 1 个绑定了 callback 回传参数的按钮');
  }

  return makeResult(errors, warnings, {
    stats: {
      cardBytes,
      elementCount,
      callbackButtonCount: callbackActions.length,
      callbackActions,
    },
  });
}

/**
 * 校验飞书 `card.action.trigger` 3 秒同步响应体结构
 * @param {unknown} payload
 */
export function validateCardCallbackResponse(payload) {
  const errors = [];
  if (!isPlainObject(payload)) {
    return makeResult(['回调响应体必须是非空普通对象']);
  }

  if (payload.toast !== undefined) {
    if (!isPlainObject(payload.toast)) {
      errors.push('payload.toast 必须是普通对象');
    } else {
      if (
        payload.toast.type !== undefined &&
        !['info', 'success', 'warning', 'error'].includes(payload.toast.type)
      ) {
        errors.push(`payload.toast.type "${payload.toast.type}" 不合法`);
      }
      const hasContent =
        typeof payload.toast.content === 'string' && payload.toast.content.trim().length > 0;
      const hasI18n = isPlainObject(payload.toast.i18n) && Object.keys(payload.toast.i18n).length > 0;
      if (!hasContent && !hasI18n) {
        errors.push('payload.toast 必须提供非空 content 或 i18n 文案');
      }
    }
  }

  if (payload.card !== undefined) {
    if (!isPlainObject(payload.card)) {
      errors.push('payload.card 必须是普通对象');
    } else {
      if (!['raw', 'template'].includes(payload.card.type)) {
        errors.push('payload.card.type 必须是 "raw" 或 "template"');
      }
      if (payload.card.type === 'raw') {
        const sub = validateSummaryCardPayload(payload.card.data, { allowReadOnlyCard: true });
        if (!sub.ok) {
          errors.push(...sub.errors.map((e) => `payload.card.data -> ${e}`));
        }
      }
    }
  }

  return makeResult(errors);
}

/**
 * 解析并严格校验定时汇总时间配置（如 "10:00,18:00"）
 * @param {unknown} scheduleInput
 */
export function parseScheduleTimes(scheduleInput) {
  const errors = [];
  let rawSegments = [];

  if (typeof scheduleInput === 'string') {
    if (scheduleInput.trim().length === 0) {
      return makeResult(['定时配置字符串不能为空'], [], { times: [], slots: [] });
    }
    rawSegments = scheduleInput.split(',');
  } else if (Array.isArray(scheduleInput)) {
    if (scheduleInput.length === 0) {
      return makeResult(['定时配置数组不能为空'], [], { times: [], slots: [] });
    }
    rawSegments = scheduleInput;
  } else {
    return makeResult(['定时配置必须是非空字符串或字符串数组'], [], { times: [], slots: [] });
  }

  const slotMap = new Map();

  rawSegments.forEach((rawItem, idx) => {
    if (typeof rawItem !== 'string') {
      errors.push(`第 ${idx + 1} 个时间项必须是字符串`);
      return;
    }
    const token = rawItem.trim();
    if (token.length === 0) {
      errors.push(`第 ${idx + 1} 个时间项为空（存在多余逗号）`);
      return;
    }
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(token);
    if (!match) {
      errors.push(
        `时间项 "${token}" 非法，必须采用 24 小时制补零格式 HH:MM（00:00 ~ 23:59）`
      );
      return;
    }
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!slotMap.has(token)) {
      slotMap.set(token, {
        text: token,
        hour,
        minute,
        totalMinutes: hour * 60 + minute,
      });
    }
  });

  if (errors.length > 0) {
    return makeResult(errors, [], { times: [], slots: [] });
  }

  const slots = Array.from(slotMap.values()).sort((a, b) => a.totalMinutes - b.totalMinutes);
  const times = slots.map((s) => s.text);

  return makeResult([], [], { times, slots });
}

/**
 * 将 Date 或毫秒时间戳格式化为指定时区的分钟桶标识（YYYY-MM-DD HH:MM）与 HH:MM
 * @param {Date | number} dateOrMs
 * @param {string} [timeZone='Asia/Shanghai']
 */
export function formatMinuteBucket(dateOrMs, timeZone = 'Asia/Shanghai') {
  const date = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('无效的时间对象或时间戳');
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const hour = map.hour === '24' ? '00' : map.hour;
  const hhmm = `${hour}:${map.minute}`;
  const minuteKey = `${map.year}-${map.month}-${map.day} ${hhmm}`;
  return { minuteKey, hhmm };
}

/**
 * 创建带「同一分钟防重复触发边界」的定时触发守卫
 * @param {string | string[]} scheduleInput
 * @param {{ timeZone?: string }} [options]
 */
export function createMinuteTriggerGuard(scheduleInput, options = {}) {
  const { timeZone = 'Asia/Shanghai' } = options;
  const parsed = parseScheduleTimes(scheduleInput);
  if (!parsed.ok) {
    throw new Error(`定时配置校验失败: ${parsed.errors.join('；')}`);
  }

  const scheduledSet = new Set(parsed.times);
  let lastTriggeredMinuteKey = null;

  return {
    times: parsed.times,
    get lastTriggeredMinuteKey() {
      return lastTriggeredMinuteKey;
    },
    checkAndMark(dateOrMs) {
      const { minuteKey, hhmm } = formatMinuteBucket(dateOrMs, timeZone);
      if (!scheduledSet.has(hhmm)) {
        return {
          shouldTrigger: false,
          reason: 'not_scheduled_minute',
          slot: null,
          minuteKey,
        };
      }
      if (lastTriggeredMinuteKey === minuteKey) {
        return {
          shouldTrigger: false,
          reason: 'duplicate_same_minute',
          slot: hhmm,
          minuteKey,
        };
      }
      lastTriggeredMinuteKey = minuteKey;
      return {
        shouldTrigger: true,
        reason: 'triggered',
        slot: hhmm,
        minuteKey,
      };
    },
  };
}

function shouldRegisterTests() {
  if (import.meta.main === true) {
    return true;
  }
  if (process.argv[1]) {
    try {
      if (pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
        return true;
      }
    } catch {
      // 忽略异常 argv[1]
    }
  }
  if (process.execArgv.some((arg) => arg === '--test-isolation=none')) {
    return true;
  }
  return false;
}

function buildSampleValidCard() {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
    },
    header: {
      template: 'blue',
      title: {
        tag: 'plain_text',
        content: '🛠 飞书 Bug 定时诊断汇总（共 2 条待审批）',
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements: [
        {
          tag: 'markdown',
          content:
            '**BUG-001**｜风险：`medium`\n- **摘要**：重连后重复消费同一消息\n- **根因**：未对 event_id 做幂等拦截\n- **涉及文件**：`src/feishu/ws.mjs`',
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  element_id: 'btn_ok_001',
                  type: 'primary',
                  text: { tag: 'plain_text', content: '同意修改' },
                  behaviors: [
                    {
                      type: 'callback',
                      value: { action: 'approve', bugId: 'BUG-001' },
                    },
                  ],
                },
              ],
            },
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  element_id: 'btn_skip_001',
                  type: 'default',
                  text: { tag: 'plain_text', content: '暂不修改' },
                  behaviors: [
                    {
                      type: 'callback',
                      value: { action: 'defer', bugId: 'BUG-001' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function registerContractTests() {
  describe('飞书互动汇总卡片契约校验 validateSummaryCardPayload', () => {
    test('通过标准的飞书 Card JSON 2.0 汇总审批卡片', () => {
      const card = buildSampleValidCard();
      const res = validateSummaryCardPayload(card, {
        allowedActions: ['approve', 'defer'],
      });
      assert.equal(res.ok, true, res.errors.join('; '));
      assert.equal(res.valid, true);
      assert.equal(res.stats.callbackButtonCount, 2);
      assert.deepEqual(
        res.stats.callbackActions.map((item) => `${item.action}:${item.bugId}`),
        ['approve:BUG-001', 'defer:BUG-001']
      );
    });

    test('拦截缺失或非 2.0 的 schema 版本声明', () => {
      const card1 = buildSampleValidCard();
      delete card1.schema;
      assert.equal(validateSummaryCardPayload(card1).ok, false);

      const card2 = buildSampleValidCard();
      card2.schema = '1.0';
      const res2 = validateSummaryCardPayload(card2);
      assert.equal(res2.ok, false);
      assert.match(res2.errors.join(' '), /schema/);
    });

    test('拦截 Card JSON 2.0 中不支持的 update_multi: false 与旧版 tag: "action"', () => {
      const badConfigCard = buildSampleValidCard();
      badConfigCard.config = { update_multi: false };
      const resConfig = validateSummaryCardPayload(badConfigCard);
      assert.equal(resConfig.ok, false);
      assert.match(resConfig.errors.join(' '), /update_multi/);

      const legacyActionCard = buildSampleValidCard();
      legacyActionCard.body.elements.push({
        tag: 'action',
        actions: [],
      });
      const resAction = validateSummaryCardPayload(legacyActionCard);
      assert.equal(resAction.ok, false);
      assert.match(resAction.errors.join(' '), /action/);
    });

    test('拦截按钮只写裸 value 而漏配 Card 2.0 behaviors 回传声明', () => {
      const card = buildSampleValidCard();
      card.body.elements = [
        {
          tag: 'button',
          type: 'primary',
          text: { tag: 'plain_text', content: '同意修改' },
          value: { action: 'approve', bugId: 'BUG-001' },
        },
      ];
      const res = validateSummaryCardPayload(card);
      assert.equal(res.ok, false);
      assert.match(res.errors.join(' '), /behaviors/);
    });

    test('拦截按钮回调 value 非对象、超长、或缺失 action / bugId', () => {
      const stringValueCard = buildSampleValidCard();
      stringValueCard.body.elements[1].columns[0].elements[0].behaviors[0].value =
        '{"action":"approve","bugId":"BUG-001"}';
      const resStr = validateSummaryCardPayload(stringValueCard);
      assert.equal(resStr.ok, false);
      assert.match(resStr.errors.join(' '), /object/);

      const missingFieldsCard = buildSampleValidCard();
      missingFieldsCard.body.elements[1].columns[0].elements[0].behaviors[0].value = {
        action: 'approve',
      };
      const resMissing = validateSummaryCardPayload(missingFieldsCard);
      assert.equal(resMissing.ok, false);
      assert.match(resMissing.errors.join(' '), /bugId/);

      const oversizedValueCard = buildSampleValidCard();
      oversizedValueCard.body.elements[1].columns[0].elements[0].behaviors[0].value = {
        action: 'approve',
        bugId: 'BUG-001',
        extraDump: 'x'.repeat(2000),
      };
      const resOversize = validateSummaryCardPayload(oversizedValueCard);
      assert.equal(resOversize.ok, false);
      assert.match(resOversize.errors.join(' '), /超出上限/);
    });

    test('拦截非法或重复的 element_id 以及缺失 header/body', () => {
      const dupIdCard = buildSampleValidCard();
      dupIdCard.body.elements[1].columns[1].elements[0].element_id = 'btn_ok_001';
      const resDup = validateSummaryCardPayload(dupIdCard);
      assert.equal(resDup.ok, false);
      assert.match(resDup.errors.join(' '), /重复/);

      const badHeaderCard = buildSampleValidCard();
      badHeaderCard.header = { title: { tag: 'plain_text', content: '   ' } };
      assert.equal(validateSummaryCardPayload(badHeaderCard).ok, false);
    });

    test('校验 3 秒同步回调响应体 validateCardCallbackResponse', () => {
      const updatedCard = buildSampleValidCard();
      updatedCard.body.elements = [
        { tag: 'markdown', content: '✅ **BUG-001** 已进入后台排队修改' },
      ];
      const okResp = validateCardCallbackResponse({
        toast: { type: 'info', content: '已收到审批，正在后台创建隔离分支修改' },
        card: { type: 'raw', data: updatedCard },
      });
      assert.equal(okResp.ok, true, okResp.errors.join('; '));

      const badResp = validateCardCallbackResponse({
        toast: { type: 'invalid_type', content: '' },
      });
      assert.equal(badResp.ok, false);
    });
  });

  describe('反重力阶段一规划输出契约校验 validatePlanJson & extractPlanFromAgyOutput', () => {
    test('通过合法的规划 JSON（支持字符串或步骤数组格式的 fixPlan 与全部合法 risk 枚举）', () => {
      for (const risk of VALID_RISK_LEVELS) {
        const res = validatePlanJson({
          summary: '修复飞书断线重连后重复注册事件处理器的问题',
          rootCause: '每次重连都在新建监听器而未复用单例 EventDispatcher',
          fixPlan: '1. 将 EventDispatcher 提升为模块级单例；2. 增加 event_id LRU 去重池',
          files: ['src/feishu/ws-client.mjs', 'src/store/dedup.mjs'],
          risk,
        });
        assert.equal(res.ok, true, res.errors.join('; '));
      }

      const arrayPlanRes = validatePlanJson({
        summary: '修复日志中文乱码',
        rootCause: '按分片直接调用 chunk.toString() 截断了多字节 UTF-8 字符',
        fixPlan: ['收集 Buffer 数组后统一解码', '显式传入 utf8 编码写文件'],
        files: ['src/agy/runner.mjs'],
        risk: 'low',
      });
      assert.equal(arrayPlanRes.ok, true);
    });

    test('拦截缺失必填项、非法 risk 枚举、越界路径与敏感 .env 文件目标', () => {
      const badRisk = validatePlanJson({
        summary: '摘要',
        rootCause: '原因',
        fixPlan: '方案',
        files: ['src/index.mjs'],
        risk: 'critical',
      });
      assert.equal(badRisk.ok, false);
      assert.match(badRisk.errors.join(' '), /risk/);

      const traversalPlan = validatePlanJson({
        summary: '摘要',
        rootCause: '原因',
        fixPlan: '方案',
        files: ['../../outside.mjs'],
        risk: 'high',
      });
      assert.equal(traversalPlan.ok, false);
      assert.match(traversalPlan.errors.join(' '), /\.\./);

      const envTargetPlan = validatePlanJson({
        summary: '摘要',
        rootCause: '原因',
        fixPlan: '方案',
        files: ['.env.production'],
        risk: 'high',
      });
      assert.equal(envTargetPlan.ok, false);
      assert.match(envTargetPlan.errors.join(' '), /\.env/);

      const envExampleAllowed = validatePlanJson({
        summary: '补充环境变量示例说明',
        rootCause: '缺少配置项模板',
        fixPlan: '更新示例文件',
        files: ['.env.example'],
        risk: 'low',
      });
      assert.equal(envExampleAllowed.ok, true);
    });

    test('从 agy --output-format json 信封（structured_output 或代码块 response）提取规划', () => {
      const samplePlan = {
        summary: '超时后强杀 Windows 进程树',
        rootCause: 'child.kill 默认未清理孙进程',
        fixPlan: 'Windows 下调用 taskkill /PID <pid> /T /F',
        files: ['src/agy/process-tree.mjs'],
        risk: 'medium',
      };

      const structuredEnvelope = JSON.stringify({
        conversation_id: 'conv_123',
        status: 'SUCCESS',
        response: JSON.stringify(samplePlan),
        structured_output: samplePlan,
        duration_seconds: 3.2,
      });
      const res1 = extractPlanFromAgyOutput(structuredEnvelope);
      assert.equal(res1.ok, true);
      assert.deepEqual(res1.plan, samplePlan);

      const fencedEnvelope = JSON.stringify({
        conversation_id: 'conv_456',
        status: 'SUCCESS',
        response: `下面是只读分析结果：\n\`\`\`json\n${JSON.stringify(samplePlan, null, 2)}\n\`\`\``,
      });
      const res2 = extractPlanFromAgyOutput(fencedEnvelope);
      assert.equal(res2.ok, true);
      assert.deepEqual(res2.plan, samplePlan);

      const errorEnvelope = JSON.stringify({
        status: 'ERROR',
        response: '',
        error: 'quota exceeded',
      });
      const resErr = extractPlanFromAgyOutput(errorEnvelope);
      assert.equal(resErr.ok, false);
      assert.match(resErr.errors.join(' '), /quota exceeded/);
    });
  });

  describe('定时汇总时间点解析与同一分钟防重触发边界', () => {
    test('解析 10:00,18:00 并自动去重且按时间升序排列', () => {
      const res = parseScheduleTimes(' 18:00 , 10:00 , 18:00 , 00:05 ');
      assert.equal(res.ok, true);
      assert.deepEqual(res.times, ['00:05', '10:00', '18:00']);
      assert.equal(res.slots[1].hour, 10);
      assert.equal(res.slots[1].minute, 0);
    });

    test('严格拦截越界小时分钟、未补零、多余逗号与乱码格式', () => {
      const invalidInputs = [
        '',
        '   ',
        '24:00',
        '25:10',
        '10:60',
        '-01:00',
        '9:00',
        '10:5',
        '10:00:00',
        '10:00,',
        ',18:00',
        '10:00,,18:00',
        '10:00pm',
        'noon',
      ];

      for (const bad of invalidInputs) {
        const res = parseScheduleTimes(bad);
        assert.equal(res.ok, false, `应当拦截非法时间输入: ${JSON.stringify(bad)}`);
      }
    });

    test('同一分钟内多次轮询仅触发一次，跨分钟与跨天后恢复正常触发', () => {
      const guard = createMinuteTriggerGuard('10:00,18:00', {
        timeZone: 'Asia/Shanghai',
      });

      const before10 = guard.checkAndMark(new Date('2026-11-25T09:59:59.999+08:00'));
      assert.equal(before10.shouldTrigger, false);
      assert.equal(before10.reason, 'not_scheduled_minute');

      const firstAt10 = guard.checkAndMark(new Date('2026-11-25T10:00:00.000+08:00'));
      assert.equal(firstAt10.shouldTrigger, true);
      assert.equal(firstAt10.slot, '10:00');
      assert.equal(firstAt10.minuteKey, '2026-11-25 10:00');

      const midAt10 = guard.checkAndMark(new Date('2026-11-25T10:00:15.250+08:00'));
      assert.equal(midAt10.shouldTrigger, false);
      assert.equal(midAt10.reason, 'duplicate_same_minute');

      const endAt10 = guard.checkAndMark(new Date('2026-11-25T10:00:59.999+08:00'));
      assert.equal(endAt10.shouldTrigger, false);
      assert.equal(endAt10.reason, 'duplicate_same_minute');

      const after10 = guard.checkAndMark(new Date('2026-11-25T10:01:00.000+08:00'));
      assert.equal(after10.shouldTrigger, false);
      assert.equal(after10.reason, 'not_scheduled_minute');

      const firstAt18 = guard.checkAndMark(new Date('2026-11-25T18:00:02.000+08:00'));
      assert.equal(firstAt18.shouldTrigger, true);
      assert.equal(firstAt18.slot, '18:00');

      const nextDayAt10 = guard.checkAndMark(new Date('2026-11-26T10:00:00.050+08:00'));
      assert.equal(nextDayAt10.shouldTrigger, true);
      assert.equal(nextDayAt10.minuteKey, '2026-11-26 10:00');
    });
  });
}

if (shouldRegisterTests()) {
  registerContractTests();
}
