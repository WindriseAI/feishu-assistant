import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOUBAO_LOCAL_SKILL_NAME = 'feishu-local-ai';
export const DOUBAO_LOCAL_SKILL_MODE = 'local-native';
export const DOUBAO_LOCAL_SKILL_VERSION = 2;
export const DOUBAO_LOCAL_SKILL_MARKER = '.feishu-local-ai-install.json';
const MARKER_PRODUCT = 'feishu-harness-bot';

// 只装进豆包工作专属的 ~/Doubao/skills；不碰 ~/.agents/skills（那里 Codex、Claude、Antigravity 也会加载）。
const SKILL_PARENT_SEGMENTS = ['Doubao', 'skills'];
const LEGACY_SHARED_SEGMENTS = ['.agents', 'skills', DOUBAO_LOCAL_SKILL_NAME];

const ASSETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'doubao-local-skill-assets');
const RUNNER_REL = 'scripts/run-local-ai.mjs';
const CONFIG_REL = 'local-config.json';

// git 在 Windows 上可能把模板检出成 CRLF；装出去的文件统一用 LF，SKILL.md 头部解析才稳定。
const readAsset = (name) => fs.readFileSync(path.join(ASSETS_DIR, name), 'utf8').replace(/\r\n/g, '\n');
export const DOUBAO_LOCAL_SKILL_RUNNER_SOURCE = readAsset('run-local-ai.mjs');
export const DOUBAO_LOCAL_SKILL_MARKDOWN = readAsset('SKILL.template.md');

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function resolveDoubaoLocalSkillDir(homeDir = os.homedir()) {
  return path.join(path.resolve(String(homeDir || os.homedir())), ...SKILL_PARENT_SEGMENTS, DOUBAO_LOCAL_SKILL_NAME);
}

/** 兼容旧调用：现在只返回一个目录。 */
export function resolveDoubaoLocalSkillDirs(homeDir = os.homedir()) {
  return [resolveDoubaoLocalSkillDir(homeDir)];
}

function readMarker(skillDir) {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(skillDir, DOUBAO_LOCAL_SKILL_MARKER), 'utf8'));
    if (marker && marker.product === MARKER_PRODUCT && marker.skill === DOUBAO_LOCAL_SKILL_NAME) return marker;
  } catch {
    // 没有标记或标记损坏。
  }
  return null;
}

function listRelativeFiles(rootDir, current = rootDir, acc = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) listRelativeFiles(rootDir, full, acc);
    else acc.push(path.relative(rootDir, full).split(path.sep).join('/'));
  }
  return acc;
}

/**
 * 判断旧版（没有标记文件的第一版）是不是我们装的：目录里只能有我们写过的三个文件，且内容带我们的指纹。
 * 有任何别的文件就视为用户自己的东西，一律不碰。
 */
export function isLegacyFeishuLocalAiInstall(skillDir) {
  try {
    if (!fs.statSync(skillDir).isDirectory()) return false;
    const files = listRelativeFiles(skillDir).sort();
    const allowed = new Set(['SKILL.md', RUNNER_REL, CONFIG_REL]);
    if (files.length === 0 || files.some((f) => !allowed.has(f))) return false;
    if (!files.includes('SKILL.md') || !files.includes(RUNNER_REL)) return false;
    const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const runner = fs.readFileSync(path.join(skillDir, RUNNER_REL), 'utf8');
    const mdOk = /^name:\s*feishu-local-ai\s*$/m.test(md) && md.includes('本机 AI 助手（feishu-local-ai）');
    const runnerOk =
      runner.includes('TOOL_ALIASES') && runner.includes('chat_with_harness') && runner.includes('本机飞书助手');
    if (!mdOk || !runnerOk) return false;
    if (files.includes(CONFIG_REL)) {
      const cfg = JSON.parse(fs.readFileSync(path.join(skillDir, CONFIG_REL), 'utf8'));
      if (cfg.mode !== DOUBAO_LOCAL_SKILL_MODE) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isOurs(skillDir) {
  return Boolean(readMarker(skillDir)) || isLegacyFeishuLocalAiInstall(skillDir);
}

/**
 * 移进回收站（Windows 回收站 / macOS 废纸篓 / Linux freedesktop Trash），失败返回 false，绝不硬删。
 */
export function moveToTrash(targetPath, { platform = process.platform, homeDir = os.homedir(), spawnSyncImpl = spawnSync } = {}) {
  if (!fs.existsSync(targetPath)) return true;
  if (platform === 'win32') {
    const script =
      "Add-Type -AssemblyName Microsoft.VisualBasic; " +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:FEISHU_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')";
    const res = spawnSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
      env: { ...process.env, FEISHU_TRASH_TARGET: targetPath },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30_000,
    });
    return res.status === 0 && !fs.existsSync(targetPath);
  }
  const trashDir =
    platform === 'darwin' ? path.join(homeDir, '.Trash') : path.join(homeDir, '.local', 'share', 'Trash', 'files');
  try {
    fs.mkdirSync(trashDir, { recursive: true });
    const dest = path.join(trashDir, `${path.basename(targetPath)}-${Date.now()}`);
    fs.renameSync(targetPath, dest);
    return true;
  } catch {
    return false;
  }
}

function writeFileAtomic(targetPath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode });
  try {
    fs.renameSync(tempPath, targetPath);
  } catch {
    try {
      fs.unlinkSync(targetPath);
    } catch {
      // 目标不存在时忽略。
    }
    fs.renameSync(tempPath, targetPath);
  }
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Windows 不支持完整 POSIX 权限，忽略即可。
  }
}

