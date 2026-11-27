import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('经软链接路径直接运行脚本时照样执行（macOS 的 /tmp、/var 都是软链接，误判会让启动入口和后台服务静默什么都不做）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-direct-run-'));
  try {
    const real = path.join(base, 'real dir 飞书');
    fs.mkdirSync(real);
    const helper = pathToFileURL(path.join(REPO_ROOT, 'src', 'infra', 'direct-run.mjs')).href;
    fs.writeFileSync(
      path.join(real, 'entry.mjs'),
      `import { isDirectRun } from ${JSON.stringify(helper)};\nif (isDirectRun(import.meta.url)) console.log('ran');\n`,
    );
    const link = path.join(base, 'link');
    fs.symlinkSync(real, link, 'junction');

    const viaLink = execFileSync(process.execPath, [path.join(link, 'entry.mjs')], { encoding: 'utf8' });
    assert.equal(viaLink.trim(), 'ran', '经软链接路径运行也必须执行');
    const viaReal = execFileSync(process.execPath, [path.join(real, 'entry.mjs')], { encoding: 'utf8' });
    assert.equal(viaReal.trim(), 'ran');

    // 被别的模块导入时不执行
    fs.writeFileSync(path.join(base, 'importer.mjs'), `import ${JSON.stringify(pathToFileURL(path.join(link, 'entry.mjs')).href)};\n`);
    const imported = execFileSync(process.execPath, [path.join(base, 'importer.mjs')], { encoding: 'utf8' });
    assert.equal(imported.trim(), '');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('启动入口、后台服务、卸载和打包脚本都用解开软链接后的「直接运行」判断', () => {
  for (const rel of ['src/index.mjs', 'src/onboarding/unbox-bootstrap.mjs', 'ops/uninstall-all.mjs', 'ops/pack-release.mjs', 'ops/pack-doubao-skill.mjs']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(text, /const isDirectRun = isDirectRunOf\(import\.meta\.url\);/, `${rel} 应使用 isDirectRunOf`);
  }
});
