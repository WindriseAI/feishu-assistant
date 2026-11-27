import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  downloadAttachments,
  extractMessageAttachments,
  sanitizeFileName,
} from '../src/attachments.mjs';
import {
  BITABLE_SCHEMA_GUIDE,
  DEFAULT_FIELD_MAP,
  createBitableSync,
  mapStatusToLabel,
} from '../src/bitable.mjs';

test('extractMessageAttachments extracts pure image, file, and post multi-image messages', () => {
  const imgAtts = extractMessageAttachments({
    message_type: 'image',
    content: JSON.stringify({ image_key: 'img_v3_single' }),
  });
  assert.deepEqual(imgAtts, [
    { key: 'img_v3_single', type: 'image', fileName: 'img_v3_single.png' },
  ]);

  const fileAtts = extractMessageAttachments({
    message_type: 'file',
    content: JSON.stringify({ file_key: 'file_v3_log', file_name: 'crash.log' }),
  });
  assert.deepEqual(fileAtts, [
    { key: 'file_v3_log', type: 'file', fileName: 'crash.log' },
  ]);

  // Post rich text with multiple embedded images and duplicate keys
  const postAtts = extractMessageAttachments({
    message_type: 'post',
    content: JSON.stringify({
      title: '登录报错',
      content: [
        [
          { tag: 'text', text: '复现截图如下：' },
          { tag: 'img', image_key: 'img_post_1' },
        ],
        [
          { tag: 'img', image_key: 'img_post_2' },
          { tag: 'img', image_key: 'img_post_1' },
          { tag: 'file', file_key: 'file_post_1', file_name: 'trace.txt' },
        ],
      ],
    }),
  });
  assert.deepEqual(postAtts, [
    { key: 'img_post_1', type: 'image', fileName: 'img_post_1.png' },
    { key: 'img_post_2', type: 'image', fileName: 'img_post_2.png' },
    { key: 'file_post_1', type: 'file', fileName: 'trace.txt' },
  ]);

  // Multi-locale post wrapper
  const localePostAtts = extractMessageAttachments({
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        title: '报错',
        content: [[{ tag: 'img', image_key: 'img_zh_1' }]],
      },
    }),
  });
  assert.deepEqual(localePostAtts, [
    { key: 'img_zh_1', type: 'image', fileName: 'img_zh_1.png' },
  ]);

  // Invalid JSON should safely return empty array
  assert.deepEqual(
    extractMessageAttachments({ message_type: 'image', content: '{not-json' }),
    []
  );
});

test('sanitizeFileName neutralizes path traversal, Windows illegal chars, and reserved names', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('..\\..\\Windows\\evil:file*name?.png'), 'evil_file_name_.png');
  assert.equal(sanitizeFileName('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFileName('aux'), '_aux');
  assert.equal(sanitizeFileName('trailing...   '), 'trailing');
  assert.equal(sanitizeFileName('../../../..', 'safe.bin'), 'safe.bin');
});

