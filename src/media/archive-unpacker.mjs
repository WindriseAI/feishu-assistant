import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Gunzip, Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import { redactSensitive } from '../logger.mjs';

export const DEFAULT_MAX_UNPACK_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_UNPACK_FILES = 50;
export const DEFAULT_MAX_PROMPT_CHARS = 6_000;
export const DEFAULT_MAX_EXCERPT_FILES = 5;
export const DEFAULT_TAIL_LINES = 40;
export const DEFAULT_MAX_EXCERPT_CHARS_PER_FILE = 1_800;

const MAX_PATH_DEPTH = 16;
const MAX_SEGMENT_LENGTH = 120;
const TAIL_READ_BYTES = 16 * 1024;
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]+/g;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const HIGH_PRIORITY_LOG_NAME_RE = /(error|err|crash|fatal|panic|exception|stderr|fail|stack|trace)/i;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const LOG_EXTENSIONS = new Set(['.log', '.err', '.out', '.trace', '.stack']);
const CONFIG_TEXT_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.xml', '.env']);
const TEXT_EXTENSIONS = new Set([
  ...LOG_EXTENSIONS,
  ...CONFIG_TEXT_EXTENSIONS,
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.rb',
  '.php',
  '.sh',
  '.ps1',
  '.sql',
  '.html',
  '.css',
]);

class ArchiveLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isSupportedArchive(filePathOrName) {
  const lower = String(filePathOrName || '').trim().toLowerCase();
  return lower.endsWith('.zip') || lower.endsWith('.gz') || lower.endsWith('.tgz');
}

function classifyArchiveKind(filePathOrName) {
  const lower = String(filePathOrName || '').trim().toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tgz';
  if (lower.endsWith('.gz')) return 'gz';
  return null;
}

function sanitizeSegment(raw) {
  let name = String(raw || '')
    .replace(WINDOWS_ILLEGAL_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim();
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) return '';

  const ext = path.extname(name);
  let base = ext ? name.slice(0, -ext.length) : name;
  let safeExt = ext;
  if (!base) base = 'file';
  if (WINDOWS_RESERVED_NAME_RE.test(base)) {
    base = `_${base}`;
  }
  if (safeExt.length > 20) {
    safeExt = safeExt.slice(0, 20);
  }
  const maxBaseLen = Math.max(1, MAX_SEGMENT_LENGTH - safeExt.length);
  if (base.length > maxBaseLen) {
    base = base.slice(0, maxBaseLen).replace(/[.\s]+$/, '') || 'file';
  }
  return `${base}${safeExt}`;
}

/**
 * Validate and normalize an archive entry path against traversal, absolute paths,
 * drive prefixes, NUL bytes, and excessive nesting depth.
 *
 * @param {string} rawEntryName
 */
export function validateArchiveEntryPath(rawEntryName) {
  if (typeof rawEntryName !== 'string' || rawEntryName.trim() === '') {
    return { ok: false, code: 'INVALID_PATH', reason: 'empty archive entry path' };
  }
  if (rawEntryName.includes('\0')) {
    return { ok: false, code: 'PATH_TRAVERSAL', reason: 'entry contains NUL byte' };
  }

  const normalized = rawEntryName.replace(/\\/g, '/');

  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    return { ok: false, code: 'PATH_TRAVERSAL', reason: `absolute path rejected: ${rawEntryName}` };
  }

  const rawSegments = normalized.split('/');
  const cleanSegments = [];

  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL',
        reason: `parent directory traversal rejected: ${rawEntryName}`,
      };
    }
    if (segment === '__MACOSX' || segment === '.DS_Store' || segment.startsWith('._')) {
      return { ok: false, ignored: true, code: 'IGNORED_METADATA', reason: 'os metadata entry' };
    }
    if (segment.includes(':')) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL',
        reason: `drive or stream syntax rejected: ${rawEntryName}`,
      };
    }
    const safe = sanitizeSegment(segment);
    if (!safe) {
      return { ok: false, code: 'INVALID_PATH', reason: `invalid path segment: ${rawEntryName}` };
    }
    cleanSegments.push(safe);
  }

  if (cleanSegments.length === 0) {
    return { ok: false, ignored: true, code: 'EMPTY_ENTRY', reason: 'directory or empty entry' };
  }
  if (cleanSegments.length > MAX_PATH_DEPTH) {
    return {
      ok: false,
      code: 'PATH_TOO_DEEP',
      reason: `entry exceeds max path depth (${MAX_PATH_DEPTH})`,
    };
  }

  return {
    ok: true,
    segments: cleanSegments,
    relativePath: cleanSegments.join('/'),
  };
}

