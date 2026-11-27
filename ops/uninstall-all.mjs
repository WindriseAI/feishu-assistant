#!/usr/bin/env node
// 一键停止并卸载：停掉本文件夹的后台服务和配置页，清掉本文件夹登记的开机自启，移除本文件夹装进豆包工作的本机技能。
// 只动这份文件夹自己的东西：另一份仍然存在的飞书助手文件夹登记的开机自启和技能原样保留。
// 不删本文件夹里的配置和数据，卸完以后整个文件夹可以直接删掉。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uninstallDoubaoLocalSkill } from '../src/onboarding/doubao-local-skill.mjs';
import { resolveConfigFilePath } from '../src/onboarding/env-writer.mjs';
import { isDirectRun as isDirectRunOf } from '../src/infra/direct-run.mjs';
import { createServiceController } from '../src/onboarding/service-controller.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function uninstallAll({ projectRoot = PROJECT_ROOT, log = console.log } = {}) {
  const controller = createServiceController({ projectRoot });
  let serviceOk = true;
  try {
    const res = await controller.uninstallAll({ excludePid: process.pid });
    log('后台服务和配置页：已停止。');
    log(res?.autostartEnabled ? '开机自启：没能清掉，请再试一次。' : '开机自启：已清掉。');
  } catch (err) {
    serviceOk = false;
    log(`停止后台服务失败：${err?.message || String(err)}`);
  }

  let skillOk = true;
  try {
    const skill = uninstallDoubaoLocalSkill({ ownerConfigFilePath: resolveConfigFilePath({ projectRoot }) });
    if (skill.keptForOtherCopy) {
      log('豆包本机技能：是另一份飞书助手文件夹装的，保留不动。');
    } else {
      const kept = skill.keptSkillDirs.length;
      log(`豆包本机技能：已移除 ${skill.removedSkillDirs.length} 处${kept ? `，另有 ${kept} 处含你自己的文件，已原样保留` : ''}。`);
    }
  } catch (err) {
    skillOk = false;
    log(`豆包本机技能移除失败：${err?.message || String(err)}`);
  }
  return { ok: serviceOk && skillOk };
}

const isDirectRun = isDirectRunOf(import.meta.url);
if (isDirectRun) {
  const { ok } = await uninstallAll();
  process.exitCode = ok ? 0 : 1;
}
