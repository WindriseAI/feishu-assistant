/**
 * 用飞书开放接口读出消息里提到的云文档、知识库、电子表格、多维表格正文，
 * 以及合并转发的聊天记录，交给 AI 当上下文。
 *
 * 只依赖调用方传进来的 request(options) 函数（通常是 SDK client.request），
 * 不持有任何凭据，不写日志，方便在测试里用真实格式的接口返回回放。
 *
 * 所需应用权限（任一即可，官方文档原文核对过）：
 *   - 新版文档 raw_content：docx:document:readonly
 *   - 知识库节点 get_node：wiki:node:read / wiki:wiki:readonly
 *   - 电子表格 sheets/query + values：sheets:spreadsheet:readonly
 *   - 多维表格 tables + records：bitable:app:readonly
 *   - 获取消息内容（合并转发子消息）：im:message:readonly
 */

const DOC_KIND_LABELS = Object.freeze({
  docx: '云文档',
  doc: '旧版文档',
  wiki: '知识库页面',
  sheet: '电子表格',
  bitable: '多维表格',
});

const REQUIRED_SCOPE_LABELS = Object.freeze({
  docx: '查看新版文档（docx:document:readonly）',
  wiki: '查看知识空间节点信息（wiki:node:read）',
  sheet: '查看、评论和导出电子表格（sheets:spreadsheet:readonly）',
  bitable: '查看、评论和导出多维表格（bitable:app:readonly）',
  message: '获取单聊、群组消息（im:message:readonly）',
});

export const FEISHU_DOC_READ_SCOPES = Object.freeze([
  'docx:document:readonly',
  'wiki:node:read',
  'sheets:spreadsheet:readonly',
  'bitable:app:readonly',
]);

const SCOPE_MISSING_CODES = new Set([99991672, 99991679]);
const NO_ACCESS_CODES = new Set([1770032, 131006, 1310213, 1254302, 91403, 230027, 230050]);
const NOT_FOUND_CODES = new Set([1770002, 1770003, 131005, 1310214, 1310249, 1254040, 1254041, 91402, 230110, 230001]);

const DEFAULT_MAX_DOCS = 3;
const DEFAULT_MAX_CHARS_PER_DOC = 12000;
const DEFAULT_MAX_TOTAL_CHARS = 30000;
const MAX_SHEETS = 3;
const MAX_SHEET_ROWS = 200;
const MAX_SHEET_COL = 'Z';
const MAX_BITABLE_TABLES = 3;
const MAX_BITABLE_RECORDS = 100;
const MAX_TRANSCRIPT_CHARS = 20000;

// 飞书 / Lark 域名下的云文档链接：/docx/ /docs/ /wiki/ /sheets/ /base/
const DOC_LINK_RE =
  /https?:\/\/[A-Za-z0-9.-]*(?:feishu\.cn|larksuite\.com|larkoffice\.com|feishu-pre\.net)\/(docx|docs|wiki|sheets|base)\/([A-Za-z0-9]{8,})([^\s)）\]】"'<>，。；！？、：（【《》]*)/g;

const PATH_KIND = Object.freeze({
  docx: 'docx',
  docs: 'doc',
  wiki: 'wiki',
  sheets: 'sheet',
  base: 'bitable',
});

function clip(text, maxChars) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return { text: str, truncated: false };
  return { text: `${str.slice(0, maxChars)}\n…（后面还有 ${str.length - maxChars} 字，已截断）`, truncated: true };
}

function parseQuery(rest) {
  const out = {};
  const qIdx = String(rest || '').indexOf('?');
  if (qIdx < 0) return out;
  const query = String(rest).slice(qIdx + 1).split('#')[0];
  for (const pair of query.split('&')) {
    const [k, v] = pair.split('=');
    if (k) {
      try {
        out[decodeURIComponent(k)] = decodeURIComponent(v || '');
      } catch {
        out[k] = v || '';
      }
    }
  }
  return out;
}

/** 从一段文字里找出飞书云文档链接（同一个 token 只取一次）。 */
export function extractFeishuDocLinks(text) {
  const links = [];
  const seen = new Set();
  const src = String(text || '');
  DOC_LINK_RE.lastIndex = 0;
  let m;
  while ((m = DOC_LINK_RE.exec(src)) !== null) {
    const kind = PATH_KIND[m[1]];
    const token = m[2];
    if (!kind || !token || seen.has(token)) continue;
    seen.add(token);
    const query = parseQuery(m[3]);
    links.push({
      kind,
      token,
      url: m[0].replace(/[.,，。;；!！?？]+$/, ''),
      tableId: /^tbl[A-Za-z0-9]+$/.test(query.table || '') ? query.table : '',
      sheetId: /^[A-Za-z0-9]{1,20}$/.test(query.sheet || '') ? query.sheet : '',
    });
  }
  return links;
}

