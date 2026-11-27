import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildSetupForwardArgs,
  checkNodeVersion,
  ensureDependencies,
  hasRuntimeDependencies,
  parseBootstrapArgs,
  resolveNpmCommand,
  runBootstrapCli,
} from '../bin/feishu-harness-bot.mjs';
import {
  DEFAULT_RELEASE_PROGRAM_DIR,
  DEFAULT_RELEASE_ROOT_NAME,
  RELEASE_GUIDE_NAME,
  collectReleaseFiles,
  extractZipBufferToDir,
  inspectReleaseZip,
  packRelease,
} from '../ops/pack-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function decodeVbscriptChrW(line) {
  return line.replace(/ChrW\^\((?:\^)?&H([0-9A-Fa-f]+)\^\)/g, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

test('AGENTS.md 与 CLAUDE.md 定义跨智能体自动接管与开发场景分流契约', () => {
  const agentsPath = path.join(REPO_ROOT, 'AGENTS.md');
  const claudePath = path.join(REPO_ROOT, 'CLAUDE.md');

  assert.equal(fs.existsSync(agentsPath), true);
  assert.equal(fs.existsSync(claudePath), true);

  const agentsContent = fs.readFileSync(agentsPath, 'utf8');
  const claudeContent = fs.readFileSync(claudePath, 'utf8');

  assert.match(agentsContent, /场景 A/);
  assert.match(agentsContent, /场景 B/);
  assert.match(agentsContent, /严禁把命令行甩给用户/);
  assert.match(agentsContent, /probe-harnesses\.mjs --json/);
  assert.match(agentsContent, /node bin\/feishu-harness-bot\.mjs/);
  assert.match(agentsContent, /启动飞书助手\.cmd/);
  assert.match(agentsContent, /启动飞书助手\.command/);
  assert.match(agentsContent, /两句大白话/);
  assert.match(agentsContent, /敏感凭据零接触/);

  assert.match(claudeContent, /@AGENTS\.md/);
  assert.match(claudeContent, /node bin\/feishu-harness-bot\.mjs/);
  assert.match(claudeContent, /严禁让用户自己敲命令/);
});

test('bin/feishu-harness-bot.mjs 保持跨平台 shebang 并正确解析参数', () => {
  const binPath = path.join(REPO_ROOT, 'bin', 'feishu-harness-bot.mjs');
  const raw = fs.readFileSync(binPath, 'utf8');

  assert.match(raw, /^#!\/usr\/bin\/env node\r?\n/, 'CLI 入口首行必须是标准 node shebang');

  const defaultParsed = parseBootstrapArgs([]);
  assert.equal(defaultParsed.command, 'setup');
  assert.equal(defaultParsed.background, true);
  assert.equal(defaultParsed.openBrowser, true);
  assert.deepEqual(buildSetupForwardArgs(defaultParsed), [
    '--setup-web',
    '--background',
    '--open-browser',
  ]);

  const customParsed = parseBootstrapArgs([
    'setup',
    '--port',
    '19921',
    '--app-id=cli_demo123456',
    '--no-browser',
    '--foreground',
    '--skip-install',
  ]);
  assert.equal(customParsed.command, 'setup');
  assert.equal(customParsed.port, 19921);
  assert.equal(customParsed.appId, 'cli_demo123456');
  assert.equal(customParsed.openBrowser, false);
  assert.equal(customParsed.background, false);
  assert.equal(customParsed.skipInstall, true);
  assert.deepEqual(buildSetupForwardArgs(customParsed), [
    '--setup-web',
    '--port',
    '19921',
    '--app-id',
    'cli_demo123456',
  ]);

  assert.equal(parseBootstrapArgs(['probe', '--json']).command, 'probe');
  assert.deepEqual(parseBootstrapArgs(['probe', '--json']).passthroughArgs, ['--json']);
  assert.equal(parseBootstrapArgs(['mcp']).command, 'mcp');
  assert.equal(parseBootstrapArgs(['pack-release', '--out', 'x.zip']).command, 'pack-release');
});

test('checkNodeVersion 与 resolveNpmCommand 在跨平台场景下行为准确', () => {
  const oldNode = checkNodeVersion('20.18.0');
  assert.equal(oldNode.ok, false);
  assert.equal(oldNode.major, 20);
  assert.match(oldNode.message, /Node\.js 22/);

  const okNode = checkNodeVersion('v22.14.0');
  assert.equal(okNode.ok, true);
  assert.equal(okNode.major, 22);

  const winBundled = resolveNpmCommand({
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    env: {},
    existsSyncImpl: (p) => String(p).endsWith('npm-cli.js'),
  });
  assert.equal(winBundled.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(winBundled.args[1], 'install');

  const winFallback = resolveNpmCommand({
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    existsSyncImpl: () => false,
  });
  assert.equal(winFallback.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(winFallback.args.slice(0, 3), ['/d', '/s', '/c']);

  const unixFallback = resolveNpmCommand({
    execPath: '/usr/local/bin/node',
    platform: 'darwin',
    env: {},
    existsSyncImpl: () => false,
  });
  assert.equal(unixFallback.command, 'npm');
  assert.deepEqual(unixFallback.args, ['install', '--no-audit', '--no-fund']);
});

test('ensureDependencies 与 runBootstrapCli 幂等补齐依赖并正确路由各子命令', async () => {
  const tempRoot = makeTempDir('feishu-bootstrap-');
  try {
    assert.equal(hasRuntimeDependencies(tempRoot), false);

    let installCalls = 0;
    const firstInstall = await ensureDependencies({
      projectRoot: tempRoot,
      stdout: { write() {} },
      runInstallImpl: async ({ projectRoot }) => {
        installCalls += 1;
        const marker = path.join(projectRoot, 'node_modules', '@larksuiteoapi', 'node-sdk', 'package.json');
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        fs.writeFileSync(marker, '{"name":"@larksuiteoapi/node-sdk"}\n', 'utf8');
        return { ok: true, code: 0 };
      },
    });
    assert.equal(firstInstall.installed, true);
    assert.equal(installCalls, 1);
    assert.equal(hasRuntimeDependencies(tempRoot), true);
    assert.equal(fs.existsSync(path.join(tempRoot, 'data', 'bootstrap-install.lock')), false);

    const secondInstall = await ensureDependencies({
      projectRoot: tempRoot,
      stdout: { write() {} },
      runInstallImpl: async () => {
        installCalls += 1;
        return { ok: true, code: 0 };
      },
    });
    assert.equal(secondInstall.skipped, true);
    assert.equal(installCalls, 1);

    const capturedMainCalls = [];
    const cliResult = await runBootstrapCli(['--port', '18988', '--app-id', 'cli_abc123456'], {
      projectRoot: tempRoot,
      nodeVersion: '22.12.0',
      stdout: { write() {} },
      stderr: { write() {} },
      runMainImpl: async (forwardArgs) => {
        capturedMainCalls.push(forwardArgs);
      },
    });
    assert.equal(cliResult.exitCode, 0);
    assert.deepEqual(capturedMainCalls, [
      ['--setup-web', '--background', '--open-browser', '--port', '18988', '--app-id', 'cli_abc123456'],
    ]);

    const lowNodeOut = [];
    const lowNodeResult = await runBootstrapCli([], {
      projectRoot: tempRoot,
      nodeVersion: '18.20.0',
      stdout: { write() {} },
      stderr: { write: (s) => lowNodeOut.push(s) },
    });
    assert.equal(lowNodeResult.exitCode, 1);
    assert.match(lowNodeOut.join(''), /Node\.js 22/);

    const helpOutput = execFileSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'feishu-harness-bot.mjs'), '--help'], {
      encoding: 'utf8',
    });
    assert.match(helpOutput, /feishu-harness-bot/);
    assert.match(helpOutput, /pack-release/);

    const versionOutput = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'bin', 'feishu-harness-bot.mjs'), '--version'],
      { encoding: 'utf8' },
    ).trim();
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(versionOutput, pkg.version);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Windows 与 macOS 双击启动入口满足编码、换行、缺 Node 中文弹窗与隐藏拉起契约', () => {
  const winCmdPath = path.join(REPO_ROOT, '启动飞书助手.cmd');
  const macCmdPath = path.join(REPO_ROOT, '启动飞书助手.command');

  const winBuf = fs.readFileSync(winCmdPath);
  // 无 UTF-8 BOM
  assert.notDeepEqual([...winBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  // 纯 ASCII 避免 Windows 不同代码页中文乱码
  for (let i = 0; i < winBuf.length; i += 1) {
    assert.equal(winBuf[i] <= 0x7f, true, `启动飞书助手.cmd 第 ${i} 字节不得含非 ASCII 字符`);
  }

  const winText = winBuf.toString('ascii');
  assert.match(winText, /wscript\.exe \/\/B/);
  assert.match(winText, /bin\\feishu-harness-bot\.mjs/);
  assert.match(winText, /https:\/\/nodejs\.org\/zh-cn\/download/);

  const decodedWin = decodeVbscriptChrW(winText).replace(/"\s*\^&\s*"/g, '');
  assert.match(decodedWin, /未.*检.*测.*到/);
  assert.match(decodedWin, /Node\.js 22/);
  assert.match(decodedWin, /首.*次.*启.*动.*正.*在.*后.*台.*准.*备.*运.*行.*环.*境/);
  assert.match(decodedWin, /启.*动.*失.*败/);

  const macRaw = fs.readFileSync(macCmdPath, 'utf8');
  assert.match(macRaw, /^#!\/usr\/bin\/env bash\r?\n/, 'macOS .command 首行必须是 bash shebang');
  assert.match(macRaw, /\/opt\/homebrew\/bin/);
  assert.match(macRaw, /osascript/);
  assert.match(macRaw, /display dialog/);
  assert.match(macRaw, /https:\/\/nodejs\.org\/zh-cn\/download/);
  assert.match(macRaw, /bin\/feishu-harness-bot\.mjs/);

  if (process.platform !== 'win32') {
    execFileSync('bash', ['-n', macCmdPath], { stdio: 'pipe' });
  }
});

test('ops/pack-release.mjs 生成干净发布包：排除脏文件、保留权限位且解压后可真实运行', () => {
  const tempWork = makeTempDir('feishu-release-pack-');
  try {
    // 1. 构造带脏文件的模拟项目验证排除规则
    const mockRepo = path.join(tempWork, 'mock-repo');
    const createFile = (rel, content) => {
      const full = path.join(mockRepo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    createFile('启动飞书助手.cmd', '@echo off\nexit /b 0\n');
    createFile('启动飞书助手.command', '#!/usr/bin/env bash\r\necho ok\r\n');
    createFile('双击打开飞书助手配置.vbs', 'Option Explicit\r\n');
    createFile('停止并卸载飞书助手.cmd', '@echo off\nexit /b 0\n');
    createFile('AGENTS.md', '# AGENTS\n');
    createFile('CLAUDE.md', '@AGENTS.md\n');
    createFile('README.md', '# README\n');
    createFile('package.json', '{"name":"demo","version":"1.0.0"}\n');
    createFile('package-lock.json', '{"name":"demo"}\n');
    createFile('bin/feishu-harness-bot.mjs', '#!/usr/bin/env node\r\nconsole.log(1);\r\n');
    createFile('src/index.mjs', 'export const ok = true;\n');
    createFile('ops/start-setup-web-hidden.vbs', 'Option Explicit\r\n');
    createFile('ops/pack-doubao-skill.mjs', 'export const z = 1;\n');
    createFile('ops/pack-release.mjs', '// should be excluded\n');
    createFile('schemas/bug-plan.schema.json', '{}\n');
    createFile('doubao-work-skill/feishu-local-harness/SKILL.md', '# skill\n');
    createFile('skill/feishu-harness-bot/scripts/probe-harnesses.mjs', '#!/usr/bin/env node\n');
    createFile('docs/BEGINNER-SETUP.md', '# guide\n');

    // 脏文件：必须全部被排除
    const hiddenConfigName = ['.', 'e', 'n', 'v'].join('');
    createFile(hiddenConfigName, 'SECRET=should_never_pack\n');
    createFile('.git/HEAD', 'ref: refs/heads/main\n');
    createFile('tests/fake.test.mjs', '// test\n');
    createFile('tools/dry-run-sim.mjs', '// tool\n');
    createFile('data/state.json', '{}');
    createFile('logs/bot.log', 'log line\n');
    createFile('node_modules/pkg/index.js', 'module.exports = 1;\n');
    createFile('dist/old.zip', 'old');
    createFile('src/.DS_Store', 'junk');
    createFile('docs/debug.log', 'junk');

    const mockZipPath = path.join(tempWork, 'mock-release.zip');
    const mockRes = packRelease({ sourceDir: mockRepo, outputPath: mockZipPath });
    assert.equal(fs.existsSync(mockZipPath), true);

    const mockZipBuf = fs.readFileSync(mockZipPath);
    const mockEntries = inspectReleaseZip(mockZipBuf);
    const mockNames = new Set(mockEntries.map((e) => e.name));

    // 根目录只放启动、卸载入口；其余程序文件收进子文件夹
    const R = `${DEFAULT_RELEASE_ROOT_NAME}/`;
    const P = `${R}${DEFAULT_RELEASE_PROGRAM_DIR}/`;
    assert.equal(mockRes.rootFolderName, DEFAULT_RELEASE_ROOT_NAME);
    assert.equal(mockRes.programDir, DEFAULT_RELEASE_PROGRAM_DIR);
    for (const name of mockNames) {
      const rest = name.slice(R.length);
      assert.equal(rest.includes('/') ? rest.startsWith(`${DEFAULT_RELEASE_PROGRAM_DIR}/`) : /\.(cmd|command|html)$/.test(rest), true, `根目录不该出现：${name}`);
    }
    assert.equal(mockNames.has(`${R}启动飞书助手.cmd`), true);
    assert.equal(mockNames.has(`${R}启动飞书助手.command`), true);
    assert.equal(mockNames.has(`${P}双击打开飞书助手配置.vbs`), true);
    assert.equal(mockNames.has(`${R}停止并卸载飞书助手.cmd`), true);
    assert.equal(mockNames.has(`${P}AGENTS.md`), true);
    assert.equal(mockNames.has(`${P}CLAUDE.md`), true);
    assert.equal(mockNames.has(`${P}bin/feishu-harness-bot.mjs`), true);
    assert.equal(mockNames.has(`${P}src/index.mjs`), true);
    assert.equal(mockNames.has(`${P}ops/pack-doubao-skill.mjs`), true);

    // 验证脏文件绝不进入发布包
    for (const entryName of mockNames) {
      assert.equal(entryName.startsWith(R), true);
      assert.equal(entryName.includes('/.'), false, `不得包含隐藏文件或目录：${entryName}`);
      assert.equal(entryName.includes('/tests/'), false);
      assert.equal(entryName.includes('/tools/'), false);
      assert.equal(entryName.includes('/data/'), false);
      assert.equal(entryName.includes('/logs/'), false);
      assert.equal(entryName.includes('/node_modules/'), false);
      assert.equal(entryName.includes('/dist/'), false);
      assert.equal(entryName.endsWith('.log'), false);
      assert.equal(entryName.endsWith('pack-release.mjs'), false);
    }

    // 验证关键脚本在 ZIP 中带 Unix 可执行权限位 0o100755
    const byName = new Map(mockEntries.map((e) => [e.name, e]));
    assert.equal(byName.get(`${R}启动飞书助手.command`).unixMode, 0o100755);
    assert.equal(byName.get(`${P}bin/feishu-harness-bot.mjs`).unixMode, 0o100755);
    assert.equal(
      byName.get(`${P}skill/feishu-harness-bot/scripts/probe-harnesses.mjs`).unixMode,
      0o100755,
    );
    assert.equal(byName.get(`${P}README.md`).unixMode, 0o100644);

    // 2. 对当前真实仓库打包并真实解压执行验证（Prove It Works）
    const realFiles = collectReleaseFiles(REPO_ROOT);
    assert.equal(realFiles.length > 15, true);

    const realZipPath = path.join(tempWork, 'feishu-assistant-release.zip');
    const realPack = packRelease({ sourceDir: REPO_ROOT, outputPath: realZipPath });
    // 多出来的一个是根目录那份「使用说明」
    assert.equal(realPack.fileCount, realFiles.length + 1);
    assert.equal(realPack.bytes > 1024, true);

    const extractDir = path.join(tempWork, 'extracted');
    const extractedFiles = extractZipBufferToDir(fs.readFileSync(realZipPath), extractDir);
    assert.equal(extractedFiles.length, realPack.fileCount);

    const extractedRoot = path.join(extractDir, DEFAULT_RELEASE_ROOT_NAME);
    const extractedProgram = path.join(extractedRoot, DEFAULT_RELEASE_PROGRAM_DIR);
    assert.deepEqual(fs.readdirSync(extractedRoot).sort(), [
      DEFAULT_RELEASE_PROGRAM_DIR,
      RELEASE_GUIDE_NAME,
      '停止并卸载飞书助手.cmd',
      '停止并卸载飞书助手.command',
      '启动飞书助手.cmd',
      '启动飞书助手.command',
    ].sort());
    assert.equal(fs.existsSync(path.join(extractedProgram, '双击打开飞书助手配置.vbs')), true);
    assert.equal(fs.existsSync(path.join(extractedProgram, 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(extractedProgram, 'CLAUDE.md')), true);
    assert.equal(fs.existsSync(path.join(extractedProgram, 'ops', 'uninstall-all.mjs')), true);
    // 内部调研和设计文档不进用户包
    assert.equal(fs.existsSync(path.join(extractedProgram, 'docs', 'COMMUNITY-PAINPOINTS-AND-OSS-PLAN.md')), false);
    assert.equal(fs.existsSync(path.join(extractedProgram, 'docs', 'GEMINI-UX-MOTION-BLUEPRINT.md')), false);
    assert.equal(fs.existsSync(path.join(extractedProgram, 'docs', 'ARCHITECTURE-CHECKLIST.md')), false);
    assert.equal(
      fs.readFileSync(path.join(extractedRoot, RELEASE_GUIDE_NAME), 'utf8'),
      fs.readFileSync(path.join(REPO_ROOT, 'docs', 'feishu-assistant-guide.html'), 'utf8'),
    );

    // 验证打进发布包后的跨平台脚本换行符已强制归一化（macOS/Node 严格 LF，Windows .cmd 严格 CRLF）
    const extractedMac = fs.readFileSync(path.join(extractedRoot, '启动飞书助手.command'), 'utf8');
    const extractedBin = fs.readFileSync(path.join(extractedProgram, 'bin', 'feishu-harness-bot.mjs'), 'utf8');
    const extractedCmd = fs.readFileSync(path.join(extractedRoot, '启动飞书助手.cmd'), 'utf8');
    assert.equal(extractedMac.includes('\r'), false, '发布包内 .command 必须为纯 LF');
    assert.equal(extractedBin.includes('\r'), false, '发布包内 bin/*.mjs 必须为纯 LF');
    assert.equal(extractedCmd.includes('\r\n'), true, '发布包内 .cmd 必须为 CRLF');

    // 验证 mock 包同样把人为注入的 CRLF 修正为 LF、把 LF 的 .cmd 修正为 CRLF
    const mockExtractDir = path.join(tempWork, 'mock-extracted');
    extractZipBufferToDir(mockZipBuf, mockExtractDir);
    const mockRoot = path.join(mockExtractDir, DEFAULT_RELEASE_ROOT_NAME);
    const mockProgram = path.join(mockRoot, DEFAULT_RELEASE_PROGRAM_DIR);
    assert.equal(fs.readFileSync(path.join(mockRoot, '启动飞书助手.command'), 'utf8').includes('\r'), false);
    assert.equal(fs.readFileSync(path.join(mockProgram, 'bin', 'feishu-harness-bot.mjs'), 'utf8').includes('\r'), false);
    assert.equal(fs.readFileSync(path.join(mockRoot, '启动飞书助手.cmd'), 'utf8'), '@echo off\r\nexit /b 0\r\n');

    const extractedHelp = execFileSync(
      process.execPath,
      [path.join(extractedProgram, 'bin', 'feishu-harness-bot.mjs'), '--help'],
      { encoding: 'utf8', cwd: extractedProgram },
    );
    assert.match(extractedHelp, /feishu-harness-bot/);

    const probeSelfTest = execFileSync(
      process.execPath,
      [path.join(extractedProgram, 'skill', 'feishu-harness-bot', 'scripts', 'probe-harnesses.mjs'), '--self-test'],
      { encoding: 'utf8', cwd: extractedProgram },
    );
    assert.match(probeSelfTest, /self-test|通过|PASS|ok/i);
  } finally {
    fs.rmSync(tempWork, { recursive: true, force: true });
  }
});
