import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BotStore, computeTextSimilarity } from '../src/store.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-store-'));
}

test('computeTextSimilarity detects exact and near-duplicate Chinese bug reports', () => {
  assert.equal(computeTextSimilarity('登录页面点击提交报错 500', '登录页面点击提交报错 500'), 1);
  const sim = computeTextSimilarity(
    '登录页面点击提交按钮返回 500 错误',
    '登录页面点击提交按钮返回500错误！',
  );
  assert.ok(sim >= 0.95, `expected >= 0.95, got ${sim}`);

  const diff = computeTextSimilarity('登录接口报 500', '导出 Excel 表格日期格式不对');
  assert.ok(diff < 0.3, `expected < 0.3, got ${diff}`);
});

test('BotStore persists bugs atomically, deduplicates active bugs, and recovers in-flight state', () => {
  const dir = makeTempDir();
  try {
    const store = new BotStore({ dataDir: dir, similarityThreshold: 0.82 });
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');

    const first = store.addBug({
      sourceChatId: 'oc_chat1',
      sourceMessageId: 'om_1',
      reporterId: 'ou_u1',
      rawText: '订单列表翻页到第二页白屏报错',
      imagePaths: ['/tmp/a.png'],
      repoPath: repoA,
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.bug.id, 'BUG-001');
    assert.equal(first.bug.status, 'queued');

    // Near-duplicate in same repo should be deduplicated and increment reportCount
    const dup = store.addBug({
      sourceChatId: 'oc_chat1',
      reporterId: 'ou_u2',
      rawText: '订单列表翻页到第二页白屏报错！',
      repoPath: repoA,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.bug.id, 'BUG-001');
    assert.equal(dup.bug.reportCount, 2);
    assert.deepEqual(dup.bug.reporters, ['ou_u1', 'ou_u2']);

    // Same text in a different repo is allowed
    const otherRepo = store.addBug({
      sourceChatId: 'oc_chat2',
      rawText: '订单列表翻页到第二页白屏报错',
      repoPath: repoB,
      bitableRecordId: 'rec_sheet_2',
    });
    assert.equal(otherRepo.duplicate, false);
    assert.equal(otherRepo.bug.id, 'BUG-002');
    assert.equal(store.findBugByBitableRecordId('rec_sheet_2').id, 'BUG-002');

    // Duplicate by bitableRecordId should be blocked
    const dupRecord = store.addBug({
      sourceChatId: 'oc_chat2',
      rawText: '完全不同的标题描述',
      repoPath: repoB,
      bitableRecordId: 'rec_sheet_2',
    });
    assert.equal(dupRecord.duplicate, true);
    assert.equal(dupRecord.bug.id, 'BUG-002');

    store.setReportChatId('oc_bound_group');
    store.recordAgyUsage({ totalTokens: 888, dateKey: '2026-11-25' });

    store.updateBug('BUG-001', { status: 'analyzing' });
    store.updateBug('BUG-002', { status: 'fixing' });
    store.setChatSession('oc_chat1', { conversationId: 'conv-123', repoPath: repoA });
    assert.equal(store.markEventProcessed('msg:om_1'), true);
    assert.equal(store.markEventProcessed('msg:om_1'), false);

    // Reload from disk to verify atomic persistence
    const reloaded = new BotStore({ dataDir: dir });
    assert.equal(reloaded.listBugs().length, 2);
    assert.equal(reloaded.getChatSession('oc_chat1').conversationId, 'conv-123');
    assert.equal(reloaded.hasProcessedEvent('msg:om_1'), true);
    assert.equal(reloaded.getReportChatId(), 'oc_bound_group');
    assert.deepEqual(reloaded.getDailyUsage('2026-11-25'), { runs: 1, totalTokens: 888 });

    assert.equal(reloaded.recoverInFlight(), true);
    assert.equal(reloaded.getBug('BUG-001').status, 'queued');
    assert.equal(reloaded.getBug('BUG-002').status, 'failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