export function getDoubaoLocalSkillStatus({ homeDir = os.homedir() } = {}) {
  const skillDir = resolveDoubaoLocalSkillDir(homeDir);
  const installed = fs.existsSync(path.join(skillDir, 'SKILL.md')) && Boolean(readMarker(skillDir));
  return {
    installed,
    skillDirs: installed ? [skillDir] : [],
    mode: DOUBAO_LOCAL_SKILL_MODE,
  };
}

/** 清理第一版装进 ~/.agents/skills 的旧副本：只清我们装的，且放进回收站。 */
function cleanupLegacySharedCopy(homeDir, trashImpl) {
  const legacyDir = path.join(path.resolve(String(homeDir || os.homedir())), ...LEGACY_SHARED_SEGMENTS);
  if (!fs.existsSync(legacyDir)) return { legacyDir, removed: false, skipped: false };
  if (!isOurs(legacyDir)) return { legacyDir, removed: false, skipped: true };
  const removed = Boolean(trashImpl(legacyDir));
  return { legacyDir, removed, skipped: false };
}

export class DoubaoLocalSkillConflictError extends Error {
  constructor(skillDir) {
    super('这台电脑上已经有一个同名的 feishu-local-ai 技能，但不是飞书助手装的。为了不覆盖它，这次没有安装。');
    this.code = 'LOCAL_SKILL_CONFLICT';
    this.skillDir = skillDir;
  }
}

export function installDoubaoLocalSkill({
  homeDir = os.homedir(),
  configFilePath = '',
  mcpPort = 18920,
  trashImpl = moveToTrash,
} = {}) {
  const home = path.resolve(String(homeDir || os.homedir()));
  const skillDir = resolveDoubaoLocalSkillDir(home);
  const previousMarker = readMarker(skillDir);
  if (fs.existsSync(skillDir) && !previousMarker && !isLegacyFeishuLocalAiInstall(skillDir)) {
    throw new DoubaoLocalSkillConflictError(skillDir);
  }

  // 记录这次新建的父目录，卸载时只收回我们自己建的空目录，用户原有目录一律保留。
  const createdDirs = new Set(Array.isArray(previousMarker?.createdDirs) ? previousMarker.createdDirs : []);
  let cursor = home;
  for (const segment of SKILL_PARENT_SEGMENTS) {
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) createdDirs.add(path.relative(home, cursor).split(path.sep).join('/'));
  }

  const config = {
    version: DOUBAO_LOCAL_SKILL_VERSION,
    mode: DOUBAO_LOCAL_SKILL_MODE,
    mcpPort: Number(mcpPort) || 18920,
    configFilePath: String(configFilePath || ''),
  };
  const files = {
    'SKILL.md': { content: DOUBAO_LOCAL_SKILL_MARKDOWN, mode: 0o644 },
    [RUNNER_REL]: { content: DOUBAO_LOCAL_SKILL_RUNNER_SOURCE, mode: 0o755 },
    [CONFIG_REL]: { content: `${JSON.stringify(config, null, 2)}\n`, mode: 0o600 },
  };
  for (const [rel, file] of Object.entries(files)) {
    writeFileAtomic(path.join(skillDir, ...rel.split('/')), file.content, file.mode);
  }
  const marker = {
    product: MARKER_PRODUCT,
    skill: DOUBAO_LOCAL_SKILL_NAME,
    version: DOUBAO_LOCAL_SKILL_VERSION,
    installedAt: new Date().toISOString(),
    files: Object.fromEntries(Object.entries(files).map(([rel, file]) => [rel, sha256(file.content)])),
    createdDirs: [...createdDirs].sort(),
  };
  writeFileAtomic(path.join(skillDir, DOUBAO_LOCAL_SKILL_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 0o644);

  const legacy = cleanupLegacySharedCopy(home, trashImpl);
  return { ...getDoubaoLocalSkillStatus({ homeDir: home }), legacyCleanup: legacy };
}