/** 把接口错误归成四类：没开应用权限 / 文档没分享给机器人 / 找不到 / 其他。 */
export function classifyFeishuApiError(errOrResp) {
  const resp = errOrResp?.response?.data || errOrResp?.data || errOrResp || {};
  const httpStatus = Number(errOrResp?.response?.status || errOrResp?.status || 0);
  const code = Number(resp?.code ?? errOrResp?.code ?? 0);
  const msg = String(resp?.msg || errOrResp?.message || '');
  if (SCOPE_MISSING_CODES.has(code) || /scope/i.test(msg) && /required|denied|lack/i.test(msg)) {
    return { reason: 'no_scope', code, msg };
  }
  if (NO_ACCESS_CODES.has(code) || httpStatus === 403 || /forbidden|permission denied|no permission|permission fail/i.test(msg)) {
    return { reason: 'no_access', code, msg };
  }
  if (NOT_FOUND_CODES.has(code) || httpStatus === 404 || /not ?found|deleted/i.test(msg)) {
    return { reason: 'not_found', code, msg };
  }
  return { reason: 'error', code, msg };
}

/** 读不到时给发消息的人一句人话。 */
export function describeDocReadFailure(kind, reason) {
  const label = DOC_KIND_LABELS[kind] || '文档';
  if (reason === 'no_scope') {
    const scope = REQUIRED_SCOPE_LABELS[kind] || '对应的云文档读取权限';
    return `这个机器人还没开通读${label}的权限，需要负责人在飞书开放平台给它开通「${scope}」并发布一次新版本。`;
  }
  if (reason === 'no_access') {
    return `我还没有这份${label}的阅读权限：在${label}右上角点「…」→「更多」→「添加文档应用」，把我加进去（可阅读即可）；或者把它分享到我在的群。`;
  }
  if (reason === 'not_found') {
    return `这个${label}链接打不开，可能已被删除，或者链接没复制完整。`;
  }
  if (reason === 'unsupported') {
    return kind === 'doc'
      ? '这是旧版文档，我读不了，转成新版文档后再发我就行。'
      : `这一页是我暂时读不了的类型，目前只能读云文档、电子表格和多维表格。`;
  }
  return `这份${label}暂时没读出来，稍后再试一次。`;
}

async function callApi(request, options) {
  let res;
  try {
    res = await request(options);
  } catch (err) {
    const info = classifyFeishuApiError(err);
    const e = new Error(info.msg || 'feishu api failed');
    e.feishuReason = info.reason;
    e.feishuCode = info.code;
    throw e;
  }
  const code = Number(res?.code ?? 0);
  if (code !== 0) {
    const info = classifyFeishuApiError(res);
    const e = new Error(info.msg || `feishu api code ${code}`);
    e.feishuReason = info.reason;
    e.feishuCode = code;
    throw e;
  }
  return res?.data || {};
}

function cellToText(cell) {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'string' || typeof cell === 'number' || typeof cell === 'boolean') return String(cell);
  if (Array.isArray(cell)) return cell.map(cellToText).filter(Boolean).join('');
  if (typeof cell === 'object') {
    if (cell.text) return String(cell.text);
    if (cell.link) return String(cell.link);
    if (cell.name) return String(cell.name);
    if (cell.value !== undefined) return cellToText(cell.value);
    return '';
  }
  return '';
}

function bitableFieldToText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(bitableFieldToText).filter(Boolean).join('、');
  if (typeof value === 'object') {
    if (value.text !== undefined) return String(value.text);
    if (value.name !== undefined) return String(value.name);
    if (value.link !== undefined) return String(value.link);
    if (Array.isArray(value.value)) return bitableFieldToText(value.value);
    if (value.value !== undefined) return String(value.value);
  }
  return '';
}

async function readDocx(request, token) {
  const data = await callApi(request, {
    method: 'GET',
    url: `/open-apis/docx/v1/documents/${encodeURIComponent(token)}/raw_content`,
    params: { lang: 0 },
  });
  let title = '';
  try {
    const meta = await callApi(request, {
      method: 'GET',
      url: `/open-apis/docx/v1/documents/${encodeURIComponent(token)}`,
    });
    title = String(meta?.document?.title || '').trim();
  } catch {
    // 标题拿不到不影响正文
  }
  return { title, content: String(data?.content || '') };
}

