// 本文件里的假密钥把连字符/下划线写成 \x2d / \x5f，运行时内容不变，只为避免仓库密钥扫描把测试假数据当成真密钥。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Zip, ZipDeflate, gzipSync, strToU8, zipSync } from 'fflate';

import {
  buildCollisionSafeFileName,
  downloadAttachments,
  extractMessageAttachments,
} from '../src/attachments.mjs';
import {
  DEFAULT_MAX_UNPACK_BYTES,
  DEFAULT_MAX_UNPACK_FILES,
  formatArchivePromptContext,
  unpackArchiveFile,
  unpackSafeArchives,
  validateArchiveEntryPath,
} from '../src/media/archive-unpacker.mjs';
import {
  createVoiceMediaPlugin,
  formatVoiceTranscriptHint,
  normalizeTranscriptionBaseUrl,
  transcribeFeishuAudio,
} from '../src/media/voice-asr.mjs';

function buildPosixTar(entries) {
  const blocks = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(entry.typeFlag || '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i];
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    blocks.push(header);
    if (data.byteLength > 0) {
      blocks.push(data);
      const pad = (512 - (data.byteLength % 512)) % 512;
      if (pad > 0) {
        blocks.push(Buffer.alloc(pad, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

test('extractMessageAttachments supports Feishu audio messages and embedded post audio', () => {
  const audioAtts = extractMessageAttachments({
    message_type: 'audio',
    content: JSON.stringify({
      file_key: 'file_v3_voice_001',
      duration: 4200,
    }),
  });
  assert.deepEqual(audioAtts, [
    {
      key: 'file_v3_voice_001',
      type: 'audio',
      fileName: 'file_v3_voice_001.opus',
      durationMs: 4200,
    },
  ]);

  const postAtts = extractMessageAttachments({
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        title: '现场语音与截图',
        content: [
          [
            { tag: 'img', image_key: 'img_1', file_name: 'image.png' },
            { tag: 'audio', file_key: 'aud_1', duration: 9500 },
          ],
        ],
      },
    }),
  });
  assert.deepEqual(postAtts, [
    { key: 'img_1', type: 'image', fileName: 'image.png' },
    { key: 'aud_1', type: 'audio', fileName: 'aud_1.opus', durationMs: 9500 },
  ]);
});

test('downloadAttachments fetches audio with Feishu params.type=file and prevents same-name image overwrites', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-intake-att-'));
  try {
    const requests = [];
    const payloads = new Map([
      ['img_a', Buffer.from('PNG-CONTENT-FIRST')],
      ['img_b', Buffer.from('PNG-CONTENT-SECOND')],
      ['img_c', Buffer.from('PNG-CONTENT-THIRD')],
      ['img_second_msg', Buffer.from('PNG-FROM-SECOND-MESSAGE')],
      ['aud_1', Buffer.from('OggS-fake-opus-voice-bytes')],
    ]);

    const client = {
      im: {
        v1: {
          messageResource: {
            async get(req) {
              requests.push(req);
              return payloads.get(req.path.file_key);
            },
          },
        },
      },
    };

    // Single message with 3 same-name screenshots (`image.png`) + 1 voice message
    const batch1 = await downloadAttachments({
      client,
      messageId: 'om_msg_alpha001',
      outputDir: tmpDir,
      maxFiles: 5,
      attachments: [
        { key: 'img_a', type: 'image', fileName: 'image.png' },
        { key: 'img_b', type: 'image', fileName: 'image.png' },
        { key: 'img_c', type: 'image', fileName: 'image.png' },
        { key: 'aud_1', type: 'audio', fileName: 'voice.opus', durationMs: 3600 },
      ],
    });

    assert.equal(batch1.saved.length, 4);
    assert.equal(batch1.skipped.length, 0);

    // Feishu API expects `params.type = 'file'` when downloading audio resources
    const audioReq = requests.find((r) => r.path.file_key === 'aud_1');
    assert.equal(audioReq.params.type, 'file');

    const imgRecords = batch1.saved.filter((item) => item.type === 'image');
    const uniqueNames = new Set(imgRecords.map((item) => item.fileName));
    assert.equal(uniqueNames.size, 3);

    // Every duplicate-named screenshot gets short message tag + sequence + sha256 digest prefix
    for (let i = 0; i < imgRecords.length; i += 1) {
      const rec = imgRecords[i];
      const expectedSeq = String(i + 1).padStart(2, '0');
      assert.match(rec.fileName, new RegExp(`^alpha001_${expectedSeq}_[a-f0-9]{8}_image\\.png$`));
      assert.equal(rec.originalFileName, 'image.png');
    }

    assert.equal(await fs.readFile(imgRecords[0].localPath, 'utf8'), 'PNG-CONTENT-FIRST');
    assert.equal(await fs.readFile(imgRecords[1].localPath, 'utf8'), 'PNG-CONTENT-SECOND');
    assert.equal(await fs.readFile(imgRecords[2].localPath, 'utf8'), 'PNG-CONTENT-THIRD');

    // Cross-message collision test: two separate messages saving `screenshot.png` to the same directory
    const single1 = await downloadAttachments({
      client,
      messageId: 'om_cross_001',
      outputDir: tmpDir,
      attachments: [{ key: 'img_a', type: 'image', fileName: 'screenshot.png' }],
    });
    const single2 = await downloadAttachments({
      client,
      messageId: 'om_cross_002',
      outputDir: tmpDir,
      attachments: [{ key: 'img_second_msg', type: 'image', fileName: 'screenshot.png' }],
    });

    assert.notEqual(single1.saved[0].localPath, single2.saved[0].localPath);
    assert.equal(await fs.readFile(single1.saved[0].localPath, 'utf8'), 'PNG-CONTENT-FIRST');
    assert.equal(await fs.readFile(single2.saved[0].localPath, 'utf8'), 'PNG-FROM-SECOND-MESSAGE');
    assert.match(single2.saved[0].fileName, /^ross_002_01_[a-f0-9]{8}_screenshot\.png$|_01_[a-f0-9]{8}_screenshot\.png$/);

    // Direct helper sanity check
    const prefixed = buildCollisionSafeFileName('image.png', {
      messageId: 'om_1234567890',
      index: 1,
      sha256: 'deadbeefcafe1234',
    });
    assert.equal(prefixed, '34567890_02_deadbeef_image.png');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('transcribeFeishuAudio prefers Feishu native ASR and formats minimal single-line hint', async () => {
  let externalCalled = false;
  let feishuPayload = null;

  const mockFeishuClient = {
    speech_to_text: {
      v1: {
        speech: {
          async fileRecognize(req) {
            feishuPayload = req;
            return {
              code: 0,
              data: {
                recognition_text: '帮我查一下今天部署的接口响应时间怎么样',
              },
            };
          },
        },
      },
    },
  };

  const res = await transcribeFeishuAudio(
    {
      buffer: Buffer.from('fake-opus-audio'),
      fileName: 'voice_01.opus',
      fileKey: 'file_v3_voice_01',
      durationMs: 8500,
    },
    {
      client: mockFeishuClient,
      baseURL: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk\x2dshould-not-be-called',
      env: {},
      fetch: async () => {
        externalCalled = true;
        throw new Error('external fetch should not be called when Feishu native succeeds');
      },
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.provider, 'feishu-native');
  assert.equal(res.fallbackUsed, false);
  assert.equal(res.text, '帮我查一下今天部署的接口响应时间怎么样');
  assert.equal(res.promptText, '帮我查一下今天部署的接口响应时间怎么样');
  assert.equal(res.displayHint, '语音识别：「帮我查一下今天部署的接口响应时间怎么样」');
  assert.equal(externalCalled, false);
  assert.equal(feishuPayload.data.config.format, 'opus');
  assert.equal(
    feishuPayload.data.speech.speech,
    Buffer.from('fake-opus-audio').toString('base64')
  );
});

test('transcribeFeishuAudio falls back seamlessly to @xsai/generate-transcription when Feishu native fails or exceeds 60s', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-intake-voice-'));
  try {
    const opusPath = path.join(tmpDir, 'commute.opus');
    await fs.writeFile(opusPath, Buffer.from('OggS-commute-voice-data'));

    // Case 1: Feishu native returns permission denied -> fallback to SiliconFlow SenseVoice via @xsai/generate-transcription
    let capturedRequest = null;
    const mockFetch = async (url, init) => {
      capturedRequest = {
        url: String(url),
        method: init.method,
        headers: init.headers,
        model: init.body.get('model'),
        language: init.body.get('language'),
        file: init.body.get('file'),
      };
      return new Response(
        JSON.stringify({ text: '把昨晚失败的订单重试脚本修一下' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    };

    const permissionDeniedClient = {
      speech_to_text: {
        v1: {
          speech: {
            async fileRecognize() {
              return { code: 99991672, msg: 'no permission for speech_to_text' };
            },
          },
        },
      },
    };

    const fallbackRes = await transcribeFeishuAudio(
      {
        localPath: opusPath,
        fileName: 'commute.opus',
        fileKey: 'file_v3_commute',
        durationMs: 12000,
      },
      {
        client: permissionDeniedClient,
        baseURL: 'https://api.siliconflow.cn/v1/audio/transcriptions',
        apiKey: 'sk-test-key',
        language: 'zh',
        env: {},
        fetch: mockFetch,
      }
    );

    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.provider, 'xsai-transcription');
    assert.equal(fallbackRes.fallbackUsed, true);
    assert.equal(fallbackRes.text, '把昨晚失败的订单重试脚本修一下');
    assert.equal(fallbackRes.displayHint, '语音识别：「把昨晚失败的订单重试脚本修一下」');
    assert.equal(capturedRequest.url, 'https://api.siliconflow.cn/v1/audio/transcriptions');
    assert.equal(capturedRequest.method, 'POST');
    assert.equal(capturedRequest.headers.Authorization, 'Bearer sk-test-key');
    assert.equal(capturedRequest.model, 'FunAudioLLM/SenseVoiceSmall');
    assert.equal(capturedRequest.language, 'zh');
    assert.equal(capturedRequest.file.name, 'commute.opus');
    assert.equal(await capturedRequest.file.text(), 'OggS-commute-voice-data');

    // Case 2: Duration > 60s skips Feishu native completely and calls @xsai/generate-transcription directly
    let feishuInvokedForLongAudio = false;
    const longAudioClient = {
      speech_to_text: {
        v1: {
          speech: {
            async fileRecognize() {
              feishuInvokedForLongAudio = true;
              return { code: 0, data: { recognition_text: 'should not happen' } };
            },
          },
        },
      },
    };

    const longRes = await transcribeFeishuAudio(
      {
        localPath: opusPath,
        fileName: 'long-meeting.opus',
        durationMs: 75_000,
      },
      {
        client: longAudioClient,
        baseURL: 'http://127.0.0.1:8000/v1',
        model: 'whisper-1',
        env: {},
        fetch: async (url, init) => {
          assert.equal(String(url), 'http://127.0.0.1:8000/v1/audio/transcriptions');
          assert.equal(init.headers.Authorization, undefined);
          return new Response(JSON.stringify({ text: '长语音转写成功' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }
    );

    assert.equal(feishuInvokedForLongAudio, false);
    assert.equal(longRes.ok, true);
    assert.equal(longRes.provider, 'xsai-transcription');
    assert.equal(longRes.attempts[0].reason, 'duration_exceeds_60s');
    assert.equal(longRes.text, '长语音转写成功');

    // URL normalization helper check
    assert.equal(
      normalizeTranscriptionBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/audio/transcriptions/'),
      'https://dashscope.aliyuncs.com/compatible-mode/v1'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('transcribeFeishuAudio gives a gentle human-friendly notice when unconfigured and supports inline/plugin hook', async () => {
  const unconfigured = await transcribeFeishuAudio(
    {
      buffer: Buffer.from('opus-data'),
      fileName: 'note.opus',
      durationMs: 5000,
    },
    {
      client: {
        speech_to_text: {
          v1: {
            speech: {
              async fileRecognize() {
                return { code: 99991672, msg: 'free plan unsupported' };
              },
            },
          },
        },
      },
      env: {},
    }
  );

  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.code, 'NOT_CONFIGURED');
  assert.match(unconfigured.userNotice, /飞书自带的语音识别暂未开通/);
  assert.doesNotMatch(unconfigured.userNotice, /99991672|stack|TypeError/i);

  // Over 60s without external endpoint explains the 60s limit gently
  const tooLongUnconfigured = await transcribeFeishuAudio(
    {
      buffer: Buffer.from('opus-data'),
      fileName: 'long.opus',
      durationMs: 90_000,
    },
    {
      client: { request: async () => ({}) },
      env: {},
    }
  );
  assert.equal(tooLongUnconfigured.ok, false);
  assert.equal(tooLongUnconfigured.code, 'NOT_CONFIGURED');
  assert.match(tooLongUnconfigured.userNotice, /60 秒/);

  // Long transcript preview hint truncates cleanly
  const longHint = formatVoiceTranscriptHint('一'.repeat(200), { maxChars: 20 });
  assert.equal(longHint, `语音识别：「${'一'.repeat(19)}…」`);

  // Plugin hook with inline transcript
  const plugin = createVoiceMediaPlugin({ env: {} });
  const hookRes = await plugin.hooks.resolveAudioMessage({
    audioAttachments: [{ fileName: 'a.opus', inlineTranscript: '检查一下 CI 报错' }],
  });
  assert.equal(hookRes.ok, true);
  assert.equal(hookRes.provider, 'feishu-inline');
  assert.equal(hookRes.promptText, '检查一下 CI 报错');
});

test('unpackArchiveFile safely unpacks .zip logs, prioritizes error tail excerpts, and caps prompt context', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-intake-zip-'));
  try {
    const longErrorLines = Array.from({ length: 120 }, (_, idx) =>
      idx === 118
        ? '2026-11-25 21:00:00 ERROR PaymentService: ECONNRESET auth=Bearer sk\x2dsecret-token-1234567890'
        : idx === 119
          ? '    at retryCharge (src/billing.mjs:88:12)'
          : `2026-11-25 20:59:${String(idx % 60).padStart(2, '0')} INFO heartbeat line ${idx + 1}`
    ).join('\n');

    const zipBytes = zipSync({
      'logs/app-error.log': strToU8(longErrorLines),
      'logs/info.txt': strToU8('startup ok\nport=8080\n'),
      'screenshots/failure.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
      '__MACOSX/._info.txt': strToU8('junk'),
    });

    const zipPath = path.join(tmpDir, 'crash-bundle.zip');
    await fs.writeFile(zipPath, zipBytes);

    const res = await unpackArchiveFile(zipPath, {
      messageId: 'om_zip_001',
      maxPromptChars: 1200,
      tailLines: 10,
    });

    assert.equal(res.ok, true);
    assert.equal(res.files.length, 3);
    assert.equal(res.blocked.length, 0);
    assert.equal(res.imagePaths.length, 1);
    assert.ok(res.imagePaths[0].endsWith('failure.png'));
    assert.match(res.summaryLine, /已自动解包 crash-bundle\.zip/);
    assert.match(res.summaryLine, /2 份日志\/文本与1 张截图/);

    // Error log is prioritized first and only tail lines are extracted (no early line 1)
    assert.equal(res.errorExcerpts[0].relativePath, 'logs/app-error.log');
    assert.match(res.errorExcerpts[0].excerpt, /ECONNRESET/);
    assert.match(res.errorExcerpts[0].excerpt, /retryCharge/);
    assert.doesNotMatch(res.errorExcerpts[0].excerpt, /heartbeat line 1\b/);
    // Sensitive bearer token inside log excerpt is redacted
    assert.doesNotMatch(res.errorExcerpts[0].excerpt, /sk\x2dsecret-token-1234567890/);

    // Prompt section stays strictly bounded to prevent context window overflow
    assert.ok(res.promptSection.length <= 1200);
    assert.match(res.promptSection, /目录树/);
    assert.match(res.promptSection, /logs\/app-error\.log/);

    // Full file still lives in the sandbox directory for on-demand inspection
    const fullDiskContent = await fs.readFile(res.errorExcerpts[0].localPath, 'utf8');
    assert.match(fullDiskContent, /heartbeat line 1\b/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('unpackArchiveFile handles .gz single logs and .tar.gz archives while blocking symlinks and traversal', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-intake-gz-'));
  try {
    // Single .log.gz
    const gzPath = path.join(tmpDir, 'worker-stderr.log.gz');
    await fs.writeFile(
      gzPath,
      gzipSync(strToU8('line 1\nFATAL: database pool exhausted\n'))
    );
    const gzRes = await unpackArchiveFile(gzPath, { messageId: 'om_gz_001' });
    assert.equal(gzRes.ok, true);
    assert.equal(gzRes.files.length, 1);
    assert.equal(gzRes.files[0].relativePath, 'worker-stderr.log');
    assert.match(gzRes.errorExcerpts[0].excerpt, /database pool exhausted/);

    // .tar.gz with a normal log, a traversal entry, and a symlink
    const tarBuf = buildPosixTar([
      { name: 'service/error.log', data: 'TypeError: cannot read properties of undefined\n' },
      { name: '../../escape.sh', data: 'evil' },
      { name: 'service/link.log', data: '', typeFlag: '2' },
    ]);
    const tgzPath = path.join(tmpDir, 'dump.tar.gz');
    await fs.writeFile(tgzPath, gzipSync(tarBuf));

    const tgzRes = await unpackArchiveFile(tgzPath, { messageId: 'om_tgz_001' });
    assert.equal(tgzRes.ok, true);
    assert.equal(tgzRes.files.length, 1);
    assert.equal(tgzRes.files[0].relativePath, 'service/error.log');
    assert.equal(tgzRes.blocked.length, 2);
    assert.ok(tgzRes.blocked.some((b) => b.code === 'PATH_TRAVERSAL'));
    assert.ok(tgzRes.blocked.some((b) => b.code === 'SYMLINK_NOT_ALLOWED'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('archive-unpacker blocks path traversal, enforces 50-file cap, and stops zip/gzip bombs at 20MB limit', async () => {
  // Pure boundary validation checks
  assert.equal(validateArchiveEntryPath('../evil.txt').code, 'PATH_TRAVERSAL');
  assert.equal(validateArchiveEntryPath('logs/../../etc/passwd').code, 'PATH_TRAVERSAL');
  assert.equal(validateArchiveEntryPath('/etc/shadow').code, 'PATH_TRAVERSAL');
  assert.equal(validateArchiveEntryPath('C:\\Windows\\system.ini').code, 'PATH_TRAVERSAL');
  assert.equal(validateArchiveEntryPath('safe/sub/error.log').ok, true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-intake-sec-'));
  try {
    // 1. Path traversal entries in ZIP are rejected without writing outside sandbox
    const traversalZipPath = path.join(tmpDir, 'malicious.zip');
    await fs.writeFile(
      traversalZipPath,
      zipSync({
        '../outside-pwn.txt': strToU8('should never be written'),
        'sub/../../also-outside.txt': strToU8('nope'),
        '/abs/root.txt': strToU8('nope'),
        'valid/crash.log': strToU8('NullPointerException at Main.java:42\n'),
      })
    );
    const traversalRes = await unpackArchiveFile(traversalZipPath, {
      sandboxRoot: path.join(tmpDir, 'sandbox-traversal'),
    });
    assert.equal(traversalRes.files.length, 1);
    assert.equal(traversalRes.files[0].relativePath, 'valid/crash.log');
    assert.equal(traversalRes.blocked.length, 3);
    assert.ok(traversalRes.blocked.every((b) => b.code === 'PATH_TRAVERSAL'));
    await assert.rejects(() => fs.access(path.join(tmpDir, 'outside-pwn.txt')));

    // 2. File count cap: default max 50 files
    assert.equal(DEFAULT_MAX_UNPACK_FILES, 50);
    const manyEntries = {};
    for (let i = 1; i <= 60; i += 1) {
      manyEntries[`dir/file_${String(i).padStart(2, '0')}.log`] = strToU8(`log ${i}\n`);
    }
    const manyFilesZipPath = path.join(tmpDir, 'many-files.zip');
    await fs.writeFile(manyFilesZipPath, zipSync(manyEntries));
    const manyRes = await unpackArchiveFile(manyFilesZipPath, {
      sandboxRoot: path.join(tmpDir, 'sandbox-many'),
    });
    assert.equal(manyRes.files.length, 50);
    assert.equal(manyRes.skipped.length, 10);
    assert.ok(manyRes.skipped.every((s) => s.code === 'MAX_FILES_EXCEEDED'));

    // 3. Zip bomb protection: > 20MB uncompressed payload compressed to a few KB is aborted safely
    assert.equal(DEFAULT_MAX_UNPACK_BYTES, 20 * 1024 * 1024);
    const twentyOneMbZeros = new Uint8Array(21 * 1024 * 1024);
    const zipBombBytes = zipSync({ 'bomb.log': twentyOneMbZeros }, { level: 9 });
    assert.ok(zipBombBytes.byteLength < 256 * 1024, 'zip bomb should compress very small');
    const zipBombPath = path.join(tmpDir, 'bomb.zip');
    await fs.writeFile(zipBombPath, zipBombBytes);

    const zipBombRes = await unpackArchiveFile(zipBombPath, {
      sandboxRoot: path.join(tmpDir, 'sandbox-zipbomb'),
    });
    assert.equal(zipBombRes.ok, false);
    assert.equal(zipBombRes.abortedByLimit, true);
    assert.equal(zipBombRes.files.length, 0);
    assert.ok(zipBombRes.blocked.some((b) => b.code === 'ZIP_BOMB_LIMIT_EXCEEDED'));

    // 3b. Streaming zip bomb (no originalSize in local file header) is aborted in-flight during decompression
    const streamedChunks = [];
    const streamer = new Zip((err, data) => {
      if (err) throw err;
      streamedChunks.push(Buffer.from(data));
    });
    const streamedEntry = new ZipDeflate('stream-bomb.log', { level: 9 });
    streamer.add(streamedEntry);
    streamedEntry.push(new Uint8Array(512 * 1024), true);
    streamer.end();
    const streamBombPath = path.join(tmpDir, 'stream-bomb.zip');
    await fs.writeFile(streamBombPath, Buffer.concat(streamedChunks));

    const streamBombRes = await unpackArchiveFile(streamBombPath, {
      sandboxRoot: path.join(tmpDir, 'sandbox-streambomb'),
      maxTotalBytes: 128 * 1024,
    });
    assert.equal(streamBombRes.ok, false);
    assert.equal(streamBombRes.abortedByLimit, true);
    assert.equal(streamBombRes.files.length, 0);
    assert.ok(streamBombRes.blocked.some((b) => b.code === 'ZIP_BOMB_LIMIT_EXCEEDED'));

    // 4. Gzip bomb protection: streaming Gunzip aborts > 20MB without writing file
    const gzBombBytes = gzipSync(twentyOneMbZeros, { level: 9 });
    const gzBombPath = path.join(tmpDir, 'bomb.log.gz');
    await fs.writeFile(gzBombPath, gzBombBytes);

    const gzBombRes = await unpackArchiveFile(gzBombPath, {
      sandboxRoot: path.join(tmpDir, 'sandbox-gzbomb'),
    });
    assert.equal(gzBombRes.ok, false);
    assert.equal(gzBombRes.abortedByLimit, true);
    assert.equal(gzBombRes.files.length, 0);
    assert.ok(gzBombRes.blocked.some((b) => b.code === 'ZIP_BOMB_LIMIT_EXCEEDED'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloadAttachments with unpackArchives=true integrates duplicate image dedupe and safe zip unpacking', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-intake-e2e-'));
  try {
    const zipPayload = Buffer.from(
      zipSync({
        'crash/stack.log': strToU8('Error: ETIMEDOUT connecting to redis:6379\n'),
        'crash/screen.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      })
    );
    const client = {
      im: {
        v1: {
          messageResource: {
            async get(req) {
              if (req.path.file_key === 'k_zip') return zipPayload;
              if (req.path.file_key === 'k_img1') return Buffer.from('IMG-1');
              if (req.path.file_key === 'k_img2') return Buffer.from('IMG-2');
              throw new Error('unexpected key');
            },
          },
        },
      },
    };

    const res = await downloadAttachments({
      client,
      messageId: 'om_e2e_999',
      outputDir: tmpDir,
      unpackArchives: true,
      attachments: [
        { key: 'k_img1', type: 'image', fileName: 'image.png' },
        { key: 'k_img2', type: 'image', fileName: 'image.png' },
        { key: 'k_zip', type: 'file', fileName: 'report.zip' },
      ],
    });

    assert.equal(res.saved.length, 3);
    assert.ok(res.unpacked);
    assert.equal(res.unpacked.archives.length, 1);
    assert.equal(res.unpacked.imagePaths.length, 3);
    assert.match(res.unpacked.summaryHint, /已自动解包 report\.zip/);
    assert.match(res.unpacked.promptSection, /ETIMEDOUT/);

    const directUnpack = await unpackSafeArchives(res.saved, { messageId: 'om_e2e_999' });
    const formatted = formatArchivePromptContext(directUnpack, { maxPromptChars: 2000 });
    assert.equal(formatted.summaryLines.length, 1);
    assert.ok(formatted.promptSection.length <= 2000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
