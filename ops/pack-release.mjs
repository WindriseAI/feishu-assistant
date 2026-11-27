import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { crc32, listZipEntries } from './pack-doubao-skill.mjs';

import { assertNoOwnerLeaks, collectOwnerFingerprints } from './owner-leak-guard.mjs';
import { isDirectRun as isDirectRunOf } from '../src/infra/direct-run.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;

export const DEFAULT_RELEASE_ROOT_NAME = '飞书助手';
export const DEFAULT_RELEASE_OUTPUT = path.join(PROJECT_ROOT, 'dist', '飞书助手.zip');

// 发布包根目录只放新用户要点的东西：启动、停止并卸载（Windows 和苹果电脑各一个）和使用说明；
// 其余程序文件统一收进这个子文件夹，启动和卸载入口会自己找到它。
export const DEFAULT_RELEASE_PROGRAM_DIR = '程序文件';
export const RELEASE_TOP_LEVEL_FILES = Object.freeze([
  '启动飞书助手.cmd',
  '启动飞书助手.command',
  '停止并卸载飞书助手.cmd',
  '停止并卸载飞书助手.command',
]);
export const RELEASE_GUIDE_SOURCE = 'docs/feishu-assistant-guide.html';
export const RELEASE_GUIDE_NAME = '使用说明.html';

export const RELEASE_INCLUDE_FILES = Object.freeze([
  '启动飞书助手.cmd',
  '启动飞书助手.command',
  '双击打开飞书助手配置.vbs',
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'package.json',
  'package-lock.json',
]);

export const RELEASE_OPTIONAL_INCLUDE_FILES = Object.freeze([
  '停止并卸载飞书助手.cmd',
  '停止并卸载飞书助手.command',
]);

export const RELEASE_INCLUDE_DIRS = Object.freeze([
  'bin',
  'src',
  'ops',
  'schemas',
  'doubao-work-skill',
  'skill',
  'docs',
]);

export const RELEASE_OPTIONAL_INCLUDE_DIRS = Object.freeze([
  'permissions',
]);

const EXCLUDED_RELATIVE_PATHS = new Set([
  'ops/pack-release.mjs',
  'ops/open-control-center.vbs',
  // 内部调研和设计过程文档，用户用不上
  'docs/COMMUNITY-PAINPOINTS-AND-OSS-PLAN.md',
  'docs/GEMINI-UX-MOTION-BLUEPRINT.md',
  'docs/ARCHITECTURE-CHECKLIST.md',
]);

const EXCLUDED_FILE_NAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

const EXECUTABLE_PATHS = new Set([
  '启动飞书助手.command',
  '停止并卸载飞书助手.command',
  'ops/uninstall-all.mjs',
  'bin/feishu-harness-bot.mjs',
  'src/onboarding/unbox-bootstrap.mjs',
  'skill/feishu-harness-bot/scripts/probe-harnesses.mjs',
]);

function normalizeZipEntryName(name) {
  return String(name || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function shouldSkipName(name) {
  if (!name) return true;
  if (name.startsWith('.')) return true;
  if (EXCLUDED_FILE_NAMES.has(name)) return true;
  if (name.endsWith('.log')) return true;
  return false;
}

function isExecutableRelPath(relPath) {
  const normalized = normalizeZipEntryName(relPath);
  if (EXECUTABLE_PATHS.has(normalized)) return true;
  if (normalized.endsWith('.command') || normalized.endsWith('.sh')) return true;
  return false;
}

/**
 * 打包时强制修正跨平台脚本换行符，避免 Windows git autocrlf 污染 macOS / Linux 可执行脚本。
 */
export function normalizeReleaseFileBytes(relPath, rawBuffer) {
  const normalized = normalizeZipEntryName(relPath);
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);

  if (isExecutableRelPath(normalized)) {
    const text = buf.toString('utf8').replace(/\r\n/g, '\n');
    return Buffer.from(text, 'utf8');
  }

  if (normalized.endsWith('.cmd') || normalized.endsWith('.vbs')) {
    const text = buf.toString('utf8').replace(/\r?\n/g, '\r\n');
    return Buffer.from(text, 'utf8');
  }

  return buf;
}

function collectDirectoryRecursive(rootDir, currentDir, acc) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  for (const item of entries) {
    if (shouldSkipName(item.name)) continue;
    const fullPath = path.join(currentDir, item.name);
    const relPath = normalizeZipEntryName(path.relative(rootDir, fullPath));
    if (EXCLUDED_RELATIVE_PATHS.has(relPath)) continue;

    if (item.isDirectory()) {
      collectDirectoryRecursive(rootDir, fullPath, acc);
    } else if (item.isFile()) {
      const stat = fs.statSync(fullPath);
      acc.push({
        fullPath,
        relPath,
        mtime: stat.mtime,
        mode: isExecutableRelPath(relPath) ? 0o100755 : 0o100644,
      });
    }
  }
}

