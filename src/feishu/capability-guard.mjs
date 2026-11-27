/**
 * 飞书连接后自检与运行期权限降级护栏（零外部依赖，仅使用 Node 内置能力）。
 *
 * 解决外部新用户首次配置飞书应用时的两类高频死胡同：
 * 1. 连上 WebSocket 后发消息没反应（未开启机器人能力或修改权限后忘记创建并发布版本）：
 *    自动探测 bot/v3/info 与版本状态，给出直达飞书开放平台对应页面的链接；
 * 2. 缺少 cardkit 或 reaction 权限返回 99991672 时整条回复报错丢消息：
 *    自动熔断该增强能力并降级为普通卡片或纯文本回复，保证 100% 不丢消息。
 */

export const FEISHU_ERROR_CODES = Object.freeze({
  PERMISSION_DENIED: 99991672,
  USER_PERMISSION_DENIED: 99991679,
  BOT_NOT_FOUND_OR_DISABLED: 10003,
  BOT_NOT_IN_CHAT: 230002,
  CARD_RATE_LIMITED: 230020,
  CARD_CONTENT_FAILED: 230099,
});

const SCOPE_NAME_RE = /\b(?:im|cardkit|application|bitable|contact|drive|docx|speech_to_text):[a-z0-9_.:-]+\b/gi;

function getConsoleOrigin(domain = 'feishu') {
  const normalized = String(domain || 'feishu').trim().toLowerCase();
  if (normalized === 'lark' || normalized === 'larksuite') {
    return 'https://open.larksuite.com';
  }
  return 'https://open.feishu.cn';
}

function sanitizeAppId(appId = '') {
  const clean = String(appId || '').trim();
  return /^cli_[a-zA-Z0-9_-]{4,64}$/.test(clean) ? clean : '';
}

/**
 * 构造直达飞书开放平台各个关键配置页的链接。
 */
export function buildFeishuConsoleLinks({ appId = '', domain = 'feishu' } = {}) {
  const origin = getConsoleOrigin(domain);
  const cleanAppId = sanitizeAppId(appId);
  const base = cleanAppId ? `${origin}/app/${cleanAppId}` : `${origin}/app`;

  return {
    origin,
    appId: cleanAppId,
    overview: cleanAppId ? `${base}/baseinfo` : base,
    botCapability: cleanAppId ? `${base}/bot` : base,
    permissions: cleanAppId ? `${base}/auth` : base,
    events: cleanAppId ? `${base}/event` : base,
    versionRelease: cleanAppId ? `${base}/version` : base,
  };
}

/**
 * 统一解析飞书 SDK 异常或响应对象中的错误码、提示文案和缺失权限名。
 */
export function extractFeishuErrorInfo(errOrRes) {
  if (!errOrRes || typeof errOrRes !== 'object') {
    const rawText = String(errOrRes || '');
    const codeMatch = /\b(99991672|99991679|10003|230002|230020|230099)\b/.exec(rawText);
    return {
      code: codeMatch ? Number(codeMatch[1]) : undefined,
      msg: rawText,
      httpStatus: null,
      missingScopes: [...new Set(rawText.match(SCOPE_NAME_RE) || [])],
    };
  }

  const candidates = [
    errOrRes.code,
    errOrRes.data?.code,
    errOrRes.response?.data?.code,
    errOrRes.err?.code,
  ];
  let code;
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) {
      code = c;
      break;
    }
    if (typeof c === 'string' && /^\d+$/.test(c.trim())) {
      code = Number(c.trim());
      break;
    }
  }

  const msg = String(
    errOrRes.msg ||
      errOrRes.data?.msg ||
      errOrRes.response?.data?.msg ||
      errOrRes.message ||
      '',
  ).trim();

  if (code === undefined && msg) {
    const msgCodeMatch = /\b(99991672|99991679|10003|230002|230020|230099)\b/.exec(msg);
    if (msgCodeMatch) {
      code = Number(msgCodeMatch[1]);
    }
  }

  const httpStatus =
    Number(errOrRes.status ?? errOrRes.statusCode ?? errOrRes.response?.status ?? 0) || null;
  const scopeMatches = msg.match(SCOPE_NAME_RE) || [];
  const missingScopes = [...new Set(scopeMatches.map((s) => s.trim()))];

  return {
    code,
    msg,
    httpStatus,
    missingScopes,
  };
}

