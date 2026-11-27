import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isSupportedArchive, unpackSafeArchives } from './media/archive-unpacker.mjs';

export const DEFAULT_MAX_BYTES_PER_FILE = 10 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 5;

const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]+/g;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILENAME_LENGTH = 120;

const MIME_EXTENSION_MAP = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/gzip': '.gz',
  'application/x-gzip': '.gz',
  'audio/opus': '.opus',
  'audio/ogg': '.opus',
  'audio/amr': '.amr',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
});

/**
 * Sanitize a single filename to prevent path traversal and Windows illegal characters.
 *
 * @param {string} rawName
 * @param {string} [fallback='attachment.bin']
 * @returns {string}
 */
export function sanitizeFileName(rawName, fallback = 'attachment.bin') {
  const safeFallback = sanitizeRawSegment(fallback) || 'attachment.bin';
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    return safeFallback;
  }

  // Normalize both POSIX and Windows separators and take the final non-empty segment.
  const segments = rawName
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..');

  const candidate = segments.length > 0 ? segments[segments.length - 1] : '';
  const cleaned = sanitizeRawSegment(candidate);
  return cleaned || safeFallback;
}

function sanitizeRawSegment(input) {
  if (typeof input !== 'string') return '';

  let name = input
    .replace(WINDOWS_ILLEGAL_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading/trailing dots and spaces before collapsing internal `..` sequences.
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  name = name.replace(/\.{2,}/g, '_');
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');

  if (!name) return '';

  const ext = path.extname(name);
  let base = ext ? name.slice(0, -ext.length) : name;
  let safeExt = ext;

  if (!base) {
    base = 'file';
  }

  if (WINDOWS_RESERVED_NAME_RE.test(base)) {
    base = `_${base}`;
  }

  if (safeExt.length > 20) {
    safeExt = safeExt.slice(0, 20);
  }

  const maxBaseLen = Math.max(1, MAX_FILENAME_LENGTH - safeExt.length);
  if (base.length > maxBaseLen) {
    base = base.slice(0, maxBaseLen).replace(/[.\s]+$/, '') || 'file';
  }

  return `${base}${safeExt}`;
}

export function isArchiveFileName(fileName) {
  return isSupportedArchive(fileName);
}

function buildShortMessageTag(messageId) {
  const cleaned = String(messageId || '')
    .replace(/^om_/i, '')
    .replace(/[^a-zA-Z0-9]/g, '');
  if (!cleaned) return 'msg';
  return cleaned.length <= 8 ? cleaned : cleaned.slice(-8);
}

/**
 * Build a collision-proof attachment filename prefixed with short message tag,
 * 2-digit sequence number, and 8-char SHA-256 content digest.
 *
 * @param {string} safeName
 * @param {{ messageId?: string, index?: number, sha256?: string }} [meta]
 * @returns {string}
 */
export function buildCollisionSafeFileName(safeName, { messageId = '', index = 0, sha256 = '' } = {}) {
  const cleanName = sanitizeFileName(safeName, 'attachment.bin');
  const msgTag = buildShortMessageTag(messageId);
  const seq = String(Math.max(1, Number(index || 0) + 1)).padStart(2, '0');
  const digest = String(sha256 || '').replace(/[^a-fA-F0-9]/g, '').slice(0, 8) || randomUUID().slice(0, 8);
  const prefix = `${msgTag}_${seq}_${digest}_`;

  const ext = path.extname(cleanName);
  const base = ext ? cleanName.slice(0, -ext.length) : cleanName;
  const maxBaseLen = Math.max(1, MAX_FILENAME_LENGTH - prefix.length - ext.length);
  const trimmedBase = base.length > maxBaseLen ? base.slice(0, maxBaseLen).replace(/[.\s]+$/, '') || 'file' : base;

  return sanitizeFileName(`${prefix}${trimmedBase}${ext}`, `${prefix}file${ext}`);
}

export async function computeFileSha256(filePath) {
  const data = await fs.readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

function safeJsonParse(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function collectPostBlocks(content) {
  const blocks = [];
  if (!content || typeof content !== 'object') return blocks;

  if (Array.isArray(content.content)) {
    blocks.push(content.content);
    return blocks;
  }

  // Multi-locale post structure: { zh_cn: { title, content: [...] }, en_us: { ... } }
  for (const value of Object.values(content)) {
    if (value && typeof value === 'object' && Array.isArray(value.content)) {
      blocks.push(value.content);
    }
  }
  return blocks;
}

function normalizeDurationMs(rawDuration) {
  if (rawDuration == null || rawDuration === '') return null;
  const num = Number(rawDuration);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
}

/**
 * Extract image, file, and audio attachments from a Feishu message payload.
 * Supports `image`, `file`, `audio`, and `post` (rich text with embedded images/files/audio).
 *
 * @param {object} message
 * @returns {Array<{ key: string, type: 'image' | 'file' | 'audio', fileName: string, durationMs?: number, inlineTranscript?: string }>}
 */
export function extractMessageAttachments(message) {
  if (!message || typeof message !== 'object') return [];

  const msg =
    !message.message_type && !message.msg_type && message.message && typeof message.message === 'object'
      ? message.message
      : message;

  const messageType = String(msg.message_type || msg.msg_type || '').toLowerCase();
  const parsed = safeJsonParse(msg.content);
  if (!parsed || typeof parsed !== 'object') return [];

  const results = [];
  const seen = new Set();

  const pushUnique = (key, type, fileName, extra = {}) => {
    if (typeof key !== 'string' || key.trim() === '') return;
    const trimmedKey = key.trim();
    const normalizedType =
      type === 'image' ? 'image' : type === 'audio' ? 'audio' : 'file';
    const dedupeKey = `${normalizedType}:${trimmedKey}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    const fallbackExt =
      normalizedType === 'image' ? '.png' : normalizedType === 'audio' ? '.opus' : '.bin';
    const fallbackName = `${trimmedKey}${fallbackExt}`;
    const descriptor = {
      key: trimmedKey,
      type: normalizedType,
      fileName:
        typeof fileName === 'string' && fileName.trim() !== '' ? fileName.trim() : fallbackName,
    };

    if (normalizedType === 'audio') {
      const durationMs = normalizeDurationMs(extra.duration);
      if (durationMs != null) {
        descriptor.durationMs = durationMs;
      }
      const inlineTranscript = String(extra.text || extra.recognition_text || '').trim();
      if (inlineTranscript) {
        descriptor.inlineTranscript = inlineTranscript;
      }
    }

    results.push(descriptor);
  };

  if (messageType === 'image') {
    pushUnique(parsed.image_key, 'image', parsed.file_name);
    return results;
  }

  if (messageType === 'file') {
    pushUnique(parsed.file_key, 'file', parsed.file_name);
    return results;
  }

  if (messageType === 'audio') {
    pushUnique(parsed.file_key, 'audio', parsed.file_name, {
      duration: parsed.duration,
      text: parsed.text,
      recognition_text: parsed.recognition_text,
    });
    return results;
  }

  if (messageType === 'post') {
    const blocks = collectPostBlocks(parsed);
    for (const paragraphs of blocks) {
      if (!Array.isArray(paragraphs)) continue;
      for (const paragraph of paragraphs) {
        if (!Array.isArray(paragraph)) continue;
        for (const node of paragraph) {
          if (!node || typeof node !== 'object') continue;
          const tag = String(node.tag || '').toLowerCase();
          if (tag === 'img' && node.image_key) {
            pushUnique(node.image_key, 'image', node.file_name);
          } else if (tag === 'audio' && node.file_key) {
            pushUnique(node.file_key, 'audio', node.file_name, {
              duration: node.duration,
              text: node.text,
              recognition_text: node.recognition_text,
            });
          } else if ((tag === 'file' || tag === 'media') && node.file_key) {
            pushUnique(node.file_key, 'file', node.file_name);
          }
        }
      }
    }
    return results;
  }

  return results;
}

function getHeaderValue(headers, name) {
  if (!headers) return null;
  const lower = name.toLowerCase();
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? headers.get(lower) ?? null;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) {
        return Array.isArray(v) ? v[0] : v;
      }
    }
  }
  return null;
}

function getContentLength(res) {
  const raw = getHeaderValue(res?.headers, 'content-length');
  if (raw == null || raw === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function inferExtensionFromContentType(res) {
  const raw = getHeaderValue(res?.headers, 'content-type');
  if (typeof raw !== 'string') return '';
  const mime = raw.split(';')[0].trim().toLowerCase();
  return MIME_EXTENSION_MAP[mime] || '';
}

class AttachmentSkipError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function writeBufferWithLimit(buffer, tempPath, maxBytesPerFile) {
  if (buffer.byteLength > maxBytesPerFile) {
    throw new AttachmentSkipError(
      'FILE_TOO_LARGE',
      `file size ${buffer.byteLength} exceeds maxBytesPerFile (${maxBytesPerFile})`
    );
  }
  await fs.writeFile(tempPath, buffer);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { bytes: buffer.byteLength, sha256 };
}

async function writeNodeStreamWithLimit(stream, tempPath, maxBytesPerFile) {
  let fh = null;
  let totalBytes = 0;
  const hasher = createHash('sha256');
  try {
    fh = await fs.open(tempPath, 'w');
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(String(chunk));
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytesPerFile) {
        stream.destroy?.();
        throw new AttachmentSkipError(
          'FILE_TOO_LARGE',
          `stream size exceeds maxBytesPerFile (${maxBytesPerFile})`
        );
      }
      hasher.update(buf);
      await fh.write(buf);
    }
    await fh.close();
    fh = null;
    return { bytes: totalBytes, sha256: hasher.digest('hex') };
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // ignore close error
      }
    }
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

async function writeWebStreamWithLimit(webStream, tempPath, maxBytesPerFile) {
  const reader = webStream.getReader();
  let fh = null;
  let totalBytes = 0;
  const hasher = createHash('sha256');
  try {
    fh = await fs.open(tempPath, 'w');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value)
        ? value
        : value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(String(value));
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytesPerFile) {
        await reader.cancel().catch(() => {});
        throw new AttachmentSkipError(
          'FILE_TOO_LARGE',
          `stream size exceeds maxBytesPerFile (${maxBytesPerFile})`
        );
      }
      hasher.update(buf);
      await fh.write(buf);
    }
    await fh.close();
    fh = null;
    return { bytes: totalBytes, sha256: hasher.digest('hex') };
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // ignore close error
      }
    }
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

function isNodeReadable(obj) {
  return (
    obj != null &&
    typeof obj === 'object' &&
    typeof obj[Symbol.asyncIterator] === 'function' &&
    (typeof obj.pipe === 'function' || typeof obj.on === 'function')
  );
}

function isWebReadable(obj) {
  return obj != null && typeof obj === 'object' && typeof obj.getReader === 'function';
}

async function materializeResponseToFile(res, tempPath, maxBytesPerFile) {
  if (res == null) {
    throw new AttachmentSkipError('EMPTY_RESPONSE', 'empty response from messageResource.get');
  }

  // Feishu SDK error envelope
  if (typeof res === 'object' && typeof res.code === 'number' && res.code !== 0) {
    throw new AttachmentSkipError(
      'FEISHU_API_ERROR',
      `Feishu API error ${res.code}: ${res.msg || 'unknown error'}`
    );
  }

  // Buffer / Uint8Array / ArrayBuffer
  if (Buffer.isBuffer(res)) {
    return writeBufferWithLimit(res, tempPath, maxBytesPerFile);
  }
  if (res instanceof Uint8Array) {
    return writeBufferWithLimit(Buffer.from(res.buffer, res.byteOffset, res.byteLength), tempPath, maxBytesPerFile);
  }
  if (res instanceof ArrayBuffer) {
    return writeBufferWithLimit(Buffer.from(res), tempPath, maxBytesPerFile);
  }
  if (typeof res === 'string') {
    return writeBufferWithLimit(Buffer.from(res, 'utf8'), tempPath, maxBytesPerFile);
  }

  const contentLength = getContentLength(res);
  if (contentLength != null && contentLength > maxBytesPerFile) {
    throw new AttachmentSkipError(
      'FILE_TOO_LARGE',
      `content-length ${contentLength} exceeds maxBytesPerFile (${maxBytesPerFile})`
    );
  }

  // Fetch Response-like object
  if (typeof res === 'object' && ('ok' in res || typeof res.arrayBuffer === 'function')) {
    if (res.ok === false) {
      throw new AttachmentSkipError('HTTP_ERROR', `HTTP status ${res.status || 'error'}`);
    }
    if (isWebReadable(res.body)) {
      return writeWebStreamWithLimit(res.body, tempPath, maxBytesPerFile);
    }
    if (isNodeReadable(res.body)) {
      return writeNodeStreamWithLimit(res.body, tempPath, maxBytesPerFile);
    }
    if (typeof res.arrayBuffer === 'function') {
      const ab = await res.arrayBuffer();
      return writeBufferWithLimit(Buffer.from(ab), tempPath, maxBytesPerFile);
    }
  }

  // Feishu Node SDK helper with getReadableStream() (preferred over writeFile so size limit is enforced in-flight)
  if (typeof res.getReadableStream === 'function') {
    const stream = await res.getReadableStream();
    if (isNodeReadable(stream)) {
      return writeNodeStreamWithLimit(stream, tempPath, maxBytesPerFile);
    }
    if (isWebReadable(stream)) {
      return writeWebStreamWithLimit(stream, tempPath, maxBytesPerFile);
    }
  }

  // Raw Node Readable or Web ReadableStream
  if (isNodeReadable(res)) {
    return writeNodeStreamWithLimit(res, tempPath, maxBytesPerFile);
  }
  if (isWebReadable(res)) {
    return writeWebStreamWithLimit(res, tempPath, maxBytesPerFile);
  }

  // Feishu Node SDK helper with writeFile(path)
  if (typeof res.writeFile === 'function') {
    try {
      await res.writeFile(tempPath);
      const stat = await fs.stat(tempPath);
      if (stat.size > maxBytesPerFile) {
        await fs.unlink(tempPath).catch(() => {});
        throw new AttachmentSkipError(
          'FILE_TOO_LARGE',
          `written file size ${stat.size} exceeds maxBytesPerFile (${maxBytesPerFile})`
        );
      }
      const sha256 = await computeFileSha256(tempPath);
      return { bytes: stat.size, sha256 };
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      throw err;
    }
  }

  // Wrapped `{ data: ... }` payload
  if (typeof res === 'object' && res.data != null && res.data !== res) {
    return materializeResponseToFile(res.data, tempPath, maxBytesPerFile);
  }

  throw new AttachmentSkipError('UNSUPPORTED_RESPONSE', 'unsupported response format from messageResource.get');
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function allocateNonCollidingFileName(desiredName, resolvedDir, usedNames) {
  const keyLower = desiredName.toLowerCase();
  if (!usedNames.has(keyLower) && !(await pathExists(path.join(resolvedDir, desiredName)))) {
    usedNames.add(keyLower);
    return desiredName;
  }

  const ext = path.extname(desiredName);
  const base = ext ? desiredName.slice(0, -ext.length) : desiredName;
  let counter = 1;
  while (counter < 10_000) {
    const candidate = `${base}_${counter}${ext}`;
    const candidateLower = candidate.toLowerCase();
    if (!usedNames.has(candidateLower) && !(await pathExists(path.join(resolvedDir, candidate)))) {
      usedNames.add(candidateLower);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${base}_${randomUUID().slice(0, 8)}${ext}`;
  usedNames.add(fallback.toLowerCase());
  return fallback;
}

function resolveSafeTargetPath(resolvedDir, fileName) {
  const targetPath = path.resolve(resolvedDir, fileName);
  const rel = path.relative(resolvedDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new AttachmentSkipError('UNSAFE_PATH', `resolved path escapes outputDir: ${fileName}`);
  }
  return targetPath;
}

function countBatchNameOccurrences(attachments) {
  const counts = new Map();
  for (const att of attachments) {
    if (!att || typeof att !== 'object' || typeof att.fileName !== 'string' || !att.fileName.trim()) {
      continue;
    }
    const normalized = sanitizeFileName(att.fileName, 'attachment.bin').toLowerCase();
    counts.set(normalized, (counts.get(normalized) || 0) + 1);
  }
  return counts;
}

/**
 * Download Feishu message attachments to local disk with safety, collision prevention,
 * audio resource support, and optional safe archive unpacking.
 *
 * @param {object} options
 * @param {object} options.client - Injected Feishu SDK client instance
 * @param {string} options.messageId - Feishu message_id
 * @param {Array<{ key: string, type: 'image' | 'file' | 'audio', fileName?: string, durationMs?: number, inlineTranscript?: string }>} options.attachments
 * @param {string} [options.outputDir] - Target directory (default: `data/attachments/<bugId|messageId>`)
 * @param {string} [options.bugId] - Bug identifier used when outputDir is omitted
 * @param {number} [options.maxBytesPerFile=10485760] - Max bytes per file (default 10MB)
 * @param {number} [options.maxFiles=5] - Max attachments downloaded per message
 * @param {boolean} [options.alwaysPrefix=false] - Force short message + sequence + content-hash filename prefix
 * @param {boolean} [options.unpackArchives=false] - Automatically unpack `.zip`/`.gz`/`.tgz` into isolated sandbox
 * @param {object} [options.archiveOptions] - Options forwarded to `unpackSafeArchives`
 * @param {{ warn?: Function, info?: Function }} [options.logger]
 */
export async function downloadAttachments({
  client,
  messageId,
  attachments = [],
  outputDir,
  bugId,
  maxBytesPerFile = DEFAULT_MAX_BYTES_PER_FILE,
  maxFiles = DEFAULT_MAX_FILES,
  alwaysPrefix = false,
  unpackArchives = false,
  archiveOptions,
  logger,
} = {}) {
  const saved = [];
  const skipped = [];

  if (!Array.isArray(attachments) || attachments.length === 0) {
    return unpackArchives ? { saved, skipped, unpacked: null } : { saved, skipped };
  }

  const effectiveMaxBytes =
    Number.isFinite(maxBytesPerFile) && maxBytesPerFile > 0 ? maxBytesPerFile : DEFAULT_MAX_BYTES_PER_FILE;
  const effectiveMaxFiles =
    Number.isFinite(maxFiles) && maxFiles >= 0 ? Math.floor(maxFiles) : DEFAULT_MAX_FILES;

  const getResource = client?.im?.v1?.messageResource?.get;
  if (typeof getResource !== 'function') {
    for (const att of attachments) {
      skipped.push({ key: att?.key || '', reason: 'missing_feishu_client' });
    }
    return unpackArchives ? { saved, skipped, unpacked: null } : { saved, skipped };
  }

  if (typeof messageId !== 'string' || messageId.trim() === '') {
    for (const att of attachments) {
      skipped.push({ key: att?.key || '', reason: 'missing_message_id' });
    }
    return unpackArchives ? { saved, skipped, unpacked: null } : { saved, skipped };
  }

  const folderSegment = sanitizeFileName(String(bugId || messageId || 'unknown'), 'unknown');
  const resolvedDir = path.resolve(outputDir || path.join('data', 'attachments', folderSegment));
  await fs.mkdir(resolvedDir, { recursive: true });

  const batchNameCounts = countBatchNameOccurrences(attachments.slice(0, effectiveMaxFiles));
  const usedNames = new Set();

  for (let i = 0; i < attachments.length; i += 1) {
    const att = attachments[i];
    const key = typeof att?.key === 'string' ? att.key.trim() : '';
    const type =
      att?.type === 'image' ? 'image' : att?.type === 'audio' ? 'audio' : 'file';
    // Feishu messageResource.get only accepts `image` or `file` as params.type (audio uses `file`).
    const feishuResourceType = type === 'image' ? 'image' : 'file';

    if (!key) {
      skipped.push({ key: '', reason: 'missing_attachment_key' });
      continue;
    }

    if (i >= effectiveMaxFiles) {
      skipped.push({
        key,
        reason: `exceeds_max_files: limit is ${effectiveMaxFiles}`,
      });
      continue;
    }

    const tempPath = path.join(resolvedDir, `.tmp-${randomUUID()}`);

    try {
      const response = await getResource.call(client.im.v1.messageResource, {
        path: { message_id: messageId, file_key: key },
        params: { type: feishuResourceType },
      });

      const { bytes, sha256 } = await materializeResponseToFile(response, tempPath, effectiveMaxBytes);

      const fallbackExt =
        inferExtensionFromContentType(response) ||
        (type === 'image' ? '.png' : type === 'audio' ? '.opus' : '.bin');
      const fallbackName = `${sanitizeFileName(key, 'attachment')}${fallbackExt}`;
      let safeName = sanitizeFileName(att.fileName, fallbackName);

      if (!path.extname(safeName) && fallbackExt) {
        safeName = sanitizeFileName(`${safeName}${fallbackExt}`, fallbackName);
      }

      const safeLower = safeName.toLowerCase();
      const hasBatchDuplicate = (batchNameCounts.get(safeLower) || 0) > 1;
      const existsOnDisk = await pathExists(path.join(resolvedDir, safeName));
      const needsCollisionPrefix =
        Boolean(alwaysPrefix) || hasBatchDuplicate || usedNames.has(safeLower) || existsOnDisk;

      const candidateName = needsCollisionPrefix
        ? buildCollisionSafeFileName(safeName, { messageId, index: i, sha256 })
        : safeName;

      const uniqueName = await allocateNonCollidingFileName(candidateName, resolvedDir, usedNames);
      const localPath = resolveSafeTargetPath(resolvedDir, uniqueName);

      await fs.rename(tempPath, localPath);

      const savedRecord = {
        key,
        type,
        fileName: uniqueName,
        originalFileName: safeName,
        localPath,
        bytes,
        sha256,
      };
      if (att.durationMs != null) {
        savedRecord.durationMs = att.durationMs;
      }
      if (att.inlineTranscript) {
        savedRecord.inlineTranscript = att.inlineTranscript;
      }

      saved.push(savedRecord);
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      const reason =
        err instanceof AttachmentSkipError
          ? `${err.code}: ${err.message}`
          : `download_failed: ${err?.message || String(err)}`;
      logger?.warn?.(`[attachments] skipped key=${key}: ${reason}`);
      skipped.push({ key, reason });
    }
  }

  if (unpackArchives) {
    const unpacked = await unpackSafeArchives(saved, {
      ...archiveOptions,
      messageId,
    });
    return { saved, skipped, unpacked };
  }

  return { saved, skipped };
}