function resolveSandboxTarget(sandboxDir, segments, usedRelPaths) {
  let rel = segments.join('/');
  const lowerKey = rel.toLowerCase();

  if (usedRelPaths.has(lowerKey)) {
    const parent = segments.slice(0, -1);
    const leaf = segments[segments.length - 1];
    const ext = path.extname(leaf);
    const base = ext ? leaf.slice(0, -ext.length) : leaf;
    let seq = 1;
    while (seq < 10_000) {
      const candidateLeaf = `${base}_${seq}${ext}`;
      const candidateSegments = [...parent, candidateLeaf];
      const candidateRel = candidateSegments.join('/');
      if (!usedRelPaths.has(candidateRel.toLowerCase())) {
        segments = candidateSegments;
        rel = candidateRel;
        break;
      }
      seq += 1;
    }
  }

  usedRelPaths.add(rel.toLowerCase());
  const targetPath = path.resolve(sandboxDir, ...segments);
  const relativeCheck = path.relative(sandboxDir, targetPath);
  if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    throw new ArchiveLimitError('PATH_TRAVERSAL', `resolved path escapes sandbox: ${rel}`);
  }

  return { relativePath: rel, localPath: targetPath };
}

function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function classifyExtractedFile(relativePath) {
  const ext = path.extname(relativePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'binary';
}

function scoreTextFileForTroubleshooting(relativePath) {
  const lower = relativePath.toLowerCase();
  const base = path.basename(lower);
  const ext = path.extname(lower);
  let score = 0;
  if (HIGH_PRIORITY_LOG_NAME_RE.test(base)) score += 100;
  else if (HIGH_PRIORITY_LOG_NAME_RE.test(lower)) score += 60;
  if (LOG_EXTENSIONS.has(ext)) score += 40;
  else if (CONFIG_TEXT_EXTENSIONS.has(ext)) score += 20;
  else if (ext === '.txt' || ext === '.md') score += 10;
  return score;
}

function looksBinary(buffer) {
  const len = Math.min(buffer.byteLength, 512);
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buffer[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) suspicious += 1;
  }
  return len > 0 && suspicious / len > 0.3;
}

async function readTailExcerpt(localPath, totalSize, { tailLines, maxChars }) {
  let fh = null;
  try {
    fh = await fs.open(localPath, 'r');
    const readLen = Math.min(totalSize, TAIL_READ_BYTES);
    const startOffset = Math.max(0, totalSize - readLen);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, startOffset);
    const slice = buf.subarray(0, bytesRead);
    if (looksBinary(slice)) {
      return null;
    }

    let text = slice.toString('utf8');
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0 && firstNewline < text.length - 1) {
        text = text.slice(firstNewline + 1);
      }
    }

    const lines = text.replace(/\r\n/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }

    const truncatedByLines = lines.length > tailLines || startOffset > 0;
    const selected = lines.slice(-tailLines).join('\n').trim();
    const safeText = redactSensitive(selected);

    if (!safeText) return '';
    if (safeText.length <= maxChars) {
      return truncatedByLines ? `…（已截取文件末尾）\n${safeText}` : safeText;
    }
    return `…（已截取文件末尾）\n${safeText.slice(safeText.length - maxChars)}`;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