/**
 * 收集干净发布包白名单文件列表（排除 git、测试、日志、临时数据、本地隐藏凭据文件与开发打包器本身）。
 */
export function collectReleaseFiles(sourceDir = PROJECT_ROOT) {
  const resolvedSource = path.resolve(sourceDir);
  if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isDirectory()) {
    throw new Error(`Release source directory not found: ${resolvedSource}`);
  }

  const collected = [];
  const seen = new Set();

  for (const relFile of RELEASE_INCLUDE_FILES) {
    const normalized = normalizeZipEntryName(relFile);
    if (EXCLUDED_RELATIVE_PATHS.has(normalized)) continue;
    const fullPath = path.join(resolvedSource, relFile);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new Error(`Required release file missing: ${relFile}`);
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const stat = fs.statSync(fullPath);
    collected.push({
      fullPath,
      relPath: normalized,
      mtime: stat.mtime,
      mode: isExecutableRelPath(normalized) ? 0o100755 : 0o100644,
    });
  }

  for (const relFile of RELEASE_OPTIONAL_INCLUDE_FILES) {
    const normalized = normalizeZipEntryName(relFile);
    if (EXCLUDED_RELATIVE_PATHS.has(normalized)) continue;
    const fullPath = path.join(resolvedSource, relFile);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const stat = fs.statSync(fullPath);
    collected.push({
      fullPath,
      relPath: normalized,
      mtime: stat.mtime,
      mode: isExecutableRelPath(normalized) ? 0o100755 : 0o100644,
    });
  }

  for (const relDir of RELEASE_INCLUDE_DIRS) {
    const dirPath = path.join(resolvedSource, relDir);
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      throw new Error(`Required release directory missing: ${relDir}`);
    }
    const dirFiles = [];
    collectDirectoryRecursive(resolvedSource, dirPath, dirFiles);
    for (const file of dirFiles) {
      if (seen.has(file.relPath)) continue;
      seen.add(file.relPath);
      collected.push(file);
    }
  }

  for (const relDir of RELEASE_OPTIONAL_INCLUDE_DIRS) {
    const dirPath = path.join(resolvedSource, relDir);
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      continue;
    }
    const dirFiles = [];
    collectDirectoryRecursive(resolvedSource, dirPath, dirFiles);
    for (const file of dirFiles) {
      if (seen.has(file.relPath)) continue;
      seen.add(file.relPath);
      collected.push(file);
    }
  }

  collected.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return collected;
}

/**
 * 构造支持 Unix 文件权限位（如 macOS `.command` 的 0o100755）的标准 ZIP Buffer。
 */
export function createReleaseZipBuffer(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Release ZIP archive requires at least one entry');
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const entryName = normalizeZipEntryName(entry.name);
    if (!entryName) {
      throw new Error('ZIP entry name cannot be empty');
    }

    const nameBuf = Buffer.from(entryName, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const checksum = crc32(rawData);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime instanceof Date ? entry.mtime : new Date());

    const wantCompress = entry.compress !== false && rawData.length > 0;
    const deflated = wantCompress
      ? zlib.deflateRawSync(rawData, { level: zlib.constants.Z_DEFAULT_COMPRESSION })
      : null;
    const useDeflate = Boolean(deflated && deflated.length < rawData.length);
    const method = useDeflate ? 8 : 0;
    const compressedData = useDeflate ? deflated : rawData;
    const unixMode = Number.isInteger(entry.mode) ? entry.mode : 0o100644;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressedData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // Unix, ZIP 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(((unixMode & 0xffff) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedData.length;
  }

  const centralDirBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuffer, eocd]);
}

/**
 * 解析 ZIP 中央目录（附加 Unix mode 权限位），便于发布验证。
 */
export function inspectReleaseZip(zipBuffer) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const baseEntries = listZipEntries(buf);

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      eocdOffset = pos;
      break;
    }
  }
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = centralDirOffset;

  return baseEntries.map((entry) => {
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    cursor += 46 + nameLen + extraLen + commentLen;
    return {
      ...entry,
      unixMode: (externalAttr >>> 16) & 0xffff,
    };
  });
}

/**
 * 将标准 ZIP Buffer 校验 CRC 并安全解压到目标目录（防路径穿越）。
 */