/**
 * 判断错误是否为飞书权限不足（99991672 / 99991679）。
 */
export function isPermissionDeniedError(errOrRes) {
  const info = extractFeishuErrorInfo(errOrRes);
  if (
    info.code === FEISHU_ERROR_CODES.PERMISSION_DENIED ||
    info.code === FEISHU_ERROR_CODES.USER_PERMISSION_DENIED
  ) {
    return true;
  }
  return /99991672|no permission|access denied.*scope/i.test(info.msg);
}

/**
 * 从飞书卡片对象中提取降级纯文本，确保卡片降级为文本时保留核心信息不丢字。
 */
export function extractPlainTextFromCard(card, fallbackText = '') {
  if (typeof fallbackText === 'string' && fallbackText.trim()) {
    return fallbackText.trim();
  }
  if (!card || typeof card !== 'object') {
    return String(card || '').trim();
  }

  const parts = [];
  const headerTitle = card?.header?.title?.content;
  if (typeof headerTitle === 'string' && headerTitle.trim()) {
    parts.push(headerTitle.trim());
  }

  const collectElements = (elements) => {
    if (!Array.isArray(elements)) return;
    for (const el of elements) {
      if (!el || typeof el !== 'object') continue;
      if (typeof el.content === 'string' && el.content.trim()) {
        parts.push(el.content.trim());
      } else if (typeof el.text?.content === 'string' && el.text.content.trim()) {
        parts.push(el.text.content.trim());
      }
      if (Array.isArray(el.elements)) {
        collectElements(el.elements);
      }
      if (Array.isArray(el.columns)) {
        for (const col of el.columns) {
          collectElements(col?.elements);
        }
      }
    }
  };

  collectElements(card.elements);
  collectElements(card.body?.elements);
  return parts.join('\n\n').trim() || '消息已处理完成（已自动降级为文本展示）。';
}

/**
 * 需求 4A：飞书连接后自检。
 * 探测机器人能力是否开启、应用版本是否发布，并生成带飞书后台直达链接的中文诊断报告。
 */