/**
 * Decode a ZIP entry filename returned by fflate.
 * Windows Explorer creates ZIP headers without UTF-8 flag (bit 11 = 0) using CP936/GBK,
 * which fflate decodes byte-for-byte as Latin-1 (code points 0x00..0xff).
 * When such pseudo-Latin-1 bytes are detected, try strict UTF-8 first and fall back to gb18030.
 */
export function decodeZipEntryName(rawName) {
  const str = String(rawName || '');
  if (!str) return '';

  let hasExtendedLatin1 = false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code > 0xff) {
      return str;
    }
    if (code >= 0x80) {
      hasExtendedLatin1 = true;
    }
  }

  if (!hasExtendedLatin1) {
    return str;
  }

  const bytes = Uint8Array.from(str, (ch) => ch.charCodeAt(0));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(bytes);
    } catch {
      return str;
    }
  }
}

async function unpackZipStreaming(archivePath, sandboxDir, limits) {
  const { maxTotalBytes, maxFiles } = limits;
  const files = [];
  const blocked = [];
  const skipped = [];
  const usedRelPaths = new Set();
  const pendingWrites = [];

  let totalBytes = 0;
  let acceptedFiles = 0;
  let aborted = false;
  let abortReason = '';

  const unzipper = new Unzip();
  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  unzipper.onfile = (file) => {
    if (aborted) {
      file.terminate?.();
      return;
    }

    const rawName = decodeZipEntryName(file.name);
    if (rawName.endsWith('/') || rawName.endsWith('\\')) {
      return;
    }

    const validation = validateArchiveEntryPath(rawName);
    if (!validation.ok) {
      if (!validation.ignored) {
        blocked.push({
          entry: rawName,
          code: validation.code,
          reason: validation.reason,
        });
      }
      return;
    }

    if (acceptedFiles >= maxFiles) {
      skipped.push({
        entry: rawName,
        code: 'MAX_FILES_EXCEEDED',
        reason: `exceeds maxFiles limit (${maxFiles})`,
      });
      return;
    }

    if (file.compression !== 0 && file.compression !== 8) {
      skipped.push({
        entry: rawName,
        code: 'UNSUPPORTED_COMPRESSION',
        reason: `unsupported zip compression method ${file.compression}`,
      });
      return;
    }

    if (
      Number.isFinite(file.originalSize) &&
      file.originalSize >= 0 &&
      totalBytes + file.originalSize > maxTotalBytes
    ) {
      aborted = true;
      abortReason = `unpacked size exceeds maxTotalBytes (${maxTotalBytes})`;
      blocked.push({
        entry: rawName,
        code: 'ZIP_BOMB_LIMIT_EXCEEDED',
        reason: abortReason,
      });
      return;
    }

    let resolvedTarget;
    try {
      resolvedTarget = resolveSandboxTarget(sandboxDir, validation.segments, usedRelPaths);
    } catch (err) {
      blocked.push({
        entry: rawName,
        code: err.code || 'PATH_TRAVERSAL',
        reason: err.message,
      });
      return;
    }

    acceptedFiles += 1;
    const chunks = [];
    let fileBytes = 0;
    let fileFailed = false;

    file.ondata = (err, chunk, final) => {
      if (aborted || fileFailed) {
        chunks.length = 0;
        return;
      }
      if (err) {
        fileFailed = true;
        chunks.length = 0;
        skipped.push({
          entry: rawName,
          code: 'CORRUPT_ENTRY',
          reason: err.message || 'failed to decompress zip entry',
        });
        return;
      }

      if (chunk && chunk.byteLength > 0) {
        totalBytes += chunk.byteLength;
        fileBytes += chunk.byteLength;
        if (totalBytes > maxTotalBytes) {
          aborted = true;
          fileFailed = true;
          abortReason = `unpacked size exceeds maxTotalBytes (${maxTotalBytes})`;
          chunks.length = 0;
          blocked.push({
            entry: rawName,
            code: 'ZIP_BOMB_LIMIT_EXCEEDED',
            reason: abortReason,
          });
          file.terminate?.();
          return;
        }
        // Copy chunk because fflate may reuse underlying scratch buffers across callbacks.
        chunks.push(Buffer.from(chunk));
      }

      if (final) {
        const content = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, fileBytes);
        chunks.length = 0;
        const kind = classifyExtractedFile(resolvedTarget.relativePath);
        const writeTask = (async () => {
          await fs.mkdir(path.dirname(resolvedTarget.localPath), { recursive: true });
          await fs.writeFile(resolvedTarget.localPath, content);
          files.push({
            relativePath: resolvedTarget.relativePath,
            localPath: resolvedTarget.localPath,
            bytes: fileBytes,
            kind,
          });
        })();
        pendingWrites.push(writeTask);
      }
    };

    file.start();
  };

  const readStream = createReadStream(archivePath, { highWaterMark: 64 * 1024 });
  try {
    for await (const chunk of readStream) {
      if (aborted) {
        readStream.destroy();
        break;
      }
      const bytes =
        chunk instanceof Uint8Array
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : new Uint8Array(Buffer.from(chunk));
      unzipper.push(bytes, false);
      if (aborted) {
        readStream.destroy();
        break;
      }
    }
    if (!aborted) {
      unzipper.push(new Uint8Array(0), true);
    }
  } catch (err) {
    if (!aborted) {
      blocked.push({
        entry: path.basename(archivePath),
        code: 'INVALID_ARCHIVE',
        reason: err?.message || 'corrupt zip archive',
      });
    }
  }

  await Promise.allSettled(pendingWrites);
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return {
    files,
    blocked,
    skipped,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    abortedByLimit: aborted,
    abortReason,
  };
}

