import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ACCESS_MODES,
  ACCESS_MODE_LABELS,
  createOwnerAccessController,
  normalizeAccessMode,
} from '../src/auth/owner-access.mjs';
import { loadConfig, parseEnvContent } from '../src/config.mjs';
import {
  buildOnboardingEnvPatch,
  readRedactedSettings,
  saveOnboardingSettings,
} from '../src/onboarding/env-writer.mjs';

function createTempDir(prefix = 'feishu-owner-access-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ACCESS_MODES / ACCESS_MODE_LABELS / normalizeAccessMode 枚举与兜底契约', () => {
  assert.deepEqual([...ACCESS_MODES], ['solo', 'group_collab', 'org_open']);
  assert.equal(ACCESS_MODE_LABELS.solo, '仅我自己用');
  assert.equal(ACCESS_MODE_LABELS.group_collab, '群里同事可用');
  assert.equal(ACCESS_MODE_LABELS.org_open, '同事私聊也可用');

  assert.equal(normalizeAccessMode('solo'), 'solo');
  assert.equal(normalizeAccessMode('  GROUP_COLLAB '), 'group_collab');
  assert.equal(normalizeAccessMode('ORG_OPEN'), 'org_open');
  assert.equal(normalizeAccessMode('unknown_mode'), 'group_collab');
  assert.equal(normalizeAccessMode('', 'solo'), 'solo');
  assert.equal(normalizeAccessMode(undefined, 'org_open'), 'org_open');
  assert.equal(normalizeAccessMode(null, 'bad_fallback'), 'group_collab');
});