export async function runPostConnectSelfCheck({
  client,
  appId = '',
  domain = 'feishu',
  logger,
} = {}) {
  const links = buildFeishuConsoleLinks({ appId, domain });
  const issues = [];
  let botEnabled = false;
  let published = 'unknown';
  let botOpenId = '';
  let botName = '';

  if (!client || typeof client.request !== 'function') {
    issues.push({
      code: 'CLIENT_UNAVAILABLE',
      severity: 'error',
      title: '飞书客户端未初始化',
      detail: '尚未建立有效的飞书开放平台连接，请先检查应用编号和密钥。',
      actionLabel: '打开飞书应用概况页',
      actionUrl: links.overview,
    });
    return {
      ok: false,
      botEnabled: false,
      published: false,
      botOpenId: '',
      botName: '',
      capabilities: {
        messaging: false,
        cardkit: 'unknown',
        reaction: 'unknown',
      },
      issues,
      links,
      summaryText: `飞书连接尚未就绪，请打开应用概况页检查配置：${links.overview}`,
    };
  }

  // 1. 探测机器人能力与激活状态（/open-apis/bot/v3/info）
  try {
    const res = await client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    });
    const resCode = typeof res?.code === 'number' ? res.code : 0;
    if (resCode !== 0) {
      throw res;
    }

    const bot = res?.bot || res?.data?.bot || null;
    botOpenId = String(bot?.open_id || '').trim();
    botName = String(bot?.app_name || '').trim();
    const activateStatus = bot?.activate_status;

    if (!bot || !botOpenId) {
      botEnabled = false;
      published = false;
      issues.push({
        code: 'BOT_CAPABILITY_DISABLED',
        severity: 'error',
        title: '尚未开启「机器人」应用能力',
        detail: '应用未添加机器人能力，在飞书里将搜不到机器人且无法收发消息。请前往应用能力页开启「机器人」。',
        actionLabel: '前往开启机器人能力',
        actionUrl: links.botCapability,
      });
    } else {
      botEnabled = true;
      // 飞书 activate_status: 2 为已启用/已发布，0/1/3 为未发布、待审核或已停用
      if (activateStatus === 0 || activateStatus === 1 || activateStatus === 3) {
        published = false;
        issues.push({
          code: 'APP_VERSION_NOT_PUBLISHED',
          severity: 'error',
          title: '应用版本尚未发布或未启用',
          detail: '刚开启能力或刚导入权限后，必须创建新版本并点击「申请线上发布」，否则机器人收不到消息。',
          actionLabel: '前往创建并发布版本',
          actionUrl: links.versionRelease,
        });
      } else {
        published = true;
      }
    }
  } catch (err) {
    const info = extractFeishuErrorInfo(err);
    if (info.code === FEISHU_ERROR_CODES.PERMISSION_DENIED) {
      issues.push({
        code: 'BOT_INFO_PERMISSION_DENIED',
        severity: 'warning',
        title: '缺少读取机器人信息的权限',
        detail: '建议在权限管理中批量导入 permissions/feishu-app-manifest.json 并发布新版本。',
        actionLabel: '前往权限管理页',
        actionUrl: links.permissions,
      });
    } else if (
      info.code === FEISHU_ERROR_CODES.BOT_NOT_FOUND_OR_DISABLED ||
      /bot.*not.*(exist|enable|found)|not a bot/i.test(info.msg)
    ) {
      botEnabled = false;
      published = false;
      issues.push({
        code: 'BOT_CAPABILITY_DISABLED',
        severity: 'error',
        title: '机器人能力未开启',
        detail: '飞书后台返回未启用机器人能力，请先添加「机器人」能力并发布新版本。',
        actionLabel: '前往开启机器人能力',
        actionUrl: links.botCapability,
      });
    } else if (/not publish|unpublish|offline|disabled|inactive/i.test(info.msg)) {
      botEnabled = true;
      published = false;
      issues.push({
        code: 'APP_VERSION_NOT_PUBLISHED',
        severity: 'error',
        title: '应用尚未发布上线',
        detail: '当前应用未发布有效版本，请前往版本管理页创建并发布版本。',
        actionLabel: '前往版本管理与发布页',
        actionUrl: links.versionRelease,
      });
    } else {
      issues.push({
        code: 'BOT_SELF_CHECK_FAILED',
        severity: 'warning',
        title: '机器人状态自检未拿到完整信息',
        detail: `接口返回异常${info.code ? `（错误码 ${info.code}）` : ''}，如果机器人无法回复，请检查机器人能力与版本发布状态。`,
        actionLabel: '检查应用版本与发布状态',
        actionUrl: links.versionRelease,
      });
    }
  }

  // 2. 若已拿到 appId 且机器人已开启，尝试补查应用发布状态（无权限则静默跳过，不误报）
  const cleanAppId = sanitizeAppId(appId);
  if (cleanAppId && botEnabled && published !== false) {
    try {
      const appRes = await client.request({
        method: 'GET',
        url: `/open-apis/application/v6/applications/${cleanAppId}`,
        params: { lang: 'zh_cn' },
      });
      const appInfo = appRes?.data?.app || appRes?.app || null;
      const appStatus = appInfo?.status;
      const onlineVersionId = appInfo?.online_version_id;
      if (appStatus === 0 || appStatus === 2 || (onlineVersionId !== undefined && !onlineVersionId)) {
        published = false;
        issues.push({
          code: 'APP_VERSION_NOT_PUBLISHED',
          severity: 'error',
          title: '应用暂无已发布的线上版本',
          detail: '检测到应用尚未发布线上版本，请前往版本管理与发布页创建版本并发布生效。',
          actionLabel: '前往版本管理与发布页',
          actionUrl: links.versionRelease,
        });
      } else if (appInfo && (appStatus === 1 || onlineVersionId)) {
        published = true;
      }
    } catch (err) {
      const info = extractFeishuErrorInfo(err);
      if (!isPermissionDeniedError(info)) {
        logger?.debug?.('补查应用发布状态失败，保留 bot/v3/info 判断结果', {
          code: info.code,
        });
      }
    }
  }

  const hasError = issues.some((item) => item.severity === 'error');
  const ok = !hasError && botEnabled && published !== false;

  const summaryLines = ok
    ? [`飞书机器人自检通过${botName ? `（${botName}）` : ''}，已就绪可正常收发消息。`]
    : [
        '飞书连接已建立，但检测到以下配置尚未完成：',
        ...issues.map((item, idx) => `${idx + 1}. ${item.title}：${item.detail} 直达链接：${item.actionUrl}`),
      ];

  const report = {
    ok,
    botEnabled,
    published,
    botOpenId,
    botName,
    capabilities: {
      messaging: ok,
      cardkit: 'available',
      reaction: 'available',
    },
    issues,
    links,
    summaryText: summaryLines.join('\n'),
  };

  if (hasError) {
    logger?.warn?.('飞书连接后自检发现未完成配置', {
      botEnabled,
      published,
      issueCodes: issues.map((i) => i.code),
      botCapabilityUrl: links.botCapability,
      versionReleaseUrl: links.versionRelease,
    });
  } else {
    logger?.info?.('飞书连接后自检通过', {
      botOpenId,
      botName,
      published,
    });
  }

  return report;
}