export function extractZipBufferToDir(zipBuffer, targetDir) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const resolvedTarget = path.resolve(targetDir);
  fs.mkdirSync(resolvedTarget, { recursive: true });

  const entries = inspectReleaseZip(buf);
  const extractedPaths = [];

  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const localOffset = entry.localHeaderOffset;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid local header for entry: ${entry.name}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);

    let content;
    if (entry.method === 0) {
      content = Buffer.from(compressed);
    } else if (entry.method === 8) {
      content = zlib.inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
    }

    const actualCrc = crc32(content);
    if (actualCrc !== entry.crc32 || content.length !== entry.uncompressedSize) {
      throw new Error(`CRC or size mismatch for entry: ${entry.name}`);
    }

    const outPath = path.resolve(resolvedTarget, entry.name);
    const relCheck = path.relative(resolvedTarget, outPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Refusing unsafe ZIP entry path: ${entry.name}`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content);
    if (process.platform !== 'win32' && (entry.unixMode & 0o111) !== 0) {
      fs.chmodSync(outPath, entry.unixMode & 0o777);
    }
    extractedPaths.push(outPath);
  }

  return extractedPaths;
}

/**
 * 一键生成面向普通用户的干净发布包 `dist/feishu-assistant-release.zip`（原子写入，防半截产物）。
 */
export function packRelease(options = {}) {
  const sourceDir = path.resolve(options.sourceDir || PROJECT_ROOT);
  const outputPath = path.resolve(options.outputPath || DEFAULT_RELEASE_OUTPUT);
  const rootFolderName =
    options.rootFolderName !== undefined
      ? normalizeZipEntryName(options.rootFolderName)
      : DEFAULT_RELEASE_ROOT_NAME;
  const programDir =
    options.programDirName !== undefined
      ? normalizeZipEntryName(options.programDirName)
      : DEFAULT_RELEASE_PROGRAM_DIR;
  const topLevel = new Set(RELEASE_TOP_LEVEL_FILES);
  const withRoot = (name) => (rootFolderName ? `${rootFolderName}/${name}` : name);
  const placeOf = (relPath) => (programDir && !topLevel.has(relPath) ? `${programDir}/${relPath}` : relPath);

  const files = collectReleaseFiles(sourceDir);
  if (files.length === 0) {
    throw new Error(`No release files collected from: ${sourceDir}`);
  }

  const entries = files.map((file) => ({
    name: withRoot(placeOf(file.relPath)),
    data: normalizeReleaseFileBytes(file.relPath, fs.readFileSync(file.fullPath)),
    mtime: file.mtime,
    mode: file.mode,
  }));
  // 使用说明放一份在根目录，双击就用浏览器打开。
  const guide = files.find((file) => file.relPath === RELEASE_GUIDE_SOURCE);
  if (guide && programDir) {
    entries.push({
      name: withRoot(RELEASE_GUIDE_NAME),
      data: fs.readFileSync(guide.fullPath),
      mtime: guide.mtime,
      mode: 0o100644,
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  // 发出去之前拦一道：不许带打包这台电脑负责人的路径、账号或其他技能。
  if (options.skipOwnerLeakCheck !== true) {
    assertNoOwnerLeaks(
      entries,
      options.ownerFingerprints || collectOwnerFingerprints({ projectRoot: PROJECT_ROOT }),
    );
  }
  const zipBuffer = createReleaseZipBuffer(entries);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, zipBuffer);
    fs.renameSync(tmpPath, outputPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }

  return {
    sourceDir,
    outputPath,
    rootFolderName,
    programDir,
    entryNames: entries.map((e) => e.name),
    fileCount: entries.length,
    bytes: zipBuffer.length,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--out' || arg === '-o') && argv[i + 1]) {
      opts.outputPath = argv[i + 1];
      i += 1;
    } else if ((arg === '--src' || arg === '-s') && argv[i + 1]) {
      opts.sourceDir = argv[i + 1];
      i += 1;
    } else if (arg === '--root-name' && argv[i + 1]) {
      opts.rootFolderName = argv[i + 1];
      i += 1;
    } else if (arg === '--flat') {
      opts.programDirName = '';
    }
  }
  return opts;
}

const isDirectRun = isDirectRunOf(import.meta.url);
if (isDirectRun) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    const result = packRelease(cliOpts);
    console.log(`已生成干净发布包：${result.outputPath}`);
    console.log(`顶层目录：${result.rootFolderName || '(根目录)'}`);
    console.log(`程序文件夹：${result.programDir || '(不分子文件夹)'}`);
    console.log(`包含文件：${result.fileCount} 个（${result.bytes} 字节）`);
  } catch (err) {
    console.error(`发布包打包失败：${err?.message || String(err)}`);
    process.exit(1);
  }
}