test('downloadAttachments supports writeFile, Stream, Buffer, Response and enforces limits & path safety', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-att-test-'));
  try {
    const calls = [];
    const client = {
      im: {
        v1: {
          messageResource: {
            async get(req) {
              calls.push(req);
              const { file_key: key } = req.path;
              if (key === 'k_writefile') {
                return {
                  async writeFile(target) {
                    await fs.writeFile(target, Buffer.from('hello-writefile'));
                  },
                };
              }
              if (key === 'k_stream') {
                return Readable.from([Buffer.from('hello-'), Buffer.from('stream')]);
              }
              if (key === 'k_buffer') {
                return Buffer.from('hello-buffer');
              }
              if (key === 'k_response') {
                return new Response('hello-response', {
                  status: 200,
                  headers: { 'content-type': 'image/jpeg' },
                });
              }
              if (key === 'k_toolarge') {
                return Readable.from([Buffer.alloc(1024, 65), Buffer.alloc(1024, 66)]);
              }
              throw new Error('unexpected key');
            },
          },
        },
      },
    };

    const result = await downloadAttachments({
      client,
      messageId: 'om_test_001',
      outputDir: tmpDir,
      maxBytesPerFile: 1500,
      maxFiles: 5,
      attachments: [
        { key: 'k_writefile', type: 'file', fileName: '..\\..\\bad:name?.txt' },
        { key: 'k_stream', type: 'image', fileName: 'shot.png' },
        { key: 'k_buffer', type: 'file', fileName: 'buf.log' },
        { key: 'k_response', type: 'image', fileName: 'photo' },
        { key: 'k_toolarge', type: 'file', fileName: 'huge.bin' },
        { key: 'k_over_maxfiles', type: 'image', fileName: 'sixth.png' },
      ],
    });

    assert.equal(result.saved.length, 4);
    assert.equal(result.skipped.length, 2);

    // Verify all saved files exist inside tmpDir with sanitized names and exact contents
    const byKey = new Map(result.saved.map((item) => [item.key, item]));

    assert.equal(byKey.get('k_writefile').fileName, 'bad_name_.txt');
    assert.equal(path.dirname(byKey.get('k_writefile').localPath), tmpDir);
    assert.equal(await fs.readFile(byKey.get('k_writefile').localPath, 'utf8'), 'hello-writefile');
    assert.equal(byKey.get('k_writefile').bytes, Buffer.byteLength('hello-writefile'));

    assert.equal(await fs.readFile(byKey.get('k_stream').localPath, 'utf8'), 'hello-stream');
    assert.equal(await fs.readFile(byKey.get('k_buffer').localPath, 'utf8'), 'hello-buffer');
    assert.equal(byKey.get('k_response').fileName, 'photo.jpg');
    assert.equal(await fs.readFile(byKey.get('k_response').localPath, 'utf8'), 'hello-response');

    // Verify skipped reasons
    const skippedByKey = new Map(result.skipped.map((item) => [item.key, item.reason]));
    assert.match(skippedByKey.get('k_toolarge'), /FILE_TOO_LARGE/);
    assert.match(skippedByKey.get('k_over_maxfiles'), /exceeds_max_files/);

    // Ensure the 6th attachment never triggered an API call
    assert.equal(calls.length, 5);

    // Ensure no leftover temp files remain
    const filesInDir = await fs.readdir(tmpDir);
    assert.equal(filesInDir.filter((f) => f.startsWith('.tmp-')).length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createBitableSync returns safe no-op instance when appToken or tableId is missing', async () => {
  const noop = createBitableSync({ appToken: '', tableId: 'tbl_1' });
  assert.equal(noop.enabled, false);
  assert.deepEqual(await noop.fetchPendingBugs(), []);
  assert.deepEqual(await noop.upsertBugRecord({ id: 'BUG-1', description: 'test' }), {
    ok: false,
    enabled: false,
    skipped: true,
    action: 'noop',
    recordId: null,
  });
  assert.deepEqual(await noop.updateBugStatus('rec_1', { status: 'fixed' }), {
    ok: false,
    enabled: false,
    skipped: true,
    action: 'noop',
    recordId: 'rec_1',
  });
});

test('Bitable fetchPendingBugs paginates, normalizes fields, and respects custom fieldMap', async () => {
  const listCalls = [];
  const client = {
    bitable: {
      v1: {
        appTableRecord: {
          async list(req) {
            listCalls.push(req);
            if (!req.params.page_token) {
              return {
                code: 0,
                data: {
                  has_more: true,
                  page_token: 'page_2',
                  items: [
                    {
                      record_id: 'rec_1',
                      fields: {
                        标题: '支付超时',
                        详情: [{ text: '点击支付', type: 'text' }, { text: '无响应', type: 'text' }],
                        状态: '待分析',
                        反馈人: [{ name: '张三' }],
                        严重程度: 'P0',
                      },
                    },
                    {
                      record_id: 'rec_skip',
                      fields: {
                        标题: '已解决旧单',
                        详情: '不应返回',
                        状态: '已修复',
                      },
                    },
                  ],
                },
              };
            }
            return {
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    record_id: 'rec_2',
                    fields: {
                      标题: '列表白屏',
                      详情: '刷新后白屏',
                      状态: '待分析',
                      反馈人: '李四',
                      严重程度: 'P1',
                    },
                  },
                ],
              },
            };
          },
        },
      },
    },
  };

  const sync = createBitableSync({
    client,
    appToken: 'app_test',
    tableId: 'tbl_test',
    fieldMap: { description: '详情' },
  });

  assert.equal(sync.enabled, true);
  const bugs = await sync.fetchPendingBugs({ statusValue: '待分析', pageSize: 20 });

  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[0].params.filter, 'CurrentValue.[状态]="待分析"');
  assert.equal(listCalls[1].params.page_token, 'page_2');

  assert.equal(bugs.length, 2);
  assert.deepEqual(
    bugs.map(({ recordId, title, description, reporter, severity }) => ({
      recordId,
      title,
      description,
      reporter,
      severity,
    })),
    [
      {
        recordId: 'rec_1',
        title: '支付超时',
        description: '点击支付无响应',
        reporter: '张三',
        severity: 'P0',
      },
      {
        recordId: 'rec_2',
        title: '列表白屏',
        description: '刷新后白屏',
        reporter: '李四',
        severity: 'P1',
      },
    ]
  );
  assert.ok(bugs[0].rawFields);
});