function removeDirIfEmpty(dir) {
  try {
    if (fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      return true;
    }
  } catch {
    // 不存在或非空。
  }
  return false;
}

function samePath(a, b) {
  const norm = (p) => path.resolve(String(p));
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/**
 * 技能目录全用户只有一份。给了「本文件夹的配置文件」时，技能若是另一份仍然存在的飞书助手文件夹装的，就不归这次卸载管。
 */
function installedByOtherCopy(skillDir, ownerConfigFilePath) {
  if (!ownerConfigFilePath) return false;
  let installedFor = '';
  try {
    installedFor = String(JSON.parse(fs.readFileSync(path.join(skillDir, CONFIG_REL), 'utf8'))?.configFilePath || '');
  } catch {
    return false;
  }
  if (!installedFor || samePath(installedFor, ownerConfigFilePath)) return false;
  return fs.existsSync(path.join(path.dirname(path.resolve(installedFor)), 'src', 'index.mjs'));
}

/**
 * 卸载：只删我们写过的文件和我们新建的空目录；用户后来放进去的文件和原有目录原样保留。
 * 传入 ownerConfigFilePath 时，另一份仍然存在的飞书助手文件夹装的技能也原样保留。
 */
export function uninstallDoubaoLocalSkill({ homeDir = os.homedir(), trashImpl = moveToTrash, ownerConfigFilePath = '' } = {}) {
  const home = path.resolve(String(homeDir || os.homedir()));
  const skillDir = resolveDoubaoLocalSkillDir(home);
  const removed = [];
  const kept = [];
  const marker = readMarker(skillDir);
  if (installedByOtherCopy(skillDir, ownerConfigFilePath)) {
    return {
      installed: true,
      skillDirs: [skillDir],
      removedSkillDirs: [],
      keptSkillDirs: [skillDir],
      keptForOtherCopy: true,
      mode: DOUBAO_LOCAL_SKILL_MODE,
      legacyCleanup: { removed: false },
    };
  }
  if (marker || isLegacyFeishuLocalAiInstall(skillDir)) {
    const ownFiles = new Set([...Object.keys(marker?.files || {}), 'SKILL.md', RUNNER_REL, CONFIG_REL]);
    for (const rel of ownFiles) {
      const full = path.join(skillDir, ...rel.split('/'));
      try {
        fs.unlinkSync(full);
      } catch {
        // 已不存在。
      }
    }
    try {
      fs.unlinkSync(path.join(skillDir, DOUBAO_LOCAL_SKILL_MARKER));
    } catch {
      // 已不存在。
    }
    removeDirIfEmpty(path.join(skillDir, 'scripts'));
    if (removeDirIfEmpty(skillDir)) removed.push(skillDir);
    else if (fs.existsSync(skillDir)) kept.push(skillDir);
    const createdDirs = Array.isArray(marker?.createdDirs) ? [...marker.createdDirs] : [];
    createdDirs
      .sort((a, b) => b.length - a.length)
      .forEach((rel) => {
        const full = path.join(home, ...String(rel).split('/'));
        if (full.startsWith(home + path.sep)) removeDirIfEmpty(full);
      });
  } else if (fs.existsSync(skillDir)) {
    kept.push(skillDir);
  }
  const legacy = cleanupLegacySharedCopy(home, trashImpl);
  if (legacy.removed) removed.push(legacy.legacyDir);
  return {
    installed: false,
    skillDirs: [],
    removedSkillDirs: removed,
    keptSkillDirs: kept,
    mode: DOUBAO_LOCAL_SKILL_MODE,
    legacyCleanup: legacy,
  };
}