async function readSheet(request, token, { sheetId = '' } = {}) {
  const meta = await callApi(request, {
    method: 'GET',
    url: `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}/sheets/query`,
  });
  let sheets = Array.isArray(meta?.sheets) ? meta.sheets.filter((s) => s && !s.hidden) : [];
  sheets = sheets.filter((s) => !s.resource_type || s.resource_type === 'sheet');
  if (sheetId) {
    const picked = sheets.filter((s) => s.sheet_id === sheetId);
    if (picked.length > 0) sheets = picked;
  }
  const parts = [];
  for (const sheet of sheets.slice(0, MAX_SHEETS)) {
    const rows = Math.min(MAX_SHEET_ROWS, Math.max(1, Number(sheet?.grid_properties?.row_count) || MAX_SHEET_ROWS));
    const range = `${sheet.sheet_id}!A1:${MAX_SHEET_COL}${rows}`;
    const values = await callApi(request, {
      method: 'GET',
      url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values/${encodeURIComponent(range)}`,
      params: { valueRenderOption: 'ToString', dateTimeRenderOption: 'FormattedString' },
    });
    const matrix = Array.isArray(values?.valueRange?.values) ? values.valueRange.values : [];
    const lines = matrix
      .map((row) => (Array.isArray(row) ? row.map(cellToText) : []))
      .filter((cells) => cells.some((c) => c !== ''))
      .map((cells) => cells.join('\t').replace(/\t+$/, ''));
    parts.push(`【工作表：${sheet.title || sheet.sheet_id}】\n${lines.join('\n') || '（空）'}`);
  }
  if (sheets.length > MAX_SHEETS) {
    parts.push(`（还有 ${sheets.length - MAX_SHEETS} 个工作表没读）`);
  }
  return { title: '', content: parts.join('\n\n') };
}

async function readBitable(request, appToken, { tableId = '' } = {}) {
  const tablesData = await callApi(request, {
    method: 'GET',
    url: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`,
    params: { page_size: 50 },
  });
  let tables = Array.isArray(tablesData?.items) ? tablesData.items : [];
  if (tableId) {
    const picked = tables.filter((t) => t.table_id === tableId);
    tables = picked.length > 0 ? picked : [{ table_id: tableId, name: tableId }];
  }
  const parts = [];
  for (const table of tables.slice(0, MAX_BITABLE_TABLES)) {
    const recs = await callApi(request, {
      method: 'GET',
      url: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(table.table_id)}/records`,
      params: { page_size: MAX_BITABLE_RECORDS },
    });
    const items = Array.isArray(recs?.items) ? recs.items : [];
    const lines = items.map((item, idx) => {
      const fields = item?.fields && typeof item.fields === 'object' ? item.fields : {};
      const cells = Object.entries(fields)
        .map(([k, v]) => {
          const t = bitableFieldToText(v);
          return t ? `${k}：${t}` : '';
        })
        .filter(Boolean);
      return `${idx + 1}. ${cells.join('；') || '（空行）'}`;
    });
    const more = recs?.has_more ? `\n（只读了前 ${items.length} 条）` : '';
    parts.push(`【数据表：${table.name || table.table_id}】\n${lines.join('\n') || '（没有记录）'}${more}`);
  }
  if (tables.length > MAX_BITABLE_TABLES) {
    parts.push(`（还有 ${tables.length - MAX_BITABLE_TABLES} 个数据表没读）`);
  }
  return { title: '', content: parts.join('\n\n') };
}

async function readByKind(request, kind, token, link) {
  if (kind === 'docx') return readDocx(request, token);
  if (kind === 'sheet') return readSheet(request, token, link);
  if (kind === 'bitable') return readBitable(request, token, link);
  const e = new Error('unsupported');
  e.feishuReason = 'unsupported';
  throw e;
}

/** 读一个链接。成功返回 { ok, kind, title, content }，失败返回 { ok:false, kind, reason, hint }。 */
export async function readFeishuDocLink(request, link) {
  let kind = link.kind;
  try {
    if (kind === 'doc') {
      return { ok: false, kind, reason: 'unsupported', hint: describeDocReadFailure('doc', 'unsupported') };
    }
    if (kind === 'wiki') {
      let node;
      try {
        const data = await callApi(request, {
          method: 'GET',
          url: '/open-apis/wiki/v2/spaces/get_node',
          params: { token: link.token },
        });
        node = data?.node || {};
      } catch (err) {
        const reason = err?.feishuReason || 'error';
        return { ok: false, kind: 'wiki', reason, hint: describeDocReadFailure('wiki', reason) };
      }
      const objType = String(node.obj_type || '');
      const mapped = objType === 'docx' ? 'docx' : objType === 'sheet' ? 'sheet' : objType === 'bitable' ? 'bitable' : '';
      if (!mapped) {
        return {
          ok: false,
          kind: objType === 'doc' ? 'doc' : 'wiki',
          reason: 'unsupported',
          hint: describeDocReadFailure(objType === 'doc' ? 'doc' : 'wiki', 'unsupported'),
        };
      }
      kind = mapped;
      const res = await readByKind(request, mapped, String(node.obj_token || ''), link);
      return { ok: true, kind, viaWiki: true, title: res.title || String(node.title || ''), content: res.content };
    }
    const res = await readByKind(request, kind, link.token, link);
    return { ok: true, kind, title: res.title, content: res.content };
  } catch (err) {
    const reason = err?.feishuReason || 'error';
    return { ok: false, kind, reason, hint: describeDocReadFailure(kind, reason) };
  }
}

/**
 * 读出一段文字里提到的所有飞书文档。
 * 返回 { promptSection, hints, readCount, failedCount, linkCount }：
 *   promptSection 直接拼进给 AI 的提示词；hints 是要告诉发消息的人的话（读不到时）。
 */
export async function readLinkedFeishuDocs(request, text, options = {}) {
  const maxDocs = options.maxDocs ?? DEFAULT_MAX_DOCS;
  const maxPerDoc = options.maxCharsPerDoc ?? DEFAULT_MAX_CHARS_PER_DOC;
  const maxTotal = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const links = extractFeishuDocLinks(text);
  if (links.length === 0 || typeof request !== 'function') {
    return { promptSection: '', hints: [], readCount: 0, failedCount: 0, linkCount: links.length };
  }
  const sections = [];
  const hints = [];
  let used = 0;
  let readCount = 0;
  let failedCount = 0;
  for (const link of links.slice(0, maxDocs)) {
    const res = await readFeishuDocLink(request, link);
    if (!res.ok) {
      failedCount += 1;
      if (!hints.includes(res.hint)) hints.push(res.hint);
      continue;
    }
    const budget = Math.max(500, Math.min(maxPerDoc, maxTotal - used));
    const clipped = clip(res.content.trim() || '（内容为空）', budget);
    used += clipped.text.length;
    readCount += 1;
    const label = DOC_KIND_LABELS[res.kind] || '文档';
    const title = res.title ? `「${res.title}」` : '';
    sections.push(`【${label}${title}】链接：${link.url}\n${clipped.text}`);
    if (used >= maxTotal) break;
  }
  if (links.length > maxDocs) {
    hints.push(`一次最多读 ${maxDocs} 个文档，后面 ${links.length - maxDocs} 个没读。`);
  }
  const promptSection =
    sections.length > 0
      ? `以下是用户消息里飞书文档的正文（机器人已用飞书开放接口读出，可直接引用）：\n\n${sections.join('\n\n')}`
      : '';
  return { promptSection, hints, readCount, failedCount, linkCount: links.length };
}

/* ------------------------------------------------------------------ */
/* 合并转发聊天记录                                                    */
/* ------------------------------------------------------------------ */

function parsePostText(content) {
  const block =
    content?.zh_cn ||
    content?.en_us ||
    (Array.isArray(content?.content) ? content : null) ||
    Object.values(content || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.content));
  if (!block) return '';
  const lines = [];
  if (block.title) lines.push(String(block.title));
  for (const row of block.content || []) {
    if (!Array.isArray(row)) continue;
    const line = row
      .map((node) => {
        if (!node || typeof node !== 'object') return '';
        if (node.tag === 'text') return node.text || '';
        if (node.tag === 'a') return node.href ? `${node.text || ''}(${node.href})` : node.text || '';
        if (node.tag === 'at') return `@${node.user_name || '某人'}`;
        if (node.tag === 'img') return '[图片]';
        if (node.tag === 'code_block') return node.text || '';
        return node.text || '';
      })
      .join('');
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n');
}

function describeSubMessage(item) {
  const type = String(item?.msg_type || '');
  let content = {};
  try {
    content = JSON.parse(item?.body?.content || '{}');
  } catch {
    content = {};
  }
  if (type === 'text') return String(content.text || '').replace(/@_user_\d+/g, '@某人');
  if (type === 'post') return parsePostText(content);
  if (type === 'image') return '[图片]';
  if (type === 'file') return `[文件：${content.file_name || '附件'}]`;
  if (type === 'audio') return '[语音]';
  if (type === 'media') return `[视频：${content.file_name || ''}]`;
  if (type === 'sticker') return '[表情]';
  if (type === 'interactive') return '[卡片消息]';
  if (type === 'merge_forward') return '[又一段合并转发的聊天记录]';
  if (type === 'share_chat') return '[群名片]';
  if (type === 'share_user') return '[个人名片]';
  if (type === 'system') return '';
  return `[${type || '未知'}消息]`;
}

function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 把「获取指定消息的内容」接口对合并转发消息返回的 items 排成一段聊天记录。
 * 发言人用「成员1 / 成员2…」区分（不额外查通讯录），机器人标成「机器人」。
 */
export function formatMergeForwardTranscript(items, { rootMessageId = '', maxChars = MAX_TRANSCRIPT_CHARS } = {}) {
  const list = Array.isArray(items) ? items : [];
  const subs = list.filter((it) => it && it.message_id !== rootMessageId && (!rootMessageId || it.upper_message_id === rootMessageId || !it.upper_message_id));
  const speakers = new Map();
  const lines = [];
  for (const it of subs) {
    if (it.msg_type === 'merge_forward' && it.message_id === rootMessageId) continue;
    const text = describeSubMessage(it).trim();
    if (!text) continue;
    const senderType = String(it?.sender?.sender_type || it?.sender?.id_type || '');
    const senderId = String(it?.sender?.id || '');
    let who;
    if (senderType === 'app' || senderType === 'bot') {
      who = '机器人';
    } else {
      if (!speakers.has(senderId)) speakers.set(senderId, `成员${speakers.size + 1}`);
      who = speakers.get(senderId);
    }
    const time = formatTime(it.create_time);
    lines.push(`${time ? `[${time}] ` : ''}${who}：${text}`);
  }
  const body = clip(lines.join('\n'), maxChars).text;
  return { transcript: body, messageCount: lines.length, speakerCount: speakers.size };
}

/** 读一条合并转发消息，返回 { ok, transcript, messageCount } 或 { ok:false, reason, hint }。 */
export async function readMergeForwardMessage(request, messageId) {
  const mid = String(messageId || '').trim();
  if (!mid || typeof request !== 'function') {
    return { ok: false, reason: 'error', hint: '这段合并转发的聊天记录没读出来。' };
  }
  try {
    const data = await callApi(request, {
      method: 'GET',
      url: `/open-apis/im/v1/messages/${encodeURIComponent(mid)}`,
      params: { user_id_type: 'open_id' },
    });
    const items = Array.isArray(data?.items) ? data.items : [];
    const root = items.find((it) => it?.message_id === mid);
    if (root && root.msg_type && root.msg_type !== 'merge_forward') {
      return { ok: false, reason: 'not_merge_forward', items };
    }
    const res = formatMergeForwardTranscript(items, { rootMessageId: mid });
    if (res.messageCount === 0) {
      return { ok: false, reason: 'empty', hint: '这段合并转发里没有我能读的文字内容。' };
    }
    return { ok: true, ...res };
  } catch (err) {
    const reason = err?.feishuReason || 'error';
    const hint =
      reason === 'no_scope'
        ? `这个机器人还没开通读聊天记录的权限，需要负责人在飞书开放平台给它开通「${REQUIRED_SCOPE_LABELS.message}」并发布一次新版本。`
        : reason === 'no_access'
          ? '群里转发的聊天记录我读不到（飞书只允许机器人读群里@它的消息），可以私聊转发给我。'
          : reason === 'not_found'
            ? '这段聊天记录已被删除或撤回，读不到了。'
            : '这段合并转发的聊天记录没读出来，稍后再试一次。';
    return { ok: false, reason, hint };
  }
}

/** 读一条普通消息（引用回复时取被引用的那条），返回 { ok, msgType, text, items }。 */
export async function readQuotedMessage(request, messageId) {
  const mid = String(messageId || '').trim();
  if (!mid || typeof request !== 'function') return { ok: false, reason: 'error' };
  try {
    const data = await callApi(request, {
      method: 'GET',
      url: `/open-apis/im/v1/messages/${encodeURIComponent(mid)}`,
      params: { user_id_type: 'open_id' },
    });
    const items = Array.isArray(data?.items) ? data.items : [];
    const root = items.find((it) => it?.message_id === mid) || items[0];
    if (!root) return { ok: false, reason: 'not_found' };
    return { ok: true, msgType: String(root.msg_type || ''), text: describeSubMessage(root), items };
  } catch (err) {
    return { ok: false, reason: err?.feishuReason || 'error' };
  }
}
