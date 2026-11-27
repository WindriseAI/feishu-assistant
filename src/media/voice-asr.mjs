import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { generateTranscription } from '@xsai/generate-transcription';
import { redactSensitive } from '../logger.mjs';

export const DEFAULT_FEISHU_NATIVE_MAX_DURATION_MS = 60_000;
export const DEFAULT_FEISHU_NATIVE_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_VOICE_TIMEOUT_MS = 30_000;
export const DEFAULT_HINT_MAX_CHARS = 120;

const AUDIO_FORMAT_TABLE = Object.freeze({
  '.opus': { mime: 'audio/ogg', feishuFormat: 'opus' },
  '.ogg': { mime: 'audio/ogg', feishuFormat: 'opus' },
  '.amr': { mime: 'audio/amr', feishuFormat: 'amr' },
  '.pcm': { mime: 'audio/pcm', feishuFormat: 'pcm' },
  '.mp3': { mime: 'audio/mpeg', feishuFormat: null },
  '.m4a': { mime: 'audio/mp4', feishuFormat: null },
  '.wav': { mime: 'audio/wav', feishuFormat: null },
  '.webm': { mime: 'audio/webm', feishuFormat: null },
  '.flac': { mime: 'audio/flac', feishuFormat: null },
});

const DEFAULT_MODEL_BY_HOST_HINT = Object.freeze([
  { match: 'siliconflow', model: 'FunAudioLLM/SenseVoiceSmall' },
  { match: 'dashscope', model: 'paraformer-v2' },
  { match: 'aliyuncs', model: 'paraformer-v2' },
  { match: 'groq', model: 'whisper-large-v3-turbo' },
]);

function inferDefaultModel(baseURL) {
  const lower = String(baseURL || '').toLowerCase();
  for (const entry of DEFAULT_MODEL_BY_HOST_HINT) {
    if (lower.includes(entry.match)) return entry.model;
  }
  return 'whisper-1';
}

export function normalizeTranscriptionBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  const stripped = trimmed
    .replace(/\/+$/, '')
    .replace(/\/audio\/transcriptions$/i, '');

  try {
    const parsed = new URL(stripped);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function parseBoolFlag(raw, defaultValue) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  if (typeof raw === 'boolean') return raw;
  const lower = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off'].includes(lower)) return false;
  return defaultValue;
}