/**
 * 需求 4B：运行期能力熔断与 99991672 自动降级护栏。
 * 当 cardkit 或 reaction 返回 99991672 权限缺失时，自动熔断并降级为普通卡片或纯文本，绝不丢消息。
 */
export function createCapabilityGuard({
  appId = '',
  domain = 'feishu',
  logger,
  onDegraded,
} = {}) {
  const links = buildFeishuConsoleLinks({ appId, domain });
  const state = {
    cardkitDegraded: false,
    reactionDegraded: false,
    degradedScopes: new Set(),
    notices: [],
  };

  const markDegraded = (capability, errInfo) => {
    const firstTime =
      (capability === 'cardkit' && !state.cardkitDegraded) ||
      (capability === 'reaction' && !state.reactionDegraded);

    if (capability === 'cardkit') {
      state.cardkitDegraded = true;
      state.degradedScopes.add('cardkit:card:write');
    } else if (capability === 'reaction') {
      state.reactionDegraded = true;
      state.degradedScopes.add('im:message.reactions:write_only');
    }

    for (const scope of errInfo?.missingScopes || []) {
      state.degradedScopes.add(scope);
    }

    const notice =
      capability === 'cardkit'
        ? {
            capability: 'cardkit',
            code: errInfo?.code || FEISHU_ERROR_CODES.PERMISSION_DENIED,
            message: `缺少飞书流式卡片权限（99991672），已自动降级为普通卡片或纯文本回复，不影响正常对话。如需体验流式卡片，请导入 permissions/feishu-app-manifest.json 并发布版本：${links.permissions}`,
            actionUrl: links.permissions,
          }
        : {
            capability: 'reaction',
            code: errInfo?.code || FEISHU_ERROR_CODES.PERMISSION_DENIED,
            message: `缺少飞书表情回应权限（99991672），已自动静默跳过表情回应，不影响主回复。如需开启，请前往权限管理页补齐并发布版本：${links.permissions}`,
            actionUrl: links.permissions,
          };

    if (firstTime) {
      state.notices.push(notice);
      logger?.warn?.(notice.message, {
        capability,
        code: notice.code,
        permissionsUrl: links.permissions,
      });
      onDegraded?.(notice);
    }

    return notice;
  };

  /**
   * 执行 CardKit 卡片操作，遇到 99991672 自动降级为普通卡片，若普通卡片也失败则降级为纯文本回复。
   */
  async function executeCardKitWithFallback({
    createCardKit,
    fallbackCard,
    fallbackText,
  } = {}) {
    let degradedWarning = null;

    if (!state.cardkitDegraded && typeof createCardKit === 'function') {
      try {
        const res = await createCardKit();
        if (res && typeof res === 'object' && isPermissionDeniedError(res)) {
          degradedWarning = markDegraded('cardkit', extractFeishuErrorInfo(res));
        } else {
          return {
            mode: 'cardkit',
            degraded: false,
            result: res,
            warning: null,
          };
        }
      } catch (err) {
        if (isPermissionDeniedError(err)) {
          degradedWarning = markDegraded('cardkit', extractFeishuErrorInfo(err));
        } else if (typeof fallbackCard !== 'function' && typeof fallbackText !== 'function') {
          throw err;
        }
      }
    }

    if (typeof fallbackCard === 'function') {
      try {
        const cardRes = await fallbackCard();
        if (cardRes && typeof cardRes === 'object' && isPermissionDeniedError(cardRes)) {
          degradedWarning = degradedWarning || markDegraded('cardkit', extractFeishuErrorInfo(cardRes));
        } else {
          return {
            mode: 'card',
            degraded: true,
            result: cardRes,
            warning: degradedWarning,
          };
        }
      } catch (cardErr) {
        if (isPermissionDeniedError(cardErr)) {
          degradedWarning = degradedWarning || markDegraded('cardkit', extractFeishuErrorInfo(cardErr));
        }
        if (typeof fallbackText !== 'function') {
          throw cardErr;
        }
      }
    }

    if (typeof fallbackText === 'function') {
      const textRes = await fallbackText();
      return {
        mode: 'text',
        degraded: true,
        result: textRes,
        warning: degradedWarning,
      };
    }

    return {
      mode: 'none',
      degraded: true,
      result: null,
      warning: degradedWarning,
    };
  }

  /**
   * 执行表情回应操作，遇到 99991672 自动熔断并静默降级，绝不阻断回复。
   */
  async function executeReactionWithFallback({ addReaction, onFallback } = {}) {
    if (state.reactionDegraded) {
      if (typeof onFallback === 'function') {
        await onFallback();
      }
      return {
        ok: false,
        skipped: true,
        degraded: true,
        result: '',
        warning: null,
      };
    }

    if (typeof addReaction !== 'function') {
      return {
        ok: false,
        skipped: true,
        degraded: false,
        result: '',
        warning: null,
      };
    }

    try {
      const res = await addReaction();
      if (res && typeof res === 'object' && isPermissionDeniedError(res)) {
        const warning = markDegraded('reaction', extractFeishuErrorInfo(res));
        if (typeof onFallback === 'function') {
          await onFallback();
        }
        return {
          ok: false,
          skipped: false,
          degraded: true,
          result: '',
          warning,
        };
      }
      return {
        ok: true,
        skipped: false,
        degraded: false,
        result: res,
        warning: null,
      };
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        const warning = markDegraded('reaction', extractFeishuErrorInfo(err));
        if (typeof onFallback === 'function') {
          await onFallback();
        }
        return {
          ok: false,
          skipped: false,
          degraded: true,
          result: '',
          warning,
        };
      }
      // 表情回应属于非关键增强能力，其他异常也静默降级不丢主消息
      logger?.debug?.('表情回应调用异常，已静默降级', {
        error: extractFeishuErrorInfo(err).msg,
      });
      return {
        ok: false,
        skipped: false,
        degraded: false,
        result: '',
        warning: null,
      };
    }
  }

  /**
   * 无侵入包装 FeishuBridge 实例，为 reaction、sendCard、replyCard 自动增加 99991672 降级保护。
   */
  function wrapFeishuBridge(bridge) {
    if (!bridge || typeof bridge !== 'object') return bridge;
    return {
      ...bridge,
      async addMessageReaction(messageId, emojiType = 'Typing') {
        const res = await executeReactionWithFallback({
          addReaction: () => bridge.addMessageReaction(messageId, emojiType),
        });
        return typeof res.result === 'string' ? res.result : '';
      },
      async sendCard(chatId, card, options = {}) {
        const res = await executeCardKitWithFallback({
          createCardKit: () => bridge.sendCard(chatId, card, options),
          fallbackText: () =>
            bridge.sendText(chatId, extractPlainTextFromCard(card, options?.fallbackText)),
        });
        return res.result;
      },
      async replyCard(messageId, card, options = {}) {
        const res = await executeCardKitWithFallback({
          createCardKit: () => bridge.replyCard(messageId, card, options),
          fallbackText: () =>
            bridge.replyText(
              messageId,
              extractPlainTextFromCard(card, options?.fallbackText),
              options,
            ),
        });
        return res.result;
      },
    };
  }

  function getStatus() {
    return {
      cardkit: state.cardkitDegraded ? 'degraded' : 'available',
      reaction: state.reactionDegraded ? 'degraded' : 'available',
      degradedScopes: [...state.degradedScopes],
      notices: [...state.notices],
      links,
    };
  }

  return {
    executeCardKitWithFallback,
    executeReactionWithFallback,
    wrapFeishuBridge,
    getStatus,
    links,
  };
}