function looksLikeTarArchive(buffer) {
  if (!buffer || buffer.byteLength < 512) return false;
  const magic = buffer.subarray(257, 263).toString('ascii');
  return magic === 'ustar\0' || magic === 'ustar ';
}

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const zeroIdx = slice.indexOf(0);
  return (zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice).toString('utf8').trim();
}

function readTarOctal(buf, start, length) {
  const raw = readTarString(buf, start, length).replace(/\0/g, '').trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

async function extractTarBufferToSandbox(tarBuffer, sandboxDir, limits) {
  const { maxTotalBytes, maxFiles } = limits;
  const files = [];
  const blocked = [];
  const skipped = [];
  const usedRelPaths = new Set();

  let offset = 0;
  let totalBytes = 0;
  let abortedByLimit = false;
  let abortReason = '';

  while (offset + 512 <= tarBuffer.byteLength) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }

    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = readTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] || 0);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;

    if (dataEnd > tarBuffer.byteLength) {
      blocked.push({
        entry: fullName || '<tar>',
        code: 'INVALID_ARCHIVE',
        reason: 'truncated tar entry',
      });
      break;
    }

    offset = nextOffset;

    if (typeFlag === '5') {
      continue;
    }
    if (typeFlag === '1' || typeFlag === '2') {
      blocked.push({
        entry: fullName,
        code: 'SYMLINK_NOT_ALLOWED',
        reason: 'symbolic and hard links inside archives are blocked',
      });
      continue;
    }
    if (typeFlag !== '0' && typeFlag !== '\0') {
      continue;
    }

    const validation = validateArchiveEntryPath(fullName);
    if (!validation.ok) {
      if (!validation.ignored) {
        blocked.push({
          entry: fullName,
          code: validation.code,
          reason: validation.reason,
        });
      }
      continue;
    }

    if (files.length >= maxFiles) {
      skipped.push({
        entry: fullName,
        code: 'MAX_FILES_EXCEEDED',
        reason: `exceeds maxFiles limit (${maxFiles})`,
      });
      continue;
    }

    if (totalBytes + size > maxTotalBytes) {
      abortedByLimit = true;
      abortReason = `unpacked size exceeds maxTotalBytes (${maxTotalBytes})`;
      blocked.push({
        entry: fullName,
        code: 'ZIP_BOMB_LIMIT_EXCEEDED',
        reason: abortReason,
      });
      break;
    }

    let resolvedTarget;
    try {
      resolvedTarget = resolveSandboxTarget(sandboxDir, validation.segments, usedRelPaths);
    } catch (err) {
      blocked.push({
        entry: fullName,
        code: err.code || 'PATH_TRAVERSAL',
        reason: err.message,
      });
      continue;
    }

    totalBytes += size;
    const content = tarBuffer.subarray(dataStart, dataEnd);
    await fs.mkdir(path.dirname(resolvedTarget.localPath), { recursive: true });
    await fs.writeFile(resolvedTarget.localPath, content);
    files.push({
      relativePath: resolvedTarget.relativePath,
      localPath: resolvedTarget.localPath,
      bytes: size,
      kind: classifyExtractedFile(resolvedTarget.relativePath),
    });
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    files,
    blocked,
    skipped,
    totalBytes,
    abortedByLimit,
    abortReason,
  };
}

