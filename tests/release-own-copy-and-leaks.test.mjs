import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertNoOwnerLeaks, scanTextForOwnerLeaks } from '../ops/owner-leak-guard.mjs';
import {
  getDoubaoLocalSkillStatus,
  installDoubaoLocalSkill,
  uninstallDoubaoLocalSkill,
} from '../src/onboarding/doubao-local-skill.mjs';
import {
  WINDOWS_REMOVE_OWNED_TASKS_COMMAND,
  buildMacOsLaunchAgentPlist,
  createServiceController,
} from '../src/onboarding/service-controller.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 造一份「飞书助手文件夹」：只需要入口文件存在，用来判断另一份是否还在。 */
function makeCopy(parent, name) {
  const root = path.join(parent, name);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.mjs'), 'export {};\n');
  return root;
}

function fakeSpawn(calls) {
  return (command, args, options) => {
    calls.push({ command, args, env: options?.env || null });
    const listeners = {};
    const child = {
      pid: 4242,
      on(evt, fn) {
        listeners[evt] = fn;
        if (evt === 'exit' || evt === 'close') setImmediate(() => fn(0));
        return child;
      },
      once(evt, fn) {
        return child.on(evt, fn);
      },
      unref() {},
      kill() {},
      stdout: null,
      stderr: null,
    };
    return child;
  };
}

const FLEET = {
  fetchImpl: async () => {
    throw new Error('offline');
  },
  isPidAliveImpl: () => false,
  stopPollIntervalMs: 10,
  stopPollTimeoutMs: 100,
  portReleaseTimeoutMs: 50,
};

