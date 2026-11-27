// 读飞书文档 / 知识库 / 电子表格 / 多维表格 / 合并转发 的回放测试。
// 接口返回按飞书开放平台官方文档的响应体格式构造（code/msg/data），错误按 SDK 抛出的 axios 错误形状构造。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeishuAgyBot } from '../src/bot.mjs';
import { extractIncomingMessage } from '../src/feishu.mjs';
import {
  classifyFeishuApiError,
  extractFeishuDocLinks,
  formatMergeForwardTranscript,
  readLinkedFeishuDocs,
  readMergeForwardMessage,
} from '../src/infra/feishu-doc-reader.mjs';
import { createNoopLogger } from '../src/logger.mjs';
import { BotStore } from '../src/store.mjs';

const DOCX = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr';
const WIKI = 'Wk1Wk2Wk3Wk4Wk5Wk6Wk7Wk8Wk';
const SHEET_OBJ = 'Sh1Sh2Sh3Sh4Sh5Sh6Sh7Sh8Sh';
const BASE = 'Bs1Bs2Bs3Bs4Bs5Bs6Bs7Bs8Bs';
const DENIED_DOCX = 'Dn1Dn2Dn3Dn4Dn5Dn6Dn7Dn8Dn';

function apiError(status, code, msg) {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, data: { code, msg } };
  return err;
}