async function unpackGzipStreaming(archivePath, archiveFileName, kind, sandboxDir, limits) {
  const { maxTotalBytes } = limits;
  const chunks = [];
  let totalBytes = 0;
  let abortedByLimit = false;
  let abortReason = '';
  const blocked = [];

  const gunzipper = new Gunzip();
  gunzipper.ondata = (chunk) => {
    if (!chunk || chunk.byteLength === 0) return;
    totalBytes += chunk.byteLength;
    if (totalBytes > maxTotalBytes) {
      abortedByLimit = true;
      abortReason = `unpacked size exceeds maxTotalBytes (${maxTotalBytes})`;
      chunks.length = 0;
      throw new ArchiveLimitError('ZIP_BOMB_LIMIT_EXCEEDED', abortReason);
    }
    chunks.push(Buffer.from(chunk));
  };

  const readStream = createReadStream(archivePath, { highWaterMark: 64 * 1024 });
  try {
    for await (const chunk of readStream) {
      const bytes =
        chunk instanceof Uint8Array
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : new Uint8Array(Buffer.from(chunk));
      gunzipper.push(bytes, false);
    }
    gunzipper.push(new Uint8Array(0), true);
  } catch (err) {
    readStream.destroy();
    if (err instanceof ArchiveLimitError) {
      blocked.push({
        entry: archiveFileName,
        code: err.code,
        reason: err.message,
      });
      return {
        files: [],
        blocked,
        skipped: [],
        totalBytes: 0,
        abortedByLimit: true,
        abortReason: err.message,
      };
    }
    blocked.push({
      entry: archiveFileName,
      code: 'INVALID_ARCHIVE',
      reason: err?.message || 'corrupt gzip archive',
    });
    return {
      files: [],
      blocked,
      skipped: [],
      totalBytes: 0,
      abortedByLimit: false,
      abortReason: '',
    };
  }

  const unpackedBuffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
  chunks.length = 0;

  if (kind === 'tgz' || looksLikeTarArchive(unpackedBuffer)) {
    return extractTarBufferToSandbox(unpackedBuffer, sandboxDir, limits);
  }

  const strippedName = archiveFileName.replace(/\.gz$/i, '') || 'decompressed.log';
  const safeBase = sanitizeSegment(strippedName) || 'decompressed.log';
  const finalName = path.extname(safeBase) ? safeBase : `${safeBase}.txt`;
  const usedRelPaths = new Set();
  const target = resolveSandboxTarget(sandboxDir, [finalName], usedRelPaths);

  await fs.mkdir(path.dirname(target.localPath), { recursive: true });
  await fs.writeFile(target.localPath, unpackedBuffer);

  return {
    files: [
      {
        relativePath: target.relativePath,
        localPath: target.localPath,
        bytes: unpackedBuffer.byteLength,
        kind: classifyExtractedFile(target.relativePath),
      },
    ],
    blocked,
    skipped: [],
    totalBytes: unpackedBuffer.byteLength,
    abortedByLimit,
    abortReason,
  };
}