test('全部卸载时，豆包技能是另一份仍然存在的飞书助手装的就原样保留；是自己装的或原文件夹已不在就移除', () => {
  const base = tempDir('feishu-own-skill-');
  try {
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    const mine = makeCopy(base, 'mine');
    const other = makeCopy(base, 'other');

    installDoubaoLocalSkill({ homeDir: home, configFilePath: path.join(other, '.env') });
    const keep = uninstallDoubaoLocalSkill({ homeDir: home, ownerConfigFilePath: path.join(mine, '.env') });
    assert.equal(keep.keptForOtherCopy, true);
    assert.equal(getDoubaoLocalSkillStatus({ homeDir: home }).installed, true, '另一份装的技能不能被这份卸掉');

    // 不给本文件夹配置路径时（比如网页上单独点「移除」），照旧移除
    installDoubaoLocalSkill({ homeDir: home, configFilePath: path.join(mine, '.env') });
    const own = uninstallDoubaoLocalSkill({ homeDir: home, ownerConfigFilePath: path.join(mine, '.env') });
    assert.equal(own.keptForOtherCopy, undefined);
    assert.equal(getDoubaoLocalSkillStatus({ homeDir: home }).installed, false);

    // 原文件夹已经删掉留下的残项：照样清掉
    installDoubaoLocalSkill({ homeDir: home, configFilePath: path.join(base, 'gone', '.env') });
    uninstallDoubaoLocalSkill({ homeDir: home, ownerConfigFilePath: path.join(mine, '.env') });
    assert.equal(getDoubaoLocalSkillStatus({ homeDir: home }).installed, false);
    assert.deepEqual(fs.readdirSync(home), [], '我们新建的 Doubao 目录也要收回');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('苹果电脑：开机自启属于另一份仍然存在的飞书助手时，这份停止或卸载都不碰它', async () => {
  const base = tempDir('feishu-own-plist-');
  try {
    const mine = makeCopy(base, 'mine');
    const other = makeCopy(base, 'other');
    const launchAgentPath = path.join(base, 'LaunchAgents', 'com.feishu-harness-bot.plist');
    fs.mkdirSync(path.dirname(launchAgentPath), { recursive: true });
    fs.writeFileSync(launchAgentPath, buildMacOsLaunchAgentPlist({ projectRoot: other, nodeExe: '/usr/local/bin/node' }));

    const calls = [];
    const controller = createServiceController({
      ...FLEET,
      projectRoot: mine,
      platform: 'darwin',
      homeDir: base,
      launchAgentPath,
      spawnImpl: fakeSpawn(calls),
      getUidImpl: () => 501,
    });
    await controller.uninstallAll({ excludePid: process.pid });
    assert.equal(fs.existsSync(launchAgentPath), true, '另一份的开机自启必须保留');
    assert.equal(
      calls.some((c) => c.command === 'launchctl' && c.args[0] === 'bootout'),
      false,
      '也不能把另一份正在跑的后台服务从系统里卸下来',
    );

    // 换成指向本文件夹的开机自启：卸载时清掉
    fs.writeFileSync(launchAgentPath, buildMacOsLaunchAgentPlist({ projectRoot: mine, nodeExe: '/usr/local/bin/node' }));
    await controller.uninstallAll({ excludePid: process.pid });
    assert.equal(fs.existsSync(launchAgentPath), false);
    assert.equal(calls.some((c) => c.command === 'launchctl' && c.args[0] === 'bootout'), true);

    // 原文件夹已不在的残项：也清掉
    fs.writeFileSync(
      launchAgentPath,
      buildMacOsLaunchAgentPlist({ projectRoot: path.join(base, 'gone'), nodeExe: '/usr/local/bin/node' }),
    );
    await controller.uninstallAll({ excludePid: process.pid });
    assert.equal(fs.existsSync(launchAgentPath), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Windows：卸载开机自启和只为豆包开的后台服务时，只删指向本文件夹的计划任务', async () => {
  const base = tempDir('feishu-own-task-');
  try {
    const mine = makeCopy(base, '飞书助手 (副本)');
    const calls = [];
    const controller = createServiceController({
      ...FLEET,
      projectRoot: mine,
      platform: 'win32',
      homeDir: base,
      spawnImpl: fakeSpawn(calls),
    });
    await controller.syncAutostart({ autoStartOnBoot: false });
    await controller.uninstallBotService();

    const removals = calls.filter((c) => c.args.includes(WINDOWS_REMOVE_OWNED_TASKS_COMMAND));
    assert.equal(removals.length, 2);
    for (const call of removals) {
      assert.equal(call.env.FEISHU_REPO_ROOT, path.resolve(mine), '本文件夹路径走环境变量传入');
      assert.match(call.env.FEISHU_TASK_NAMES, /FeishuAgyBot/);
    }
    assert.equal(removals[1].env.FEISHU_TASK_NAMES.includes('FeishuAgySetupWeb'), false, '移除技能时不动配置页');
    // 任何地方都不再按名字一刀切删任务
    for (const call of calls) {
      const script = call.args.join(' ');
      assert.doesNotMatch(script, /Unregister-ScheduledTask -TaskName 'Feishu/);
    }
    // 判断规则：指向本文件夹、或原文件夹已不在，才删
    assert.match(WINDOWS_REMOVE_OWNED_TASKS_COMMAND, /\$full -ieq \$root/);
    assert.match(WINDOWS_REMOVE_OWNED_TASKS_COMMAND, /Test-Path -LiteralPath \(Join-Path \$full 'src\\index\.mjs'\)/);

    const ps1 = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'uninstall-task.ps1'), 'utf8');
    assert.match(ps1, /function Test-TaskBelongsHere/);
    assert.match(ps1, /属于另一份飞书助手文件夹，保留不动/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('防泄漏：具体的飞书应用编号、用户编号、群编号和私密词表里的词都拦下，占位写法放行', () => {
  const fingerprints = { pathPatterns: [], username: '', tokens: [], privateWords: ['小鲸鱼助理'], ownerSkillNames: [] };
  assert.deepEqual(scanTextForOwnerLeaks('应用编号以 cli_xxxxxxxxxxxxxxxx 开头', fingerprints), []);
  assert.deepEqual(scanTextForOwnerLeaks(`ou_${'0'.repeat(32)}`, fingerprints), []);
  assert.deepEqual(scanTextForOwnerLeaks('cli_' + 'a1b2c3d4e5f6a7b8', fingerprints), ['具体的飞书应用编号']);
  assert.deepEqual(scanTextForOwnerLeaks('ou_' + '0123456789abcdef0123456789abcdef', fingerprints), ['具体的飞书用户编号']);
  assert.deepEqual(scanTextForOwnerLeaks('oc_' + '0123456789abcdef0123456789abcdef', fingerprints), ['具体的飞书群编号']);
  assert.deepEqual(scanTextForOwnerLeaks('在群里 @小鲸鱼助理 说', fingerprints), ['负责人私密词表里的词（比如机器人名字）']);

  assert.throws(
    () => assertNoOwnerLeaks([{ name: 'r/程序文件/README.md', data: Buffer.from('cli_' + 'a1b2c3d4e5f6a7b8') }], fingerprints),
    (err) => err.code === 'OWNER_LEAK' && !String(err.message).includes('cli_a1b2'),
    '报错里不回显命中的原文',
  );
});
