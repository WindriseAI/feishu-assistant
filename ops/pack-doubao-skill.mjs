import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { assertNoOwnerLeaks, collectOwnerFingerprints } from './owner-leak-guard.mjs';
import { isDirectRun as isDirectRunOf } from '../src/infra/direct-run.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * 标准 IEEE 802.3 CRC-32（ZIP 归档使用）。
 */
export function crc32(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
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

function normalizeZipEntryName(name) {
  return String(name || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

/**
 * 纯 Node.js 零依赖构造标准 `.zip` 二进制 Buffer（支持 Deflate 压缩与 UTF-8 文件名）。
 *
 * @param {Array<{ name: string, data: Buffer | string, mtime?: Date, compress?: boolean }>} entries
 */
export function createZipBuffer(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ZIP archive requires at least one entry');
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
    const deflated = wantCompress ? zlib.deflateRawSync(rawData, { level: zlib.constants.Z_DEFAULT_COMPRESSION }) : null;
    const useDeflate = Boolean(deflated && deflated.length < rawData.length);

    const method = useDeflate ? 8 : 0;
    const compressedData = useDeflate ? deflated : rawData;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressedData);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // version made by (Unix, 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attributes (regular file)
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressedData.length;
  }

  const centralDirBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // total entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralDirBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16); // offset of start of central directory
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuffer, eocd]);
}

/**
 * 解析标准 ZIP Buffer 的中央目录条目列表（含方法、CRC、偏移量与尺寸），便于校验打包完整性。
 */
export function listZipEntries(zipBuffer) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error('Buffer too small to be a valid ZIP archive');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('End of Central Directory signature not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid Central Directory header at index ${i}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const entryCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    entries.push({
      name,
      method,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function collectFilesRecursive(rootDir, currentDir = rootDir, acc = []) {
  const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of dirEntries) {
    if (item.name === '.DS_Store' || item.name === 'Thumbs.db') continue;
    const fullPath = path.join(currentDir, item.name);
    if (item.isDirectory()) {
      collectFilesRecursive(rootDir, fullPath, acc);
    } else if (item.isFile()) {
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const stat = fs.statSync(fullPath);
      acc.push({
        fullPath,
        relPath,
        mtime: stat.mtime,
      });
    }
  }
  return acc;
}

/**
 * 将 `doubao-work-skill/feishu-local-harness/` 打包成标准 `.zip` 技能包。
 */
export function packDoubaoSkill(options = {}) {
  const sourceDir = path.resolve(
    options.sourceDir || path.join(PROJECT_ROOT, 'doubao-work-skill', 'feishu-local-harness'),
  );
  const outputPath = path.resolve(
    options.outputPath || path.join(PROJECT_ROOT, 'dist', 'feishu-local-harness-skill.zip'),
  );
  const rootFolderName =
    options.rootFolderName !== undefined ? normalizeZipEntryName(options.rootFolderName) : path.basename(sourceDir);

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(`Skill source directory not found: ${sourceDir}`);
  }

  const skillMdPath = path.join(sourceDir, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) {
    throw new Error(`SKILL.md not found in skill directory: ${sourceDir}`);
  }

  const files = collectFilesRecursive(sourceDir);
  if (files.length === 0) {
    throw new Error(`No files found under skill directory: ${sourceDir}`);
  }

  const entries = files.map((file) => ({
    name: rootFolderName ? `${rootFolderName}/${file.relPath}` : file.relPath,
    data: fs.readFileSync(file.fullPath),
    mtime: file.mtime,
  }));

  // 发出去之前拦一道：不许带打包这台电脑负责人的路径、账号或其他技能。
  if (options.skipOwnerLeakCheck !== true) {
    assertNoOwnerLeaks(
      entries,
      options.ownerFingerprints || collectOwnerFingerprints({ projectRoot: PROJECT_ROOT }),
    );
  }
  const zipBuffer = createZipBuffer(entries);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, zipBuffer);

  return {
    sourceDir,
    outputPath,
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
    }
  }
  return opts;
}

const isDirectRun = isDirectRunOf(import.meta.url);
if (isDirectRun) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    const result = packDoubaoSkill(cliOpts);
    console.log(`已打包豆包工作技能包：${result.outputPath}`);
    console.log(`包含文件（${result.fileCount} 个，${result.bytes} 字节）：`);
    for (const name of result.entryNames) {
      console.log(`  - ${name}`);
    }
  } catch (err) {
    console.error(`打包失败：${err?.message || String(err)}`);
    process.exit(1);
  }
}