function buildArchiveSummaryLine(archiveName, files, blocked, skipped) {
  const textCount = files.filter((f) => f.kind === 'text').length;
  const imageCount = files.filter((f) => f.kind === 'image').length;
  const otherCount = files.length - textCount - imageCount;

  const parts = [];
  if (textCount > 0) parts.push(`${textCount} 份日志/文本`);
  if (imageCount > 0) parts.push(`${imageCount} 张截图`);
  if (otherCount > 0) parts.push(`${otherCount} 个其他文件`);

  const guardNotes = [];
  const traversalBlocked = blocked.filter((b) => b.code === 'PATH_TRAVERSAL' || b.code === 'SYMLINK_NOT_ALLOWED').length;
  const bombBlocked = blocked.some((b) => b.code === 'ZIP_BOMB_LIMIT_EXCEEDED');
  if (traversalBlocked > 0) guardNotes.push(`拦截 ${traversalBlocked} 项异常路径`);
  if (bombBlocked) guardNotes.push('触发解压体积安全上限');
  if (skipped.length > 0) guardNotes.push(`跳过 ${skipped.length} 项超限文件`);

  if (files.length === 0) {
    const suffix = guardNotes.length > 0 ? `（${guardNotes.join('，')}）` : '（压缩包为空或无法读取）';
    return `未能解包 ${archiveName}${suffix}`;
  }

  const detail = parts.join('与');
  const guardSuffix = guardNotes.length > 0 ? `；已${guardNotes.join('、')}` : '';
  return `已自动解包 ${archiveName}（读取 ${detail}${guardSuffix}）`;
}

/**
 * Format bounded prompt context (directory tree + key error file tail excerpts)
 * so large archives never blow up model context windows.
 *
 * @param {object} unpackResult
 * @param {object} [options]
 */
export function formatArchivePromptContext(unpackResult, options = {}) {
  const maxPromptChars =
    Number.isFinite(options.maxPromptChars) && options.maxPromptChars > 200
      ? Math.floor(options.maxPromptChars)
      : DEFAULT_MAX_PROMPT_CHARS;

  const archives = Array.isArray(unpackResult?.archives)
    ? unpackResult.archives
    : unpackResult && unpackResult.archiveName
      ? [unpackResult]
      : [];

  if (archives.length === 0) {
    return {
      summaryLines: [],
      promptSection: '',
      truncated: false,
    };
  }

  const summaryLines = archives.map((a) => a.summaryLine).filter(Boolean);
  const blocks = [];

  for (const archive of archives) {
    const lines = [];
    lines.push(`### 压缩包沙箱：${archive.archiveName}`);
    lines.push(`沙箱目录：${archive.sandboxDir}（完整文件保留在此目录，需要细节请按需只读查看）`);

    if (archive.directoryTree && archive.directoryTree.length > 0) {
      lines.push('目录树：');
      for (const item of archive.directoryTree) {
        lines.push(`- ${item}`);
      }
    }

    if (archive.blocked && archive.blocked.length > 0) {
      lines.push(
        `安全拦截：${archive.blocked.map((b) => `${b.entry} [${b.code}]`).join('；')}`
      );
    }

    if (archive.errorExcerpts && archive.errorExcerpts.length > 0) {
      lines.push('关键报错文件尾部摘要：');
      for (const excerpt of archive.errorExcerpts) {
        lines.push(`#### ${excerpt.relativePath}`);
        lines.push('```text');
        lines.push(excerpt.excerpt);
        lines.push('```');
      }
    }

    blocks.push(lines.join('\n'));
  }

  let promptSection = blocks.join('\n\n');
  let truncated = false;
  if (promptSection.length > maxPromptChars) {
    const suffix = '\n…（上下文预算已达上限，其余解包文件请按目录树路径按需只读查看）';
    const budget = Math.max(0, maxPromptChars - suffix.length);
    promptSection = `${promptSection.slice(0, budget).trimEnd()}${suffix}`;
    truncated = true;
  }

  return {
    summaryLines,
    promptSection,
    truncated,
  };
}