test('Bitable upsertBugRecord creates/updates records and maps Chinese statuses', async () => {
  const createdPayloads = [];
  const updatedPayloads = [];

  const client = {
    bitable: {
      v1: {
        appTableRecord: {
          async create(req) {
            createdPayloads.push(req);
            return { code: 0, data: { record: { record_id: 'rec_new_1' } } };
          },
          async update(req) {
            updatedPayloads.push(req);
            return { code: 0, data: { record: { record_id: req.path.record_id } } };
          },
        },
      },
    },
  };

  const sync = createBitableSync({
    client,
    appToken: 'app_demo',
    tableId: 'tbl_demo',
  });

  // Verify all required Chinese status mappings
  assert.equal(mapStatusToLabel('queued'), '排队中');
  assert.equal(mapStatusToLabel('analyzing'), '分析中');
  assert.equal(mapStatusToLabel('pending_approval'), '待审批');
  assert.equal(mapStatusToLabel('reported'), '已汇报');
  assert.equal(mapStatusToLabel('approved'), '已批准');
  assert.equal(mapStatusToLabel('fixing'), '修改中');
  assert.equal(mapStatusToLabel('fixed'), '已修复');
  assert.equal(mapStatusToLabel('skipped'), '已跳过');
  assert.equal(mapStatusToLabel('failed'), '失败');

  // Create new bug
  const createRes = await sync.upsertBugRecord({
    bugId: 'BUG-101',
    description: '登录态失效未跳转',
    status: 'queued',
    updatedAt: 1732500000000,
  });
  assert.deepEqual(createRes, {
    ok: true,
    enabled: true,
    action: 'created',
    recordId: 'rec_new_1',
  });
  assert.equal(createdPayloads.length, 1);
  assert.deepEqual(createdPayloads[0].data.fields, {
    [DEFAULT_FIELD_MAP.bugId]: 'BUG-101',
    [DEFAULT_FIELD_MAP.description]: '登录态失效未跳转',
    [DEFAULT_FIELD_MAP.status]: '排队中',
    [DEFAULT_FIELD_MAP.updatedAt]: 1732500000000,
  });

  // Update existing bug via upsertBugRecord
  const updateRes = await sync.upsertBugRecord({
    bitableRecordId: 'rec_new_1',
    bugId: 'BUG-101',
    status: 'fixed',
    rootCause: 'token 刷新后未重置 interceptor',
    fixPlan: '刷新成功后重放原请求',
    files: ['src/auth.mjs', 'src/http.mjs'],
    branch: 'fix/bug-101',
    updatedAt: 1732500099000,
  });
  assert.deepEqual(updateRes, {
    ok: true,
    enabled: true,
    action: 'updated',
    recordId: 'rec_new_1',
  });
  assert.equal(updatedPayloads.length, 1);
  assert.equal(updatedPayloads[0].path.record_id, 'rec_new_1');
  assert.deepEqual(updatedPayloads[0].data.fields, {
    [DEFAULT_FIELD_MAP.bugId]: 'BUG-101',
    [DEFAULT_FIELD_MAP.status]: '已修复',
    [DEFAULT_FIELD_MAP.rootCause]: 'token 刷新后未重置 interceptor',
    [DEFAULT_FIELD_MAP.fixPlan]: '刷新成功后重放原请求',
    [DEFAULT_FIELD_MAP.files]: 'src/auth.mjs\nsrc/http.mjs',
    [DEFAULT_FIELD_MAP.branch]: 'fix/bug-101',
    [DEFAULT_FIELD_MAP.updatedAt]: 1732500099000,
  });

  // Update status directly via updateBugStatus
  const statusRes = await sync.updateBugStatus('rec_new_1', {
    status: 'reported',
    fixPlan: '已推送审批卡片',
    updatedAt: 1732500123000,
  });
  assert.equal(statusRes.ok, true);
  assert.equal(updatedPayloads[1].data.fields[DEFAULT_FIELD_MAP.status], '已汇报');
  assert.equal(updatedPayloads[1].data.fields[DEFAULT_FIELD_MAP.fixPlan], '已推送审批卡片');
});

test('Bitable retries on 429 rate-limit and degrades gracefully without throwing on persistent API errors', async () => {
  const warnings = [];
  const delays = [];
  let updateAttempts = 0;

  const client = {
    bitable: {
      v1: {
        appTableRecord: {
          async update() {
            updateAttempts += 1;
            if (updateAttempts <= 2) {
              const err = new Error('Too Many Requests');
              err.response = { status: 429, data: { code: 99991400, msg: 'frequency limit' } };
              throw err;
            }
            return { code: 0, data: { record: { record_id: 'rec_retry_ok' } } };
          },
          async list() {
            throw new Error('ECONNREFUSED bitable unavailable');
          },
        },
      },
    },
  };

  const sync = createBitableSync({
    client,
    appToken: 'app_retry',
    tableId: 'tbl_retry',
    logger: { warn: (msg) => warnings.push(msg) },
    retry: {
      maxRetries: 3,
      baseDelayMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  });

  // 429 succeeds on 3rd attempt
  const retryRes = await sync.updateBugStatus('rec_retry_ok', { status: 'analyzing' });
  assert.equal(retryRes.ok, true);
  assert.equal(updateAttempts, 3);
  assert.deepEqual(delays, [10, 20]);

  // Persistent error degrades safely instead of throwing
  const rows = await sync.fetchPendingBugs();
  assert.deepEqual(rows, []);
  assert.ok(warnings.some((w) => w.includes('fetchPendingBugs failed')));

  // Schema guide sanity check
  assert.ok(Array.isArray(BITABLE_SCHEMA_GUIDE.fields));
  assert.ok(BITABLE_SCHEMA_GUIDE.fields.length >= 10);
});