/** 模拟 client.request：按官方文档的 URL 与响应体回放。 */
function createFakeOpenApi({ deniedScopes = false } = {}) {
  const calls = [];
  const request = async ({ method, url, params }) => {
    calls.push({ method, url, params });
    if (url === `/open-apis/docx/v1/documents/${DOCX}/raw_content`) {
      return { code: 0, msg: 'success', data: { content: '项目周报\n本周完成：登录模块重构。随机校验串 ZX81-QQ42\n' } };
    }
    if (url === `/open-apis/docx/v1/documents/${DOCX}`) {
      return { code: 0, msg: 'success', data: { document: { document_id: DOCX, revision_id: 7, title: '周报 11 月第 4 周' } } };
    }
    if (url === `/open-apis/docx/v1/documents/${DENIED_DOCX}/raw_content`) {
      throw apiError(403, 1770032, 'forbidden');
    }
    if (url === '/open-apis/wiki/v2/spaces/get_node') {
      return {
        code: 0,
        msg: 'success',
        data: { node: { space_id: '7100', node_token: WIKI, obj_token: SHEET_OBJ, obj_type: 'sheet', title: '排期表', has_child: false } },
      };
    }
    if (url === `/open-apis/sheets/v3/spreadsheets/${SHEET_OBJ}/sheets/query`) {
      if (deniedScopes) {
        throw apiError(400, 99991672, 'Access denied. One of the following scopes is required: [sheets:spreadsheet:readonly]');
      }
      return {
        code: 0,
        msg: 'success',
        data: {
          sheets: [
            {
              sheet_id: 'a1b2c3',
              title: '排期',
              index: 0,
              hidden: false,
              grid_properties: { frozen_row_count: 0, frozen_column_count: 0, row_count: 3, column_count: 2 },
              resource_type: 'sheet',
            },
          ],
        },
      };
    }
    if (url === `/open-apis/sheets/v2/spreadsheets/${SHEET_OBJ}/values/${encodeURIComponent('a1b2c3!A1:Z3')}`) {
      return {
        code: 0,
        msg: 'success',
        data: {
          revision: 3,
          spreadsheetToken: SHEET_OBJ,
          valueRange: { majorDimension: 'ROWS', range: 'a1b2c3!A1:Z3', revision: 3, values: [['任务', '负责人'], ['支付回调', '王五'], [null, null]] },
        },
      };
    }
    if (url === `/open-apis/bitable/v1/apps/${BASE}/tables`) {
      return { code: 0, msg: 'success', data: { has_more: false, page_token: '', total: 1, items: [{ table_id: 'tblAbc123', revision: 5, name: '缺陷表' }] } };
    }
    if (url === `/open-apis/bitable/v1/apps/${BASE}/tables/tblAbc123/records`) {
      return {
        code: 0,
        msg: 'success',
        data: {
          has_more: false,
          total: 1,
          items: [{ record_id: 'recX1', fields: { 标题: '导出按钮无响应', 状态: '待处理', 负责人: [{ id: 'ou_x', name: '李四' }] } }],
        },
      };
    }
    if (url === '/open-apis/im/v1/messages/om_mf_1') {
      return {
        code: 0,
        msg: 'success',
        data: {
          items: [
            { message_id: 'om_mf_1', msg_type: 'merge_forward', create_time: '1764200000000', body: { content: 'Merged and Forwarded Message' }, sender: { id: 'ou_fwd', id_type: 'open_id', sender_type: 'user' } },
            { message_id: 'om_s1', upper_message_id: 'om_mf_1', msg_type: 'text', create_time: '1764100000000', body: { content: JSON.stringify({ text: '线上导出报 500 了' }) }, sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user' } },
            { message_id: 'om_s2', upper_message_id: 'om_mf_1', msg_type: 'post', create_time: '1764100060000', body: { content: JSON.stringify({ title: '', content: [[{ tag: 'text', text: '我看日志是空指针 ' }, { tag: 'a', text: '日志', href: 'https://example.com/log' }]] }) }, sender: { id: 'ou_b', id_type: 'open_id', sender_type: 'user' } },
            { message_id: 'om_s3', upper_message_id: 'om_mf_1', msg_type: 'image', create_time: '1764100120000', body: { content: JSON.stringify({ image_key: 'img_v3_x' }) }, sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user' } },
            { message_id: 'om_s4', upper_message_id: 'om_mf_1', msg_type: 'text', create_time: '1764100180000', body: { content: JSON.stringify({ text: '已登记' }) }, sender: { id: 'cli_bot', id_type: 'app_id', sender_type: 'app' } },
          ],
        },
      };
    }
    throw apiError(404, 1770002, 'not found');
  };
  return { request, calls };
}

test('extractFeishuDocLinks：识别云文档、知识库、表格、多维表格（含 table 参数），去重并忽略旧版以外的路径', () => {
  const links = extractFeishuDocLinks(
    `看下 https://abc.feishu.cn/docx/${DOCX} 和 https://abc.feishu.cn/wiki/${WIKI}?from=from_copylink，` +
      `表在 https://abc.feishu.cn/sheets/${SHEET_OBJ}?sheet=a1b2c3 ，缺陷在 https://abc.feishu.cn/base/${BASE}?table=tblAbc123&view=vewX。` +
      ` 重复 https://abc.feishu.cn/docx/${DOCX} 以及 https://abc.feishu.cn/drive/folder/xyz`,
  );
  assert.deepEqual(
    links.map((l) => [l.kind, l.token]),
    [
      ['docx', DOCX],
      ['wiki', WIKI],
      ['sheet', SHEET_OBJ],
      ['bitable', BASE],
    ],
  );
  assert.equal(links[2].sheetId, 'a1b2c3');
  assert.equal(links[3].tableId, 'tblAbc123');
});

test('readLinkedFeishuDocs：读出文档正文、知识库里的表格、多维表格记录，拼进提示词', async () => {
  const api = createFakeOpenApi();
  const res = await readLinkedFeishuDocs(
    api.request,
    `https://abc.feishu.cn/docx/${DOCX} https://abc.feishu.cn/wiki/${WIKI} https://abc.feishu.cn/base/${BASE}`,
  );
  assert.equal(res.readCount, 3);
  assert.equal(res.hints.length, 0);
  assert.match(res.promptSection, /ZX81-QQ42/);
  assert.match(res.promptSection, /周报 11 月第 4 周/);
  assert.match(res.promptSection, /支付回调\t王五/);
  assert.match(res.promptSection, /排期表/);
  assert.match(res.promptSection, /标题：导出按钮无响应；状态：待处理；负责人：李四/);
});

test('读不到时分两类说人话：文档没分享给机器人 / 机器人没开对应权限', async () => {
  const denied = await readLinkedFeishuDocs(createFakeOpenApi().request, `https://abc.feishu.cn/docx/${DENIED_DOCX}`);
  assert.equal(denied.readCount, 0);
  assert.match(denied.hints[0], /添加文档应用/);

  const noScope = await readLinkedFeishuDocs(createFakeOpenApi({ deniedScopes: true }).request, `https://abc.feishu.cn/wiki/${WIKI}`);
  assert.match(noScope.hints[0], /负责人在飞书开放平台给它开通「查看、评论和导出电子表格（sheets:spreadsheet:readonly）」/);

  const legacy = await readLinkedFeishuDocs(createFakeOpenApi().request, 'https://abc.feishu.cn/docs/doccnLegacy12345678');
  assert.match(legacy.hints[0], /旧版文档/);

  assert.equal(classifyFeishuApiError(apiError(400, 131006, 'permission denied')).reason, 'no_access');
  assert.equal(classifyFeishuApiError(apiError(400, 1310214, 'SpreadSheet Not Found')).reason, 'not_found');
  assert.equal(classifyFeishuApiError({ code: 99991672, msg: 'Access denied. scope required' }).reason, 'no_scope');
});

test('合并转发：按时间排成聊天记录，发言人匿名成「成员N」，机器人标出来', async () => {
  const api = createFakeOpenApi();
  const res = await readMergeForwardMessage(api.request, 'om_mf_1');
  assert.equal(res.ok, true);
  assert.equal(res.messageCount, 4);
  const lines = res.transcript.split('\n');
  assert.match(lines[0], /成员1：线上导出报 500 了$/);
  assert.match(lines[1], /成员2：我看日志是空指针 日志\(https:\/\/example\.com\/log\)$/);
  assert.match(lines[2], /成员1：\[图片\]$/);
  assert.match(lines[3], /机器人：已登记$/);
  assert.equal(formatMergeForwardTranscript([], { rootMessageId: 'x' }).messageCount, 0);
});

function setupBot(t, api) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-doc-read-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dataDir = path.join(tmpDir, 'data');
  const replies = [];
  const calls = [];
  const bot = new FeishuAgyBot({
    config: { ownerOpenId: 'ou_owner', accessMode: 'group_collab', enableCardKitStreaming: false, dataDir },
    store: new BotStore({ dataDir }),
    runner: {
      getQueueStatus: () => ({ running: false, activeTask: '空闲', queueLength: 0, maxQueueLength: 20 }),
      chat: async (params) => {
        calls.push(params);
        return { ok: true, reply: '已读完并回答', conversationId: 'c1' };
      },
    },
    scheduler: { getNextRunLabel: () => '-' },
    feishu: {
      getConnectionState: () => '已连接',
      downloadMessageAttachments: async () => ({ saved: [], skipped: [], paths: [] }),
      replyText: async (messageId, text) => {
        replies.push({ messageId, text });
        return { code: 0, data: { message_id: `om_r${replies.length}` } };
      },
      sendText: async (chatId, text) => {
        replies.push({ chatId, text });
        return { code: 0, data: { message_id: `om_s${replies.length}` } };
      },
      openApiRequest: api.request,
    },
    logger: createNoopLogger(),
    progressCardDelayMs: 60_000,
  });
  return { bot, replies, calls };
}

function p2pEvent({ messageType = 'text', content, messageId = 'om_in_1', parentId = '' }) {
  return extractIncomingMessage(
    {
      event_id: `ev_${messageId}`,
      sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user', tenant_key: 't' },
      message: { message_id: messageId, parent_id: parentId, root_id: parentId, chat_id: 'oc_p2p_owner', chat_type: 'p2p', message_type: messageType, content, mentions: [] },
    },
    'ou_bot',
  );
}

test('机器人回放：发文档链接 → AI 拿到正文；只发读不到的链接 → 只回一句怎么开权限，不白跑 AI', async (t) => {
  const api = createFakeOpenApi();
  const { bot, replies, calls } = setupBot(t, api);
  await bot.handleMessage(p2pEvent({ content: JSON.stringify({ text: `总结一下 https://abc.feishu.cn/docx/${DOCX}` }) }));
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /ZX81-QQ42/);
  assert.match(calls[0].prompt, /总结一下/);

  await bot.handleMessage(p2pEvent({ messageId: 'om_in_2', content: JSON.stringify({ text: `https://abc.feishu.cn/docx/${DENIED_DOCX}` }) }));
  assert.equal(calls.length, 1, '读不到的纯链接不调 AI');
  assert.match(replies.at(-1).text, /添加文档应用/);
});

test('机器人回放：私聊直接转发合并聊天记录 → AI 读到聊天内容并默认先概括', async (t) => {
  const api = createFakeOpenApi();
  const { bot, calls } = setupBot(t, api);
  const msg = p2pEvent({ messageType: 'merge_forward', messageId: 'om_mf_1', content: JSON.stringify({ content: 'Merged and Forwarded Message' }) });
  assert.equal(msg.msgType, 'merge_forward');
  await bot.handleMessage(msg);
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /线上导出报 500 了/);
  assert.match(calls[0].prompt, /概括要点/);
});

test('机器人回放：引用一条合并转发再 @ 机器人提问 → 读的是被引用的那段记录', async (t) => {
  const api = createFakeOpenApi();
  const { bot, calls } = setupBot(t, api);
  await bot.handleMessage(p2pEvent({ messageId: 'om_q1', parentId: 'om_mf_1', content: JSON.stringify({ text: '这段里谁在负责？' }) }));
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /引用的那段转发聊天记录/);
  assert.match(calls[0].prompt, /我看日志是空指针/);
});