/**
 * Safely stream-unpack a single `.zip`, `.gz`, or `.tar.gz`/`.tgz` archive into an isolated sandbox directory,
 * enforcing 20MB total unpacked bytes, 50 max files, traversal/symlink blocking, and bounded error excerpts.
 *
 * @param {string} archivePath
 * @param {object} [options]
 */
export async function unpackArchiveFile(archivePath, options = {}) {
  const resolvedArchivePath = path.resolve(String(archivePath || ''));
  const archiveName = String(options.archiveName || path.basename(resolvedArchivePath) || 'archive.zip');
  const kind = classifyArchiveKind(archiveName) || classifyArchiveKind(resolvedArchivePath);

  if (!kind) {
    return {
      ok: false,
      archiveName,
      archivePath: resolvedArchivePath,
      sandboxDir: '',
      files: [],
      imagePaths: [],
      directoryTree: [],
      errorExcerpts: [],
      blocked: [{ entry: archiveName, code: 'UNSUPPORTED_ARCHIVE', reason: 'only .zip/.gz/.tgz supported' }],
      skipped: [],
      totalBytes: 0,
      abortedByLimit: false,
      summaryLine: `暂不支持自动解包 ${archiveName}`,
      promptSection: '',
    };
  }

  const maxTotalBytes =
    Number.isFinite(options.maxTotalBytes) && options.maxTotalBytes > 0
      ? Math.floor(options.maxTotalBytes)
      : DEFAULT_MAX_UNPACK_BYTES;
  const maxFiles =
    Number.isFinite(options.maxFiles) && options.maxFiles > 0
      ? Math.floor(options.maxFiles)
      : DEFAULT_MAX_UNPACK_FILES;
  const maxExcerptFiles =
    Number.isFinite(options.maxExcerptFiles) && options.maxExcerptFiles > 0
      ? Math.floor(options.maxExcerptFiles)
      : DEFAULT_MAX_EXCERPT_FILES;
  const tailLines =
    Number.isFinite(options.tailLines) && options.tailLines > 0
      ? Math.floor(options.tailLines)
      : DEFAULT_TAIL_LINES;
  const maxExcerptCharsPerFile =
    Number.isFinite(options.maxExcerptCharsPerFile) && options.maxExcerptCharsPerFile > 100
      ? Math.floor(options.maxExcerptCharsPerFile)
      : DEFAULT_MAX_EXCERPT_CHARS_PER_FILE;
  const maxPromptChars =
    Number.isFinite(options.maxPromptChars) && options.maxPromptChars > 200
      ? Math.floor(options.maxPromptChars)
      : DEFAULT_MAX_PROMPT_CHARS;

  const sandboxRoot = path.resolve(
    options.sandboxRoot || path.join(path.dirname(resolvedArchivePath), 'unpacked')
  );
  const stem = sanitizeSegment(archiveName.replace(/\.(tar\.gz|tgz|zip|gz)$/i, '')) || 'archive';
  const shortId = createHash('sha256')
    .update(`${resolvedArchivePath}:${options.messageId || ''}`)
    .digest('hex')
    .slice(0, 8);
  const sandboxDir = path.resolve(sandboxRoot, `${stem}_${shortId}`);
  await fs.mkdir(sandboxDir, { recursive: true });

  const limits = { maxTotalBytes, maxFiles };
  const extracted =
    kind === 'zip'
      ? await unpackZipStreaming(resolvedArchivePath, sandboxDir, limits)
      : await unpackGzipStreaming(resolvedArchivePath, archiveName, kind, sandboxDir, limits);

  const directoryTree = extracted.files.map(
    (f) => `${f.relativePath} (${formatByteSize(f.bytes)})`
  );
  const imagePaths = extracted.files.filter((f) => f.kind === 'image').map((f) => f.localPath);

  const candidateTexts = extracted.files
    .filter((f) => f.kind === 'text' && f.bytes > 0)
    .sort((a, b) => {
      const scoreDiff =
        scoreTextFileForTroubleshooting(b.relativePath) -
        scoreTextFileForTroubleshooting(a.relativePath);
      if (scoreDiff !== 0) return scoreDiff;
      return a.relativePath.localeCompare(b.relativePath);
    })
    .slice(0, maxExcerptFiles);

  const errorExcerpts = [];
  for (const fileItem of candidateTexts) {
    try {
      const excerpt = await readTailExcerpt(fileItem.localPath, fileItem.bytes, {
        tailLines,
        maxChars: maxExcerptCharsPerFile,
      });
      if (excerpt) {
        errorExcerpts.push({
          relativePath: fileItem.relativePath,
          localPath: fileItem.localPath,
          bytes: fileItem.bytes,
          excerpt,
        });
      }
    } catch {
      // Skip unreadable excerpt without aborting other files.
    }
  }

  const summaryLine = buildArchiveSummaryLine(
    archiveName,
    extracted.files,
    extracted.blocked,
    extracted.skipped
  );

  const singleResult = {
    ok: extracted.files.length > 0 && !extracted.abortedByLimit,
    partial: extracted.files.length > 0 && extracted.abortedByLimit,
    archiveName,
    archivePath: resolvedArchivePath,
    sandboxDir,
    files: extracted.files,
    imagePaths,
    directoryTree,
    errorExcerpts,
    blocked: extracted.blocked,
    skipped: extracted.skipped,
    totalBytes: extracted.totalBytes,
    abortedByLimit: extracted.abortedByLimit,
    summaryLine,
  };

  const formatted = formatArchivePromptContext(singleResult, { maxPromptChars });
  return {
    ...singleResult,
    promptSection: formatted.promptSection,
    promptTruncated: formatted.truncated,
  };
}