function parsePositiveInt(raw, fallback) {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

export function resolveVoiceAsrConfig(config = {}, env = process.env) {
  const cfg = config && typeof config === 'object' ? config : {};
  const sourceEnv = cfg.env && typeof cfg.env === 'object' ? cfg.env : env || {};

  const baseURL = normalizeTranscriptionBaseUrl(
    cfg.baseURL ||
      cfg.baseUrl ||
      cfg.voiceAsrBaseUrl ||
      cfg.sttBaseUrl ||
      sourceEnv.VOICE_ASR_BASE_URL ||
      sourceEnv.STT_BASE_URL ||
      sourceEnv.OPENAI_AUDIO_BASE_URL ||
      ''
  );

  const rawApiKey = String(
    cfg.apiKey ??
      cfg.voiceAsrApiKey ??
      cfg.sttApiKey ??
      sourceEnv.VOICE_ASR_API_KEY ??
      sourceEnv.STT_API_KEY ??
      ''
  ).trim();

  const rawModel = String(
    cfg.model ||
      cfg.voiceAsrModel ||
      cfg.sttModel ||
      sourceEnv.VOICE_ASR_MODEL ||
      sourceEnv.STT_MODEL ||
      ''
  ).trim();

  const rawLanguage = String(
    cfg.language || cfg.voiceAsrLanguage || sourceEnv.VOICE_ASR_LANGUAGE || ''
  ).trim();

  const rawPrompt = String(cfg.prompt || cfg.voiceAsrPrompt || '').trim();

  const feishuNativeEnabled =
    cfg.feishuNativeEnabled !== undefined
      ? Boolean(cfg.feishuNativeEnabled)
      : parseBoolFlag(sourceEnv.FEISHU_NATIVE_ASR_ENABLED, true);

  return {
    client: cfg.client || null,
    feishuNativeEnabled,
    feishuNativeMaxDurationMs: parsePositiveInt(
      cfg.feishuNativeMaxDurationMs ?? sourceEnv.FEISHU_NATIVE_ASR_MAX_DURATION_MS,
      DEFAULT_FEISHU_NATIVE_MAX_DURATION_MS
    ),
    feishuNativeMaxBytes: parsePositiveInt(
      cfg.feishuNativeMaxBytes,
      DEFAULT_FEISHU_NATIVE_MAX_BYTES
    ),
    feishuEngineType: String(
      cfg.feishuEngineType || sourceEnv.FEISHU_ASR_ENGINE_TYPE || '16k_auto'
    ).trim(),
    baseURL,
    apiKey: rawApiKey || undefined,
    model: rawModel || inferDefaultModel(baseURL),
    language: rawLanguage || undefined,
    prompt: rawPrompt || undefined,
    timeoutMs: parsePositiveInt(
      cfg.timeoutMs ?? sourceEnv.VOICE_ASR_TIMEOUT_MS,
      DEFAULT_VOICE_TIMEOUT_MS
    ),
    fetch: typeof cfg.fetch === 'function' ? cfg.fetch : undefined,
    headers: cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : undefined,
    logger: cfg.logger || null,
  };
}

export function formatVoiceTranscriptHint(text, options = {}) {
  const maxChars = parsePositiveInt(options.maxChars, DEFAULT_HINT_MAX_CHARS);
  const normalized = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '';
  const preview =
    normalized.length > maxChars
      ? `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
      : normalized;
  return `语音识别：「${preview}」`;
}

export function buildVoiceUnavailableNotice({
  code = 'NOT_CONFIGURED',
  attempts = [],
} = {}) {
  if (code === 'EMPTY_AUDIO') {
    return '这条语音内容为空或尚未下载完整，你可以重新发一次语音，或者直接打字告诉我。';
  }

  if (code === 'TRANSCRIPTION_FAILED') {
    return '这条语音暂时没有转成文字，语音识别服务刚刚没有正常响应。你可以稍后重试，或直接打字告诉我。';
  }

  const feishuAttempt = attempts.find((a) => a.provider === 'feishu-native');
  if (feishuAttempt?.reason === 'duration_exceeds_60s') {
    return '这条语音超过了 60 秒，暂时没法直接转成文字。你可以分成几段短语音重发，或者先直接打字告诉我。';
  }

  return '没能把这条语音转成文字，因为飞书自带的语音识别暂未开通。你可以先直接打字发给我，或者让管理员在飞书开放平台开启语音识别权限后再试。';
}

function normalizeAudioInput(audioFile) {
  if (typeof audioFile === 'string') {
    const trimmed = audioFile.trim();
    return {
      localPath: trimmed,
      buffer: null,
      fileName: trimmed ? path.basename(trimmed) : 'voice.opus',
      fileKey: '',
      durationMs: null,
      inlineTranscript: '',
    };
  }
  if (!audioFile || typeof audioFile !== 'object') {
    return null;
  }

  const localPath = typeof audioFile.localPath === 'string' ? audioFile.localPath.trim() : '';
  const buffer = Buffer.isBuffer(audioFile.buffer)
    ? audioFile.buffer
    : audioFile.buffer instanceof Uint8Array
      ? Buffer.from(audioFile.buffer.buffer, audioFile.buffer.byteOffset, audioFile.buffer.byteLength)
      : null;

  const fallbackName = localPath ? path.basename(localPath) : 'voice.opus';
  const fileName =
    typeof audioFile.fileName === 'string' && audioFile.fileName.trim()
      ? audioFile.fileName.trim()
      : fallbackName;

  const rawDuration = audioFile.durationMs ?? audioFile.duration;
  const durationNum = rawDuration != null && rawDuration !== '' ? Number(rawDuration) : NaN;
  const durationMs = Number.isFinite(durationNum) && durationNum >= 0 ? durationNum : null;

  const inlineTranscript = String(
    audioFile.inlineTranscript || audioFile.recognitionText || audioFile.text || ''
  ).trim();

  return {
    localPath,
    buffer,
    fileName,
    fileKey: typeof audioFile.fileKey === 'string'
      ? audioFile.fileKey.trim()
      : typeof audioFile.key === 'string'
        ? audioFile.key.trim()
        : '',
    durationMs,
    inlineTranscript,
  };
}

function inspectAudioFormat(fileName, localPath) {
  const ext = (path.extname(fileName || '') || path.extname(localPath || '') || '.opus').toLowerCase();
  return AUDIO_FORMAT_TABLE[ext] || { mime: 'application/octet-stream', feishuFormat: null };
}

function buildFeishuFileId(fileKey, fileName, buffer) {
  const seed = fileKey || fileName || createHash('sha256').update(buffer).digest('hex');
  const cleaned = String(seed).replace(/[^a-zA-Z0-9]/g, '');
  if (cleaned.length >= 4) {
    return cleaned.slice(-16);
  }
  return createHash('sha256').update(String(seed)).digest('hex').slice(0, 16);
}

async function invokeFeishuFileRecognize(client, payload) {
  const directFn =
    client?.speech_to_text?.v1?.speech?.fileRecognize ||
    client?.speech_to_text?.speech?.fileRecognize;

  if (typeof directFn === 'function') {
    const owner = client.speech_to_text?.v1?.speech || client.speech_to_text?.speech;
    return directFn.call(owner, { data: payload });
  }

  if (typeof client?.request === 'function') {
    return client.request({
      method: 'POST',
      url: '/open-apis/speech_to_text/v1/speech/file_recognize',
      data: payload,
    });
  }

  return null;
}

function extractFeishuRecognizedText(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, reason: 'empty_response' };
  }
  if (typeof res.code === 'number' && res.code !== 0) {
    return {
      ok: false,
      reason: `feishu_api_error_${res.code}`,
      detail: String(res.msg || 'unknown error'),
    };
  }
  const text = String(res?.data?.recognition_text ?? res?.recognition_text ?? '').trim();
  if (!text) {
    return { ok: false, reason: 'empty_recognition_text' };
  }
  return { ok: true, text };
}

function buildSuccessResult({ provider, text, fallbackUsed, attempts }) {
  const cleanText = String(text || '').trim();
  return {
    ok: true,
    provider,
    text: cleanText,
    promptText: cleanText,
    displayHint: formatVoiceTranscriptHint(cleanText),
    fallbackUsed: Boolean(fallbackUsed),
    attempts,
  };
}

function buildFailureResult({ code, attempts, fallbackUsed }) {
  return {
    ok: false,
    provider: 'none',
    code,
    text: '',
    promptText: '',
    displayHint: '',
    userNotice: buildVoiceUnavailableNotice({ code, attempts }),
    fallbackUsed: Boolean(fallbackUsed),
    attempts,
  };
}

async function readAudioBuffer(input) {
  if (input.buffer) return input.buffer;
  if (!input.localPath) return null;
  try {
    return await fs.readFile(input.localPath);
  } catch {
    return null;
  }
}

async function createAudioBlob(input, cachedBuffer, mimeType) {
  if (cachedBuffer) {
    return new Blob([cachedBuffer], { type: mimeType });
  }
  if (input.localPath) {
    return openAsBlob(input.localPath, { type: mimeType });
  }
  return null;
}

/**
 * Transcribe a Feishu voice message with zero-config priority routing:
 * 1. Inline pre-transcribed text if present on the event payload
 * 2. Feishu Open Platform native ASR (`speech_to_text/v1/speech/file_recognize`, <= 60s)
 * 3. Seamless fallback to `@xsai/generate-transcription` (OpenAI Whisper / SenseVoice / SiliconFlow / DashScope)
 *
 * @param {string | object} audioFile
 * @param {object} [config]
 */
export async function transcribeFeishuAudio(audioFile, config = {}) {
  const input = normalizeAudioInput(audioFile);
  const resolved = resolveVoiceAsrConfig(config);
  const attempts = [];

  if (!input) {
    return buildFailureResult({ code: 'EMPTY_AUDIO', attempts, fallbackUsed: false });
  }

  if (input.inlineTranscript) {
    attempts.push({ provider: 'feishu-inline', status: 'ok' });
    return buildSuccessResult({
      provider: 'feishu-inline',
      text: input.inlineTranscript,
      fallbackUsed: false,
      attempts,
    });
  }

  const formatInfo = inspectAudioFormat(input.fileName, input.localPath);
  let audioBuffer = input.buffer;
  let audioSize = audioBuffer ? audioBuffer.byteLength : null;

  if (audioSize === null && input.localPath) {
    try {
      const stat = await fs.stat(input.localPath);
      audioSize = stat.size;
    } catch {
      return buildFailureResult({ code: 'EMPTY_AUDIO', attempts, fallbackUsed: false });
    }
  }

  if (!audioSize || audioSize <= 0) {
    return buildFailureResult({ code: 'EMPTY_AUDIO', attempts, fallbackUsed: false });
  }

  // Tier 1: Feishu native speech_to_text API
  const hasFeishuApi =
    resolved.feishuNativeEnabled &&
    resolved.client &&
    (typeof resolved.client?.speech_to_text?.v1?.speech?.fileRecognize === 'function' ||
      typeof resolved.client?.speech_to_text?.speech?.fileRecognize === 'function' ||
      typeof resolved.client?.request === 'function');

  if (hasFeishuApi) {
    if (input.durationMs != null && input.durationMs > resolved.feishuNativeMaxDurationMs) {
      attempts.push({
        provider: 'feishu-native',
        status: 'skipped',
        reason: 'duration_exceeds_60s',
      });
    } else if (!formatInfo.feishuFormat) {
      attempts.push({
        provider: 'feishu-native',
        status: 'skipped',
        reason: 'unsupported_format',
      });
    } else if (audioSize > resolved.feishuNativeMaxBytes) {
      attempts.push({
        provider: 'feishu-native',
        status: 'skipped',
        reason: 'audio_too_large',
      });
    } else {
      audioBuffer = await readAudioBuffer(input);
      if (!audioBuffer || audioBuffer.byteLength === 0) {
        return buildFailureResult({ code: 'EMPTY_AUDIO', attempts, fallbackUsed: false });
      }

      try {
        const res = await invokeFeishuFileRecognize(resolved.client, {
          speech: {
            speech: audioBuffer.toString('base64'),
          },
          config: {
            file_id: buildFeishuFileId(input.fileKey, input.fileName, audioBuffer),
            format: formatInfo.feishuFormat,
            engine_type: resolved.feishuEngineType,
          },
        });

        const parsed = extractFeishuRecognizedText(res);
        if (parsed.ok) {
          attempts.push({ provider: 'feishu-native', status: 'ok' });
          return buildSuccessResult({
            provider: 'feishu-native',
            text: parsed.text,
            fallbackUsed: false,
            attempts,
          });
        }

        attempts.push({
          provider: 'feishu-native',
          status: 'failed',
          reason: parsed.reason,
        });
        resolved.logger?.warn?.('[voice-asr] feishu native recognition unavailable, falling back', {
          reason: parsed.reason,
        });
      } catch (err) {
        const safeErr = redactSensitive(err?.message || String(err));
        attempts.push({
          provider: 'feishu-native',
          status: 'failed',
          reason: 'feishu_request_error',
        });
        resolved.logger?.warn?.('[voice-asr] feishu native recognition failed, falling back', {
          error: safeErr,
        });
      }
    }
  }

  // Tier 2: Seamless fallback to @xsai/generate-transcription
  if (!resolved.baseURL) {
    return buildFailureResult({
      code: 'NOT_CONFIGURED',
      attempts,
      fallbackUsed: false,
    });
  }

  try {
    const fileBlob = await createAudioBlob(input, audioBuffer, formatInfo.mime);
    if (!fileBlob || fileBlob.size <= 0) {
      return buildFailureResult({ code: 'EMPTY_AUDIO', attempts, fallbackUsed: attempts.length > 0 });
    }

    const transcription = await generateTranscription({
      baseURL: resolved.baseURL,
      apiKey: resolved.apiKey,
      model: resolved.model,
      file: fileBlob,
      fileName: input.fileName,
      language: resolved.language,
      prompt: resolved.prompt,
      headers: resolved.headers,
      fetch: resolved.fetch,
      abortSignal: AbortSignal.timeout(resolved.timeoutMs),
    });

    const text = String(transcription?.text || '').trim();
    if (!text) {
      attempts.push({
        provider: 'xsai-transcription',
        status: 'failed',
        reason: 'empty_transcript',
      });
      return buildFailureResult({
        code: 'TRANSCRIPTION_FAILED',
        attempts,
        fallbackUsed: attempts.length > 1,
      });
    }

    const fallbackUsed = attempts.length > 0;
    attempts.push({ provider: 'xsai-transcription', status: 'ok' });
    return buildSuccessResult({
      provider: 'xsai-transcription',
      text,
      fallbackUsed,
      attempts,
    });
  } catch (err) {
    const safeErr = redactSensitive(err?.message || String(err));
    attempts.push({
      provider: 'xsai-transcription',
      status: 'failed',
      reason: 'endpoint_error',
    });
    resolved.logger?.warn?.('[voice-asr] external transcription failed', {
      error: safeErr,
    });
    return buildFailureResult({
      code: 'TRANSCRIPTION_FAILED',
      attempts,
      fallbackUsed: attempts.length > 1,
    });
  }
}

/**
 * Unified plugin contract export for bot integration without touching bot.mjs during parallel work.
 */
export function createVoiceMediaPlugin(defaultConfig = {}) {
  return {
    commands: {},
    cardActions: {},
    hooks: {
      async resolveAudioMessage({ audioAttachments = [], config = {} } = {}) {
        const primary = Array.isArray(audioAttachments) ? audioAttachments[0] : null;
        if (!primary) return null;
        return transcribeFeishuAudio(primary, { ...defaultConfig, ...config });
      },
    },
  };
}