test('未绑定时严格 Fail-Closed：拒绝任何人当负责人或做高危审批', () => {
  const dataDir = createTempDir();
  try {
    const ctrl = createOwnerAccessController({ dataDir });
    const state = ctrl.getState();

    assert.equal(state.ownerOpenId, '');
    assert.equal(state.maskedOwnerId, '');
    assert.equal(state.isBound, false);
    assert.equal(state.accessMode, 'group_collab');
    assert.deepEqual(state.approverIds, []);
    assert.equal(state.pendingRebind, null);

    assert.equal(ctrl.isOwner('ou_random_user'), false);
    assert.equal(ctrl.isOwner(''), false);
    assert.equal(ctrl.isOwner(null), false);
    assert.equal(ctrl.isCodeApprover('ou_random_user'), false);
    assert.equal(ctrl.isCodeApprover(''), false);

    assert.deepEqual(
      ctrl.getConfigCardContext({ operatorOpenId: 'ou_random_user', chatType: 'p2p' }),
      {
        isOwner: false,
        isAdmin: false,
        scope: 'chat',
        accessMode: 'group_collab',
        ownerBound: false,
      },
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('群聊首条消息绝不自动绑定负责人；首条私聊无感自动绑定负责人并放行继续处理消息', () => {
  const dataDir = createTempDir();
  const persisted = [];
  try {
    const ctrl = createOwnerAccessController({
      dataDir,
      onPersistEnv: (patch) => persisted.push(patch),
    });

    // 1. 群聊首条消息绝不自动绑定负责人
    const groupAccess = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_colleague_001',
      chatType: 'group',
      text: '你好',
    });
    assert.deepEqual(groupAccess, { allowed: true, role: 'visitor' });

    const groupClaim = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_colleague_001',
      chatType: 'group',
      text: '你好',
    });
    assert.deepEqual(groupClaim, { handled: false, autoClaimedFirstOwner: false });
    assert.equal(ctrl.getState().isBound, false);
    assert.equal(ctrl.isOwner('ou_colleague_001'), false);

    // 2. 首条私聊自动绑定负责人，同时 handled=false 让用户的第一句话正常往下走回复
    const dmAccess = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_first_owner_9876',
      chatType: 'p2p',
      text: '你好',
    });
    assert.deepEqual(dmAccess, { allowed: true, role: 'first_owner_candidate' });

    const dmClaim = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_first_owner_9876',
      chatType: 'p2p',
      text: '你好',
    });
    assert.deepEqual(dmClaim, {
      handled: false,
      autoClaimedFirstOwner: true,
      ownerOpenId: 'ou_first_owner_9876',
    });

    const state = ctrl.getState();
    assert.equal(state.isBound, true);
    assert.equal(state.ownerOpenId, 'ou_first_owner_9876');
    assert.equal(state.maskedOwnerId, 'ou_fi...9876');
    assert.equal(state.boundVia, 'first_dm');
    assert.ok(state.boundAt.length > 0);
    assert.equal(ctrl.isOwner('ou_first_owner_9876'), true);
    assert.equal(ctrl.isCodeApprover('ou_first_owner_9876'), true);
    assert.deepEqual(persisted, [{ ownerOpenId: 'ou_first_owner_9876' }]);

    // 3. 绑定负责人之后，其他同事再发私聊不能抢绑，且在默认 group_collab 下被拒
    const strangerClaim = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_stranger_002',
      chatType: 'p2p',
      text: '你好',
    });
    assert.deepEqual(strangerClaim, { handled: false, autoClaimedFirstOwner: false });
    assert.equal(ctrl.isOwner('ou_stranger_002'), false);
    const strangerAccess = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_stranger_002',
      chatType: 'p2p',
      text: '你好',
    });
    assert.equal(strangerAccess.allowed, false);
    assert.equal(strangerAccess.reason, 'dm_owner_only');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('4 位配对码安全换绑：solo 模式下也放行新账号发码、群聊绝不消费配对码、换绑后旧负责人失权', () => {
  const dataDir = createTempDir();
  const persisted = [];
  let fakeNow = 1_760_000_000_000;
  try {
    const ctrl = createOwnerAccessController({
      dataDir,
      initialOwnerOpenId: 'ou_old_owner_1111',
      initialAccessMode: 'solo',
      onPersistEnv: (patch) => persisted.push(patch),
      nowFn: () => fakeNow,
    });

    assert.equal(ctrl.isOwner('ou_old_owner_1111'), true);
    assert.equal(ctrl.getState().boundVia, 'env_seed');

    const { code, expiresAt } = ctrl.startRebindCode({ ttlMs: 10 * 60 * 1000 });
    assert.match(code, /^\d{4}$/);
    assert.equal(Date.parse(expiresAt), fakeNow + 10 * 60 * 1000);
    assert.equal(ctrl.getState().pendingRebind.active, true);
    assert.equal(ctrl.getState().pendingRebind.code, code);
    assert.equal(ctrl.getState().pendingRebind.attempts, 0);

    // 群聊发正确配对码绝不消费，防止群聊泄密或抢绑
    const groupRebind = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_group_thief_2222',
      chatType: 'group',
      text: code,
    });
    assert.deepEqual(groupRebind, { handled: false, autoClaimedFirstOwner: false });
    assert.equal(ctrl.getState().pendingRebind.active, true);
    assert.equal(ctrl.isOwner('ou_old_owner_1111'), true);

    // 新负责人在 solo 模式下私聊发 4 位码，evaluateMessageAccess 放行为 rebind_candidate
    const evalCandidate = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_new_owner_3333',
      chatType: 'p2p',
      text: ` ${code} `,
    });
    assert.deepEqual(evalCandidate, { allowed: true, role: 'rebind_candidate' });

    const verifyRes = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_new_owner_3333',
      chatType: 'p2p',
      text: code,
    });
    assert.deepEqual(verifyRes, {
      handled: true,
      kind: 'rebind_success',
      ownerOpenId: 'ou_new_owner_3333',
    });

    const afterState = ctrl.getState();
    assert.equal(afterState.ownerOpenId, 'ou_new_owner_3333');
    assert.equal(afterState.boundVia, 'rebind_code');
    assert.equal(afterState.pendingRebind, null);
    assert.equal(ctrl.isOwner('ou_new_owner_3333'), true);
    assert.equal(ctrl.isCodeApprover('ou_new_owner_3333'), true);
    assert.equal(ctrl.isOwner('ou_old_owner_1111'), false);
    assert.equal(ctrl.isCodeApprover('ou_old_owner_1111'), false);
    assert.deepEqual(persisted, [{ ownerOpenId: 'ou_new_owner_3333' }]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('4 位配对码防爆破：连错 5 次自动作废、超时自动失效与手动取消', () => {
  const dataDir = createTempDir();
  let fakeNow = 1_760_100_000_000;
  try {
    const ctrl = createOwnerAccessController({
      dataDir,
      initialOwnerOpenId: 'ou_owner_keep_0001',
      nowFn: () => fakeNow,
    });

    const { code } = ctrl.startRebindCode({ ttlMs: 10 * 60 * 1000 });
    const wrongCode = code === '9999' ? '1111' : '9999';

    for (let i = 1; i <= 4; i += 1) {
      const fail = ctrl.tryClaimOrVerifyP2P({
        senderOpenId: 'ou_bruteforce',
        chatType: 'p2p',
        text: wrongCode,
      });
      assert.deepEqual(fail, {
        handled: true,
        kind: 'rebind_failed',
        remainingAttempts: 5 - i,
        expired: false,
      });
      assert.equal(ctrl.getState().pendingRebind.attempts, i);
    }

    // 第 5 次输错后自动作废
    const fifthFail = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_bruteforce',
      chatType: 'p2p',
      text: wrongCode,
    });
    assert.deepEqual(fifthFail, {
      handled: true,
      kind: 'rebind_failed',
      remainingAttempts: 0,
      expired: true,
    });
    assert.equal(ctrl.getState().pendingRebind, null);

    // 作废后就算发原正确码也不再生效
    const afterInvalidated = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_bruteforce',
      chatType: 'p2p',
      text: code,
    });
    assert.deepEqual(afterInvalidated, { handled: false, autoClaimedFirstOwner: false });
    assert.equal(ctrl.isOwner('ou_owner_keep_0001'), true);

    // 超时自动清理
    const second = ctrl.startRebindCode({ ttlMs: 60_000 });
    fakeNow += 60_001;
    assert.equal(ctrl.getState().pendingRebind, null);
    const expiredTry = ctrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_late_user',
      chatType: 'p2p',
      text: second.code,
    });
    assert.deepEqual(expiredTry, { handled: false, autoClaimedFirstOwner: false });

    // 手动取消
    ctrl.startRebindCode({ ttlMs: 60_000 });
    assert.equal(ctrl.getState().pendingRebind.active, true);
    const afterCancel = ctrl.cancelRebindCode();
    assert.equal(afterCancel.pendingRebind, null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('solo / group_collab / org_open 三档权限与二阶隐私边界（getConfigCardContext）', () => {
  const dataDir = createTempDir();
  const persisted = [];
  try {
    const ctrl = createOwnerAccessController({
      dataDir,
      initialOwnerOpenId: 'ou_owner_main',
      onPersistEnv: (patch) => persisted.push(patch),
    });

    // 1. solo 模式
    ctrl.setAccessMode('solo');
    assert.deepEqual(
      ctrl.evaluateMessageAccess({ senderOpenId: 'ou_owner_main', chatType: 'p2p', text: 'hi' }),
      { allowed: true, role: 'owner' },
    );
    assert.deepEqual(
      ctrl.evaluateMessageAccess({ senderOpenId: 'ou_owner_main', chatType: 'group', text: 'hi' }),
      { allowed: true, role: 'owner' },
    );

    const soloVisitorDm = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_colleague',
      chatType: 'p2p',
      text: 'hi',
    });
    assert.equal(soloVisitorDm.allowed, false);
    assert.equal(soloVisitorDm.reason, 'solo_owner_only');
    assert.match(soloVisitorDm.replyText, /仅负责人本人使用/);
    assert.match(soloVisitorDm.replyText, /更换负责人账号/);

    const soloVisitorGroup = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_colleague',
      chatType: 'group',
      text: 'hi',
    });
    assert.deepEqual(soloVisitorGroup, {
      allowed: false,
      reason: 'solo_owner_only',
      replyText: '',
    });

    // 2. group_collab 模式
    ctrl.setAccessMode('group_collab');
    assert.deepEqual(
      ctrl.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'group', text: 'hi' }),
      { allowed: true, role: 'visitor' },
    );
    const collabVisitorDm = ctrl.evaluateMessageAccess({
      senderOpenId: 'ou_colleague',
      chatType: 'p2p',
      text: 'hi',
    });
    assert.equal(collabVisitorDm.allowed, false);
    assert.equal(collabVisitorDm.reason, 'dm_owner_only');
    assert.match(collabVisitorDm.replyText, /私聊设为仅本人使用/);
    assert.match(collabVisitorDm.replyText, /更换负责人账号/);

    // 3. org_open 模式
    ctrl.setAccessMode('org_open');
    assert.deepEqual(
      ctrl.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'p2p', text: 'hi' }),
      { allowed: true, role: 'visitor' },
    );
    assert.deepEqual(
      ctrl.evaluateMessageAccess({ senderOpenId: 'ou_colleague', chatType: 'group', text: 'hi' }),
      { allowed: true, role: 'visitor' },
    );

    // 二阶隐私保护：同事在 org_open 私聊发「设置」强制降级为 visitor + scope='chat'
    assert.deepEqual(
      ctrl.getConfigCardContext({ operatorOpenId: 'ou_colleague', chatType: 'p2p' }),
      {
        isOwner: false,
        isAdmin: false,
        scope: 'chat',
        accessMode: 'org_open',
        ownerBound: true,
      },
    );

    // 负责人在群聊里发「设置」也降级为 isAdmin=false, scope='chat'（不在群聊暴露本机路径或全局开关）
    assert.deepEqual(
      ctrl.getConfigCardContext({ operatorOpenId: 'ou_owner_main', chatType: 'group' }),
      {
        isOwner: true,
        isAdmin: false,
        scope: 'chat',
        accessMode: 'org_open',
        ownerBound: true,
      },
    );

    // 只有负责人在私聊里才获得 isAdmin=true, scope='global'
    assert.deepEqual(
      ctrl.getConfigCardContext({ operatorOpenId: 'ou_owner_main', chatType: 'p2p' }),
      {
        isOwner: true,
        isAdmin: true,
        scope: 'global',
        accessMode: 'org_open',
        ownerBound: true,
      },
    );

    // 非法档位应拒绝而非静默降级
    assert.throws(() => ctrl.setAccessMode('invalid_mode'), /无效的使用权限档位/);

    assert.deepEqual(persisted, [
      { feishuAccessMode: 'solo' },
      { feishuAccessMode: 'group_collab' },
      { feishuAccessMode: 'org_open' },
    ]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('跨进程实时同步：同一 dataDir 下双实例零重启秒级同步，且不覆盖已有 owner-state.json', () => {
  const dataDir = createTempDir();
  try {
    const webCtrl = createOwnerAccessController({ dataDir });
    const botCtrl = createOwnerAccessController({ dataDir });

    // bot 侧首条私聊自动绑定负责人 -> web 侧立刻可见
    botCtrl.tryClaimOrVerifyP2P({ senderOpenId: 'ou_synced_owner_1', chatType: 'p2p', text: 'hello' });
    assert.equal(webCtrl.getState().ownerOpenId, 'ou_synced_owner_1');
    assert.equal(webCtrl.isOwner('ou_synced_owner_1'), true);

    // web 侧切换三档权限与发起 4 位换绑码 -> bot 侧立刻生效
    webCtrl.setAccessMode('solo');
    assert.equal(botCtrl.getState().accessMode, 'solo');

    const { code } = webCtrl.startRebindCode();
    assert.equal(botCtrl.getState().pendingRebind.code, code);

    // bot 侧消费换绑码 -> web 侧立刻同步到新负责人
    const rebindRes = botCtrl.tryClaimOrVerifyP2P({
      senderOpenId: 'ou_synced_owner_2',
      chatType: 'p2p',
      text: code,
    });
    assert.equal(rebindRes.kind, 'rebind_success');
    assert.equal(webCtrl.getState().ownerOpenId, 'ou_synced_owner_2');
    assert.equal(webCtrl.getState().pendingRebind, null);

    // 新启动实例传入旧 env 种子时，严禁覆盖磁盘已有 owner-state.json
    const restartedCtrl = createOwnerAccessController({
      dataDir,
      initialOwnerOpenId: 'ou_stale_env_owner',
      initialAccessMode: 'org_open',
      initialApproverIds: ['ou_extra_approver'],
    });
    assert.equal(restartedCtrl.getState().ownerOpenId, 'ou_synced_owner_2');
    assert.equal(restartedCtrl.getState().accessMode, 'solo');
    assert.equal(restartedCtrl.isOwner('ou_synced_owner_2'), true);
    assert.equal(restartedCtrl.isOwner('ou_extra_approver'), false);
    assert.equal(restartedCtrl.isCodeApprover('ou_extra_approver'), true);

    // 无临时文件残留
    const entries = fs.readdirSync(dataDir);
    assert.deepEqual(entries, ['owner-state.json']);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('config.mjs 与 env-writer.mjs：安全读写 OWNER_OPEN_ID 与 FEISHU_ACCESS_MODE 并防换行注入', () => {
  const cfg = loadConfig({
    skipEnvFile: true,
    env: {
      OWNER_OPEN_ID: '  ou_cfg_owner_001  ',
      CODE_APPROVER_USER_IDS: 'ou_approver_a, ou_approver_b',
      FEISHU_ACCESS_MODE: 'ORG_OPEN',
    },
  });
  assert.equal(cfg.ownerOpenId, 'ou_cfg_owner_001');
  assert.deepEqual(cfg.codeApproverUserIds, ['ou_approver_a', 'ou_approver_b']);
  assert.equal(cfg.feishuAccessMode, 'org_open');

  const fallbackCfg = loadConfig({
    skipEnvFile: true,
    env: {
      BUG_APPROVER_USER_IDS: 'ou_legacy_approver',
      FEISHU_ACCESS_MODE: 'not_a_mode',
    },
  });
  assert.equal(fallbackCfg.ownerOpenId, '');
  assert.deepEqual(fallbackCfg.codeApproverUserIds, ['ou_legacy_approver']);
  assert.equal(fallbackCfg.feishuAccessMode, 'group_collab');

  // buildOnboardingEnvPatch + saveOnboardingSettings 写入临时配置文件（不碰真实 .env）
  const tmpDir = createTempDir('feishu-owner-env-');
  const cfgPath = path.join(tmpDir, 'owner-settings.tmp.cfg');
  try {
    assert.deepEqual(
      buildOnboardingEnvPatch({ ownerOpenId: 'ou_patch_1', accessMode: 'SOLO' }),
      { OWNER_OPEN_ID: 'ou_patch_1', FEISHU_ACCESS_MODE: 'solo' },
    );

    const saved1 = saveOnboardingSettings({
      configFilePath: cfgPath,
      updates: {
        ownerOpenId: 'ou_written_owner_01',
        feishuAccessMode: 'solo',
      },
    });
    assert.equal(saved1.ownerOpenId, 'ou_written_owner_01');
    assert.equal(saved1.feishuAccessMode, 'solo');

    const saved2 = saveOnboardingSettings({
      configFilePath: cfgPath,
      updates: {
        accessMode: 'org_open',
      },
    });
    assert.equal(saved2.ownerOpenId, 'ou_written_owner_01');
    assert.equal(saved2.feishuAccessMode, 'org_open');

    const parsed = parseEnvContent(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(parsed.OWNER_OPEN_ID, 'ou_written_owner_01');
    assert.equal(parsed.FEISHU_ACCESS_MODE, 'org_open');
    assert.equal(readRedactedSettings({ configFilePath: cfgPath }).feishuAccessMode, 'org_open');

    const beforeInject = fs.readFileSync(cfgPath, 'utf8');
    assert.throws(
      () =>
        saveOnboardingSettings({
          configFilePath: cfgPath,
          updates: { ownerOpenId: 'ou_bad\nFEISHU_ACCESS_MODE=org_open' },
        }),
      /安全拦截|换行/,
    );
    assert.throws(
      () =>
        saveOnboardingSettings({
          configFilePath: cfgPath,
          updates: { feishuAccessMode: 'solo\r\nEVIL=1' },
        }),
      /安全拦截|换行/,
    );
    assert.throws(
      () =>
        saveOnboardingSettings({
          configFilePath: cfgPath,
          updates: { accessMode: 'everyone_admin' },
        }),
      /仅支持/,
    );
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeInject);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