/**
 * Inspect downloaded attachment descriptors and safely unpack all `.zip` / `.gz` / `.tgz` archives
 * into message-isolated sandbox directories.
 *
 * @param {Array<{ localPath: string, fileName?: string, originalFileName?: string, type?: string }>} savedFiles
 * @param {object} [options]
 */
export async function unpackSafeArchives(savedFiles = [], options = {}) {
  const list = Array.isArray(savedFiles) ? savedFiles : [];
  const archives = [];
  const imagePaths = [];
  const passthroughFiles = [];

  for (const item of list) {
    if (!item || typeof item !== 'object' || !item.localPath) continue;
    const displayName = item.originalFileName || item.fileName || path.basename(item.localPath);
    if (isSupportedArchive(displayName) || isSupportedArchive(item.localPath)) {
      const unpacked = await unpackArchiveFile(item.localPath, {
        ...options,
        archiveName: displayName,
      });
      archives.push(unpacked);
      for (const imgPath of unpacked.imagePaths) {
        imagePaths.push(imgPath);
      }
    } else {
      passthroughFiles.push(item);
      if (item.type === 'image') {
        imagePaths.push(item.localPath);
      }
    }
  }

  const formatted = formatArchivePromptContext({ archives }, {
    maxPromptChars: options.maxPromptChars,
  });

  return {
    archives,
    passthroughFiles,
    imagePaths,
    summaryLines: formatted.summaryLines,
    summaryHint: formatted.summaryLines.join('\n'),
    promptSection: formatted.promptSection,
    promptTruncated: formatted.truncated,
    totalBlockedCount: archives.reduce((sum, a) => sum + a.blocked.length, 0),
    totalExtractedFiles: archives.reduce((sum, a) => sum + a.files.length, 0),
  };
}

export function createArchiveMediaPlugin(defaultOptions = {}) {
  return {
    commands: {},
    cardActions: {},
    hooks: {
      async unpackSavedAttachments({ saved = [], messageId = '', options = {} } = {}) {
        return unpackSafeArchives(saved, {
          ...defaultOptions,
          ...options,
          messageId,
        });
      },
    },
  };
}
