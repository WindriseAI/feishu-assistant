#!/usr/bin/env node
// 全部卸载时顺带移除豆包本机技能 feishu-local-ai：只删飞书助手自己装的文件和自己新建的空目录；
// 另一份仍然存在的飞书助手文件夹装的技能原样保留。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uninstallDoubaoLocalSkill } from '../src/onboarding/doubao-local-skill.mjs';
import { resolveConfigFilePath } from '../src/onboarding/env-writer.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  const result = uninstallDoubaoLocalSkill({ ownerConfigFilePath: resolveConfigFilePath({ projectRoot }) });
  if (result.keptForOtherCopy) {
    console.log('豆包本机技能：是另一份飞书助手文件夹装的，保留不动。');
  } else {
    const removed = result.removedSkillDirs.length;
    const kept = result.keptSkillDirs.length;
    console.log(`豆包本机技能：已移除 ${removed} 处${kept ? `，另有 ${kept} 处不是飞书助手装的或含用户自己的文件，已原样保留` : ''}。`);
  }
} catch (err) {
  console.error(`豆包本机技能移除失败：${err?.message || String(err)}`);
  process.exitCode = 1;
}
