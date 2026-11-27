import { marked } from 'marked';

export const DEFAULT_MAX_CHARS_PER_CARD = 8500;
export const FEISHU_CARD_TABLE_LIMIT = 3;
export const DEFAULT_LONG_CODE_LINE_THRESHOLD = 30;
export const FEISHU_CARD_BODY_BUDGET_BYTES = 28 * 1024;
export const FEISHU_CARD_HARD_MAX_BYTES = 29 * 1024;
export const MAX_TOOL_TRACE_VISIBLE_STEPS = 20;

const MIN_CHUNK_CHARS = 200;
const MIN_CHUNK_BYTES = 1024;
const STREAMING_TRUNCATION_NOTE = '\n\n> 内容较长，流式预览已暂存，生成完成后将自动完整分页展示。';

function normalizeNewlines(input) {
  return String(input ?? '').replace(/\r\n?/g, '\n');
}

function chooseFenceForCode(code) {
  const matches = String(code || '').match(/`{3,}/g);
  if (!matches || matches.length === 0) return '```';
  let maxLen = 3;
  for (const m of matches) {
    if (m.length >= maxLen) maxLen = m.length + 1;
  }
  return '`'.repeat(maxLen);
}

function formatFencedCode(code, lang = '') {
  const safeLang = String(lang || '')
    .trim()
    .split(/\s+/)[0]
    .replace(/[^a-zA-Z0-9_+#.-]/g, '');
  const body = String(code || '').replace(/\n+$/, '');
  const fence = chooseFenceForCode(body);
  return `${fence}${safeLang}\n${body}\n${fence}`;
}

function extractInlineCellText(cell) {
  if (cell == null) return '';
  if (typeof cell === 'string') return cell.trim();
  if (typeof cell.text === 'string') {
    return cell.text.replace(/\s*\n\s*/g, ' ').trim();
  }
  if (Array.isArray(cell.tokens)) {
    return cell.tokens
      .map((t) => extractInlineCellText(t))
      .join('')
      .trim();
  }
  return '';
}

/**
 * Convert a marked GFM table token into a clean, aligned key-value list
 * containing zero markdown table syntax (never counted toward Feishu's 3-table limit).
 */
export function convertTableTokenToKeyValueList(tableToken) {
  const headers = Array.isArray(tableToken?.header)
    ? tableToken.header.map((cell, idx) => extractInlineCellText(cell) || `列${idx + 1}`)
    : [];
  const rows = Array.isArray(tableToken?.rows) ? tableToken.rows : [];

  if (rows.length === 0) {
    return headers.length > 0 ? headers.map((h) => `- **${h}**`).join('\n') : '';
  }

  const blocks = [];
  for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
    const row = Array.isArray(rows[rowIdx]) ? rows[rowIdx] : [];
    const values = headers.map((_, colIdx) => {
      const val = extractInlineCellText(row[colIdx]);
      return val === '' ? '-' : val;
    });

    if (headers.length >= 2) {
      const titleCol = values[0] || `第 ${rowIdx + 1} 项`;
      const lines = [`**${rowIdx + 1}. ${titleCol}**`];
      for (let colIdx = 1; colIdx < headers.length; colIdx += 1) {
        lines.push(`- **${headers[colIdx]}**：${values[colIdx]}`);
      }
      blocks.push(lines.join('\n'));
    } else {
      const label = headers[0] || `项目 ${rowIdx + 1}`;
      blocks.push(`${rowIdx + 1}. **${label}**：${values[0] || '-'}`);
    }
  }

  return blocks.join('\n\n');
}

function inferCodeTitle(langRaw, codeText) {
  const rawInfo = String(langRaw || '').trim();
  const parts = rawInfo.split(/\s+/).filter(Boolean);
  const lang = parts[0] || '';

  // Support info strings like "js src/bot.mjs" or "mjs:src/bot.mjs"
  if (parts.length >= 2 && /[./\\]/.test(parts[1])) {
    return { lang, label: parts[1] };
  }
  const colonIdx = lang.indexOf(':');
  if (colonIdx > 0 && /[./\\]/.test(lang.slice(colonIdx + 1))) {
    return {
      lang: lang.slice(0, colonIdx),
      label: lang.slice(colonIdx + 1),
    };
  }

  // Check first line comment for file path hint (e.g., "// src/bot.mjs" or "# scripts/run.py")
  const firstLine = String(codeText || '').split('\n')[0]?.trim() || '';
  const pathComment = /^(?:\/\/|#|\/\*|--)\s*(?:file:\s*)?([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,8})(?:\s*\*\/)?$/i.exec(
    firstLine,
  );
  if (pathComment) {
    return { lang, label: pathComment[1] };
  }

  return { lang, label: lang || '代码' };
}

/**
 * Build a Feishu Card JSON 2.0 collapsible_panel for a long code block.
 */
export function buildCollapsibleCodePanel({
  code,
  lang = '',
  label = '',
  lineCount,
  partIndex = 0,
  partTotal = 0,
  elementId = '',
}) {
  const count = Number.isFinite(lineCount)
    ? lineCount
    : String(code || '') === ''
      ? 0
      : String(code || '').split('\n').length;
  const displayLabel = String(label || lang || '代码').trim() || '代码';
  const partSuffix = partTotal > 1 ? ` · 第 ${partIndex}/${partTotal} 段` : '';
  const panelTitle = `查看完整代码 · ${displayLabel}（${count} 行${partSuffix}）`;
  const safeElementId = /^[a-zA-Z][a-zA-Z0-9_]{0,19}$/.test(String(elementId || ''))
    ? String(elementId)
    : undefined;

  const panel = {
    tag: 'collapsible_panel',
    ...(safeElementId ? { element_id: safeElementId } : {}),
    expanded: false,
    header: {
      title: {
        tag: 'plain_text',
        content: panelTitle,
        text_color: 'grey',
        text_size: 'notation',
      },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        color: 'grey',
        size: '16px 16px',
      },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: {
      color: 'grey',
      corner_radius: '5px',
    },
    vertical_spacing: '4px',
    padding: '8px 8px 8px 8px',
    elements: [
      {
        tag: 'markdown',
        content: formatFencedCode(code, lang),
      },
    ],
  };

  return panel;
}

/**
 * Split a single oversized code block by line boundaries while keeping every
 * slice wrapped with balanced opening/closing fences.
 */
export function splitOversizedCodeBlock(code, lang = '', maxChars = DEFAULT_MAX_CHARS_PER_CARD) {
  const normalized = normalizeNewlines(code).replace(/\n+$/, '');
  const full = formatFencedCode(normalized, lang);
  if (full.length <= maxChars) {
    const lines = normalized === '' ? 0 : normalized.split('\n').length;
    return [{ code: normalized, markdown: full, lineCount: lines }];
  }

  const fenceOverhead = chooseFenceForCode(normalized).length * 2 + String(lang || '').length + 12;
  const bodyBudget = Math.max(120, maxChars - fenceOverhead);
  const rawLines = normalized.split('\n');
  const pieces = [];
  let currentLines = [];
  let currentLen = 0;

  const flushLines = () => {
    if (currentLines.length === 0) return;
    const sliceCode = currentLines.join('\n');
    pieces.push({
      code: sliceCode,
      markdown: formatFencedCode(sliceCode, lang),
      lineCount: currentLines.length,
    });
    currentLines = [];
    currentLen = 0;
  };

  for (const line of rawLines) {
    if (line.length > bodyBudget) {
      flushLines();
      for (let pos = 0; pos < line.length; pos += bodyBudget) {
        const segment = line.slice(pos, pos + bodyBudget);
        pieces.push({
          code: segment,
          markdown: formatFencedCode(segment, lang),
          lineCount: 1,
        });
      }
      continue;
    }

    const addedLen = currentLines.length === 0 ? line.length : line.length + 1;
    if (currentLen + addedLen > bodyBudget && currentLines.length > 0) {
      flushLines();
    }
    currentLines.push(line);
    currentLen += currentLines.length === 1 ? line.length : line.length + 1;
  }
  flushLines();

  return pieces;
}

function splitPlainTextSafely(text, maxChars) {
  const str = String(text || '').trim();
  if (!str) return [];
  if (str.length <= maxChars) return [str];

  const parts = [];
  let remaining = str;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let cut = -1;
    for (const sep of ['\n\n', '\n', '。', '！', '？', '. ', '; ', '；', ' ']) {
      const idx = window.lastIndexOf(sep);
      if (idx >= Math.floor(maxChars * 0.4)) {
        cut = idx + sep.length;
        break;
      }
    }
    if (cut <= 0) cut = maxChars;
    const chunk = remaining.slice(0, cut).trim();
    if (chunk) parts.push(chunk);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function buildMarkdownTableFromParts(headerLine, alignLine, bodyLines) {
  return [headerLine, alignLine, ...bodyLines].join('\n');
}

function splitOversizedTableMarkdown(rawTable, maxChars) {
  const lines = normalizeNewlines(rawTable)
    .trim()
    .split('\n')
    .filter((l) => l.trim() !== '');
  if (lines.length < 3) {
    return splitPlainTextSafely(rawTable, maxChars);
  }
  const [headerLine, alignLine, ...dataLines] = lines;
  const headerSize = headerLine.length + alignLine.length + 2;
  if (headerSize >= maxChars - 80) {
    return splitPlainTextSafely(rawTable, maxChars);
  }

  const slices = [];
  let batch = [];
  let batchLen = headerSize;

  for (const row of dataLines) {
    const addLen = row.length + 1;
    if (batch.length > 0 && batchLen + addLen > maxChars) {
      slices.push(buildMarkdownTableFromParts(headerLine, alignLine, batch));
      batch = [];
      batchLen = headerSize;
    }
    batch.push(row);
    batchLen += addLen;
  }
  if (batch.length > 0) {
    slices.push(buildMarkdownTableFromParts(headerLine, alignLine, batch));
  }
  return slices;
}

function splitOversizedListToken(listToken, maxChars) {
  const items = Array.isArray(listToken?.items) ? listToken.items : [];
  if (items.length <= 1) {
    return splitPlainTextSafely(listToken?.raw || '', maxChars);
  }

  const pieces = [];
  let buf = '';
  for (const item of items) {
    const itemRaw = normalizeNewlines(item.raw || '').trimEnd();
    if (!itemRaw) continue;
    const candidate = buf ? `${buf}\n${itemRaw}` : itemRaw;
    if (candidate.length > maxChars && buf) {
      pieces.push(buf);
      if (itemRaw.length > maxChars) {
        pieces.push(...splitPlainTextSafely(itemRaw, maxChars));
        buf = '';
      } else {
        buf = itemRaw;
      }
    } else if (candidate.length > maxChars) {
      pieces.push(...splitPlainTextSafely(itemRaw, maxChars));
      buf = '';
    } else {
      buf = candidate;
    }
  }
  if (buf) pieces.push(buf);
  return pieces;
}

function renderTokenReplacingNestedTables(token, tableBudgetRef) {
  if (!token) return { text: '', tablesUsed: 0, tablesConverted: 0 };

  if (token.type === 'table') {
    if (tableBudgetRef.remaining > 0) {
      tableBudgetRef.remaining -= 1;
      return {
        text: normalizeNewlines(token.raw || '').trim(),
        tablesUsed: 1,
        tablesConverted: 0,
      };
    }
    return {
      text: convertTableTokenToKeyValueList(token),
      tablesUsed: 0,
      tablesConverted: 1,
    };
  }

  if (token.type === 'blockquote' && Array.isArray(token.tokens)) {
    const hasNestedTable = token.tokens.some((t) => containsTableToken(t));
    if (hasNestedTable) {
      let used = 0;
      let converted = 0;
      const renderedParts = [];
      for (const child of token.tokens) {
        const res = renderTokenReplacingNestedTables(child, tableBudgetRef);
        used += res.tablesUsed;
        converted += res.tablesConverted;
        if (res.text) renderedParts.push(res.text);
      }
      const quoted = renderedParts
        .join('\n\n')
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
      return { text: quoted, tablesUsed: used, tablesConverted: converted };
    }
  }

  if (token.type === 'list' && Array.isArray(token.items)) {
    const hasNestedTable = token.items.some((item) => Array.isArray(item.tokens) && item.tokens.some(containsTableToken));
    if (hasNestedTable) {
      let used = 0;
      let converted = 0;
      const lines = [];
      for (let i = 0; i < token.items.length; i += 1) {
        const item = token.items[i];
        const prefix = token.ordered ? `${(token.start || 1) + i}. ` : '- ';
        const parts = [];
        for (const child of item.tokens || []) {
          const res = renderTokenReplacingNestedTables(child, tableBudgetRef);
          used += res.tablesUsed;
          converted += res.tablesConverted;
          if (res.text) parts.push(res.text);
        }
        lines.push(`${prefix}${parts.join('\n  ')}`);
      }
      return { text: lines.join('\n'), tablesUsed: used, tablesConverted: converted };
    }
  }

  return {
    text: normalizeNewlines(token.raw || '').trim(),
    tablesUsed: 0,
    tablesConverted: 0,
  };
}

function containsTableToken(token) {
  if (!token || typeof token !== 'object') return false;
  if (token.type === 'table') return true;
  if (Array.isArray(token.tokens) && token.tokens.some(containsTableToken)) return true;
  if (Array.isArray(token.items)) {
    return token.items.some((item) => Array.isArray(item.tokens) && item.tokens.some(containsTableToken));
  }
  return false;
}

/**
 * Find an unclosed trailing fenced code block (common during live streaming).
 * Returns { closedPart, unclosedTail, fenceChar, fenceLen } or null if all fences are closed.
 */
function splitUnclosedTrailingFence(markdown) {
  const lines = normalizeNewlines(markdown).split('\n');
  let openFence = null;
  let openLineIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!openFence) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        openFence = { char: openMatch[1][0], len: openMatch[1].length };
        openLineIdx = i;
      }
    } else {
      const closeRe = new RegExp(`^ {0,3}${openFence.char}{${openFence.len},}\\s*$`);
      if (closeRe.test(line)) {
        openFence = null;
        openLineIdx = -1;
      }
    }
  }

  if (!openFence || openLineIdx < 0) return null;
  return {
    closedPart: lines.slice(0, openLineIdx).join('\n'),
    unclosedTail: lines.slice(openLineIdx).join('\n'),
    fence: openFence.char.repeat(openFence.len),
  };
}

/**
 * Sanitize live streaming markdown for single-element typewriter updates:
 * - Preserves up to `tableLimit` (default 3) GFM tables; converts 4th+ tables into key-value lists.
 * - Tolerates an unclosed trailing code fence while code is still streaming.
 * - Caps length safely below Feishu's 10KB silent truncation cliff.
 */
export function sanitizeStreamingMarkdown(markdown, options = {}) {
  const maxChars = Math.max(MIN_CHUNK_CHARS, Number(options.maxChars) || DEFAULT_MAX_CHARS_PER_CARD);
  const tableLimit = Math.max(0, Number.isFinite(options.tableLimit) ? options.tableLimit : FEISHU_CARD_TABLE_LIMIT);
  const normalized = normalizeNewlines(markdown);
  if (!normalized) return '';

  const splitFence = splitUnclosedTrailingFence(normalized);
  const parseTarget = splitFence ? splitFence.closedPart : normalized;
  const tokens = parseTarget ? marked.lexer(parseTarget, { gfm: true, breaks: false }) : [];

  const budget = { remaining: tableLimit };
  const parts = [];
  for (const token of tokens) {
    if (token.type === 'space') continue;
    if (token.type === 'code') {
      const { lang } = inferCodeTitle(token.lang, token.text);
      parts.push(formatFencedCode(token.text || '', lang));
      continue;
    }
    const rendered = renderTokenReplacingNestedTables(token, budget);
    if (rendered.text) parts.push(rendered.text);
  }

  let combined = parts.join('\n\n');
  if (splitFence && splitFence.unclosedTail) {
    combined = combined ? `${combined}\n\n${splitFence.unclosedTail}` : splitFence.unclosedTail;
  }

  if (combined.length <= maxChars) {
    return combined;
  }

  const budgetForPreview = Math.max(MIN_CHUNK_CHARS, maxChars - STREAMING_TRUNCATION_NOTE.length - 16);
  let truncated = combined.slice(0, budgetForPreview).trimEnd();
  const stillUnclosed = splitUnclosedTrailingFence(truncated);
  if (stillUnclosed) {
    truncated = `${truncated}\n${stillUnclosed.fence}`;
  }
  return `${truncated}${STREAMING_TRUNCATION_NOTE}`;
}

/**
 * Parse markdown into AST blocks using marked.lexer() and chunk safely for
 * Feishu Card JSON 2.0:
 * - Never splits fenced code blocks across card boundaries without balanced fences.
 * - Automatically wraps code blocks longer than `longCodeLineThreshold` (default 30 lines)
 *   into collapsed `collapsible_panel` components (`expanded: false`).
 * - Keeps the first `tableLimit` (default 3) GFM tables per card and converts 4th+ tables
 *   into aligned key-value lists, eliminating Feishu error 230099 / ErrCode 11310.
 * - Splits into continuation cards `(1/N)`, `(2/N)` at block boundaries when exceeding `maxChars`.
 */
export function chunkMarkdownForFeishuCard(markdown, options = {}) {
  const maxChars = Math.max(MIN_CHUNK_CHARS, Number(options.maxChars) || DEFAULT_MAX_CHARS_PER_CARD);
  const tableLimit = Math.max(0, Number.isFinite(options.tableLimit) ? options.tableLimit : FEISHU_CARD_TABLE_LIMIT);
  const longCodeLineThreshold = Math.max(
    1,
    Number.isFinite(options.longCodeLineThreshold)
      ? options.longCodeLineThreshold
      : DEFAULT_LONG_CODE_LINE_THRESHOLD,
  );
  const baseTitle = String(options.title || '').trim();
  const normalized = normalizeNewlines(markdown).trim();

  if (!normalized) {
    return {
      chunks: [
        {
          index: 1,
          total: 1,
          continuationLabel: '',
          title: baseTitle,
          markdown: '',
          elements: [{ tag: 'markdown', content: '' }],
          charCount: 0,
          tableCount: 0,
          convertedTableCount: 0,
          collapsedCodeCount: 0,
        },
      ],
      totalChunks: 1,
      totalTables: 0,
      convertedTables: 0,
      collapsedCodeBlocks: 0,
      truncated: false,
    };
  }

  const tokens = marked.lexer(normalized, { gfm: true, breaks: false });

  // First turn AST tokens into atomic render units while keeping raw table tokens intact
  // so per-card table budgets are applied accurately when chunks split.
  const units = [];
  for (const token of tokens) {
    if (token.type === 'space') continue;

    if (token.type === 'code') {
      const { lang, label } = inferCodeTitle(token.lang, token.text);
      const slices = splitOversizedCodeBlock(token.text || '', lang, maxChars);
      const totalLineCount = (token.text || '') === '' ? 0 : normalizeNewlines(token.text).replace(/\n+$/, '').split('\n').length;
      const shouldCollapse = totalLineCount > longCodeLineThreshold || slices.length > 1;

      slices.forEach((slice, idx) => {
        units.push({
          kind: shouldCollapse ? 'collapsible_code' : 'markdown',
          code: slice.code,
          lang,
          label,
          lineCount: slice.lineCount,
          partIndex: idx + 1,
          partTotal: slices.length,
          markdown: slice.markdown,
          charCount: slice.markdown.length,
        });
      });
      continue;
    }

    if (token.type === 'table') {
      units.push({
        kind: 'table',
        token,
        raw: normalizeNewlines(token.raw || '').trim(),
      });
      continue;
    }

    if (containsTableToken(token)) {
      units.push({
        kind: 'container_with_tables',
        token,
      });
      continue;
    }

    const raw = normalizeNewlines(token.raw || '').trim();
    if (!raw) continue;

    if (raw.length <= maxChars) {
      units.push({
        kind: 'markdown',
        markdown: raw,
        charCount: raw.length,
      });
    } else if (token.type === 'list') {
      for (const piece of splitOversizedListToken(token, maxChars)) {
        units.push({ kind: 'markdown', markdown: piece, charCount: piece.length });
      }
    } else {
      for (const piece of splitPlainTextSafely(raw, maxChars)) {
        units.push({ kind: 'markdown', markdown: piece, charCount: piece.length });
      }
    }
  }

  const rawChunks = [];
  let panelCounter = 0;

  const createEmptyChunk = () => ({
    entries: [],
    charCount: 0,
    tableCount: 0,
    convertedTableCount: 0,
    collapsedCodeCount: 0,
  });

  let current = createEmptyChunk();

  const sealCurrent = () => {
    if (current.entries.length > 0) {
      rawChunks.push(current);
      current = createEmptyChunk();
    }
  };

  const pushMarkdownEntry = (text, { isTable = false, isConvertedTable = false } = {}) => {
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    const sepCost = current.entries.length > 0 ? 2 : 0;
    if (current.entries.length > 0 && current.charCount + sepCost + trimmed.length > maxChars) {
      sealCurrent();
    }
    const actualSep = current.entries.length > 0 ? 2 : 0;
    current.entries.push({ kind: 'markdown', text: trimmed });
    current.charCount += actualSep + trimmed.length;
    if (isTable) current.tableCount += 1;
    if (isConvertedTable) current.convertedTableCount += 1;
  };

  const pushCollapsibleCodeEntry = (unit) => {
    const sepCost = current.entries.length > 0 ? 2 : 0;
    if (current.entries.length > 0 && current.charCount + sepCost + unit.charCount > maxChars) {
      sealCurrent();
    }
    panelCounter += 1;
    const panel = buildCollapsibleCodePanel({
      code: unit.code,
      lang: unit.lang,
      label: unit.label,
      lineCount: unit.lineCount,
      partIndex: unit.partIndex,
      partTotal: unit.partTotal,
      elementId: `code_panel_${panelCounter}`,
    });
    const actualSep = current.entries.length > 0 ? 2 : 0;
    current.entries.push({ kind: 'panel', panel, markdown: unit.markdown });
    current.charCount += actualSep + unit.charCount;
    current.collapsedCodeCount += 1;
  };

  for (const unit of units) {
    if (unit.kind === 'collapsible_code') {
      pushCollapsibleCodeEntry(unit);
      continue;
    }

    if (unit.kind === 'markdown') {
      pushMarkdownEntry(unit.markdown);
      continue;
    }

    if (unit.kind === 'table') {
      const sepCost = current.entries.length > 0 ? 2 : 0;
      const estimatedLen = unit.raw.length;

      // If this table won't fit in the current card, seal first so it gets a fresh card budget.
      if (current.entries.length > 0 && current.charCount + sepCost + estimatedLen > maxChars) {
        sealCurrent();
      }

      if (current.tableCount < tableLimit) {
        if (unit.raw.length <= maxChars) {
          pushMarkdownEntry(unit.raw, { isTable: true });
        } else {
          // Oversized single table: split by rows, keeping headers; if split across
          // cards each card gets its own table budget.
          const tableSlices = splitOversizedTableMarkdown(unit.raw, maxChars);
          for (const slice of tableSlices) {
            if (current.entries.length > 0 && current.charCount + 2 + slice.length > maxChars) {
              sealCurrent();
            }
            if (current.tableCount < tableLimit) {
              pushMarkdownEntry(slice, { isTable: true });
            } else {
              const subTokens = marked.lexer(slice, { gfm: true, breaks: false });
              const converted =
                subTokens[0]?.type === 'table' ? convertTableTokenToKeyValueList(subTokens[0]) : slice;
              for (const part of splitPlainTextSafely(converted, maxChars)) {
                pushMarkdownEntry(part, { isConvertedTable: true });
              }
            }
          }
        }
      } else {
        const kvList = convertTableTokenToKeyValueList(unit.token);
        if (kvList.length <= maxChars) {
          pushMarkdownEntry(kvList, { isConvertedTable: true });
        } else {
          const kvParts = splitPlainTextSafely(kvList, maxChars);
          kvParts.forEach((part, idx) => {
            pushMarkdownEntry(part, { isConvertedTable: idx === 0 });
          });
        }
      }
      continue;
    }

    if (unit.kind === 'container_with_tables') {
      const budget = { remaining: Math.max(0, tableLimit - current.tableCount) };
      const rendered = renderTokenReplacingNestedTables(unit.token, budget);
      const parts = splitPlainTextSafely(rendered.text, maxChars);
      parts.forEach((part, idx) => {
        if (current.entries.length > 0 && current.charCount + 2 + part.length > maxChars) {
          sealCurrent();
        }
        current.entries.push({ kind: 'markdown', text: part });
        current.charCount += (current.entries.length > 1 ? 2 : 0) + part.length;
        if (idx === 0) {
          current.tableCount += rendered.tablesUsed;
          current.convertedTableCount += rendered.tablesConverted;
        }
      });
    }
  }

  sealCurrent();

  const totalChunks = rawChunks.length;
  let totalTables = 0;
  let convertedTables = 0;
  let collapsedCodeBlocks = 0;

  const chunks = rawChunks.map((chunk, idx) => {
    const index = idx + 1;
    const continuationLabel = totalChunks > 1 ? `(${index}/${totalChunks})` : '';
    const title = baseTitle
      ? continuationLabel
        ? `${baseTitle} ${continuationLabel}`
        : baseTitle
      : continuationLabel;

    // Coalesce adjacent markdown entries into a single markdown element while preserving order.
    const elements = [];
    const markdownSegments = [];
    let pendingMd = [];

    const flushMd = () => {
      if (pendingMd.length === 0) return;
      const content = pendingMd.join('\n\n');
      elements.push({ tag: 'markdown', content });
      pendingMd = [];
    };

    for (const entry of chunk.entries) {
      if (entry.kind === 'markdown') {
        pendingMd.push(entry.text);
        markdownSegments.push(entry.text);
      } else {
        flushMd();
        elements.push(entry.panel);
        markdownSegments.push(entry.markdown);
      }
    }
    flushMd();

    totalTables += chunk.tableCount + chunk.convertedTableCount;
    convertedTables += chunk.convertedTableCount;
    collapsedCodeBlocks += chunk.collapsedCodeCount;

    return {
      index,
      total: totalChunks,
      continuationLabel,
      title,
      markdown: markdownSegments.join('\n\n'),
      elements,
      charCount: chunk.charCount,
      tableCount: chunk.tableCount,
      convertedTableCount: chunk.convertedTableCount,
      collapsedCodeCount: chunk.collapsedCodeCount,
    };
  });

  return {
    chunks,
    totalChunks,
    totalTables,
    convertedTables,
    collapsedCodeBlocks,
    truncated: false,
  };
}

function jsonByteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function truncateStringToUtf8Bytes(text, maxBytes) {
  const str = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return str.slice(0, lo);
}

function splitMarkdownByJsonByteLimit(markdown, maxJsonBytes) {
  const text = String(markdown ?? '');
  const limit = Math.max(256, maxJsonBytes);
  if (jsonByteLength({ tag: 'markdown', content: text }) <= limit) {
    return [text];
  }

  const lines = text.split('\n');
  const pieces = [];
  let buf = [];
  let openFence = null;

  const currentWithClose = (arr) => {
    const joined = arr.join('\n');
    return openFence ? `${joined}\n${openFence.fence}` : joined;
  };

  const flushBuf = () => {
    if (buf.length === 0) return;
    pieces.push(currentWithClose(buf));
    buf = openFence ? [`${openFence.fence}${openFence.lang}`] : [];
  };

  for (const line of lines) {
    const candidate = [...buf, line];
    const testContent = currentWithClose(candidate);
    if (buf.length > 0 && jsonByteLength({ tag: 'markdown', content: testContent }) > limit) {
      flushBuf();
    }

    const singleCandidate = [...buf, line];
    if (jsonByteLength({ tag: 'markdown', content: currentWithClose(singleCandidate) }) <= limit) {
      buf.push(line);
      const fenceMatch = /^(`{3,}|~{3,})([^\s`~]*)\s*$/.exec(line.trim());
      if (fenceMatch) {
        if (!openFence) {
          openFence = { fence: fenceMatch[1], lang: fenceMatch[2] || '' };
        } else if (fenceMatch[1][0] === openFence.fence[0] && fenceMatch[1].length >= openFence.fence.length) {
          openFence = null;
        }
      }
      continue;
    }

    // Single long line exceeds limit: slice cleanly by UTF-8 byte boundary
    let rest = line;
    const overhead = jsonByteLength({ tag: 'markdown', content: openFence ? `\n${openFence.fence}` : '' }) + 32;
    const sliceByteBudget = Math.max(128, Math.floor((limit - overhead) * 0.85));
    while (rest.length > 0) {
      const part = truncateStringToUtf8Bytes(rest, sliceByteBudget) || rest.slice(0, 1);
      buf.push(part);
      rest = rest.slice(part.length);
      if (rest.length > 0) {
        flushBuf();
      }
    }
  }

  if (buf.length > 0) {
    pieces.push(buf.join('\n'));
  }

  return pieces.length > 0 ? pieces : [''];
}

function capToolTracePanelElement(el) {
  if (!el || typeof el !== 'object' || el.tag !== 'collapsible_panel') return el;
  if (el.element_id !== 'tool_trace_panel' || !Array.isArray(el.elements)) return el;

  const updatedElements = el.elements.map((child) => {
    if (!child || child.tag !== 'markdown' || typeof child.content !== 'string') return child;
    const lines = child.content.split('\n').filter((l) => l.trim().length > 0);
    const stepLines = lines.filter((l) => /^\d+\.\s+/.test(l.trim()));
    if (stepLines.length <= MAX_TOOL_TRACE_VISIBLE_STEPS) return child;
    const omitted = stepLines.length - MAX_TOOL_TRACE_VISIBLE_STEPS;
    const kept = stepLines.slice(-MAX_TOOL_TRACE_VISIBLE_STEPS);
    return {
      ...child,
      content: `已合并较早的 ${omitted} 个步骤，以下展示最近 ${kept.length} 步：\n${kept.join('\n')}`,
    };
  });

  return { ...el, elements: updatedElements };
}

function makeFeishuCard20({ elements, title = '', template = 'blue' }) {
  const card = {
    schema: '2.0',
    config: {
      update_multi: true,
      wide_screen_mode: true,
    },
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      elements,
    },
  };
  if (title) {
    card.header = {
      template,
      title: {
        tag: 'plain_text',
        content: title.slice(0, 180),
      },
    };
  }
  return card;
}

function shrinkSingleElementToBudget(el, maxBytes) {
  if (jsonByteLength(el) <= maxBytes) return el;
  if (el?.tag === 'markdown' && typeof el.content === 'string') {
    const suffix = '\n\n> （内容过长已截断以符合飞书卡片体积限制）';
    const budget = Math.max(128, maxBytes - jsonByteLength({ tag: 'markdown', content: suffix }) - 64);
    const clipped = truncateStringToUtf8Bytes(el.content, Math.floor(budget * 0.85));
    return { ...el, content: `${clipped}${suffix}` };
  }
  if (el?.tag === 'collapsible_panel' && Array.isArray(el.elements)) {
    const shellBytes = jsonByteLength({ ...el, elements: [] });
    const innerBudget = Math.max(256, maxBytes - shellBytes - 64);
    const shrunkChildren = el.elements.map((child) => shrinkSingleElementToBudget(child, innerBudget));
    return { ...el, elements: shrunkChildren };
  }
  return el;
}

/**
 * Convenience builder that turns chunkMarkdownForFeishuCard() output into
 * ready-to-send Feishu Card JSON 2.0 payloads, deducting prefix/suffix element
 * byte footprints from the 28KB body budget and guaranteeing every card stays <= 29KB.
 */
export function buildChunkedFeishuCards(markdown, options = {}) {
  const {
    template = 'blue',
    title = '',
    prefixElements = [],
    suffixElements = [],
    maxCardBytes = FEISHU_CARD_HARD_MAX_BYTES,
    ...chunkOptions
  } = options;

  const hardMaxBytes = Math.min(
    FEISHU_CARD_HARD_MAX_BYTES,
    Math.max(4096, Number.isFinite(maxCardBytes) ? Math.floor(maxCardBytes) : FEISHU_CARD_HARD_MAX_BYTES),
  );
  const baseTitle = String(title || '').trim();
  const normalizedPrefix = (Array.isArray(prefixElements) ? prefixElements : []).map(capToolTracePanelElement);
  const normalizedSuffix = Array.isArray(suffixElements) ? suffixElements.slice() : [];

  const prefixBytes = normalizedPrefix.length > 0 ? jsonByteLength(normalizedPrefix) : 0;
  const suffixBytes = normalizedSuffix.length > 0 ? jsonByteLength(normalizedSuffix) : 0;
  const emptyCardOverhead = jsonByteLength(
    makeFeishuCard20({
      elements: [],
      title: baseTitle ? `${baseTitle} (99/99)` : '(99/99)',
      template,
    }),
  );

  // Deduct prefix & suffix bytes from the 28KB body budget when estimating chunk char ceiling.
  const bodyBudgetBytes = Math.min(FEISHU_CARD_BODY_BUDGET_BYTES, Math.max(MIN_CHUNK_BYTES, hardMaxBytes - emptyCardOverhead));
  const reservedEdgeBytes = Math.max(prefixBytes, suffixBytes);
  const singleCardAvailableBytes = Math.max(MIN_CHUNK_BYTES, bodyBudgetBytes - prefixBytes - suffixBytes);
  const multiCardAvailableBytes = Math.max(MIN_CHUNK_BYTES, bodyBudgetBytes - reservedEdgeBytes);

  const requestedMaxChars = Math.max(
    MIN_CHUNK_CHARS,
    Number(chunkOptions.maxChars) || DEFAULT_MAX_CHARS_PER_CARD,
  );
  const rawInputBytes = Buffer.byteLength(String(markdown || ''), 'utf8');
  const effectiveByteBudget =
    rawInputBytes <= singleCardAvailableBytes ? singleCardAvailableBytes : multiCardAvailableBytes;

  // Estimate average bytes per char (at least 1, typically ~2.5-3 for Chinese).
  const rawLen = Math.max(1, String(markdown || '').length);
  const avgBytesPerChar = Math.max(1, rawInputBytes / rawLen);
  const byteAwareMaxChars = Math.max(
    MIN_CHUNK_CHARS,
    Math.floor((effectiveByteBudget * 0.92) / avgBytesPerChar),
  );
  const adjustedMaxChars =
    prefixBytes > 0 || suffixBytes > 0 || rawInputBytes > bodyBudgetBytes
      ? Math.min(requestedMaxChars, byteAwareMaxChars)
      : requestedMaxChars;

  const result = chunkMarkdownForFeishuCard(markdown, {
    ...chunkOptions,
    maxChars: adjustedMaxChars,
    title: baseTitle,
  });

  // Pack elements across cards while strictly enforcing <= hardMaxBytes per card.
  const elementGroups = [];
  const totalInitial = result.chunks.length;
  for (let i = 0; i < totalInitial; i += 1) {
    const chunk = result.chunks[i];
    const items = [
      ...(i === 0 ? normalizedPrefix : []),
      ...chunk.elements,
      ...(i === totalInitial - 1 ? normalizedSuffix : []),
    ];
    elementGroups.push(items);
  }

  const finalGroups = [];
  const maxBodyElementsBytes = Math.max(MIN_CHUNK_BYTES, hardMaxBytes - emptyCardOverhead - 64);

  for (const group of elementGroups) {
    let current = [];
    for (const rawEl of group) {
      const candidate = [...current, rawEl];
      const candidateCard = makeFeishuCard20({
        elements: candidate,
        title: baseTitle ? `${baseTitle} (99/99)` : '(99/99)',
        template,
      });
      if (jsonByteLength(candidateCard) <= hardMaxBytes) {
        current = candidate;
        continue;
      }

      if (current.length > 0) {
        finalGroups.push(current);
        current = [];
      }

      const soloCard = makeFeishuCard20({
        elements: [rawEl],
        title: baseTitle ? `${baseTitle} (99/99)` : '(99/99)',
        template,
      });
      if (jsonByteLength(soloCard) <= hardMaxBytes) {
        current = [rawEl];
        continue;
      }

      if (rawEl?.tag === 'markdown' && typeof rawEl.content === 'string') {
        const splitPieces = splitMarkdownByJsonByteLimit(rawEl.content, maxBodyElementsBytes);
        for (let p = 0; p < splitPieces.length; p += 1) {
          const pieceEl = { ...rawEl, content: splitPieces[p] };
          if (p < splitPieces.length - 1) {
            finalGroups.push([pieceEl]);
          } else {
            current = [pieceEl];
          }
        }
      } else {
        const shrunk = shrinkSingleElementToBudget(rawEl, maxBodyElementsBytes);
        finalGroups.push([shrunk]);
      }
    }
    if (current.length > 0) {
      finalGroups.push(current);
    }
  }

  if (finalGroups.length === 0) {
    finalGroups.push([{ tag: 'markdown', content: '' }]);
  }

  const finalTotal = finalGroups.length;
  const finalChunks = finalGroups.map((elements, idx) => {
    const index = idx + 1;
    const continuationLabel = finalTotal > 1 ? `(${index}/${finalTotal})` : '';
    const cardTitle = baseTitle
      ? continuationLabel
        ? `${baseTitle} ${continuationLabel}`
        : baseTitle
      : continuationLabel;
    const orig = result.chunks[idx];
    const mdText = elements
      .filter((e) => e?.tag === 'markdown' && typeof e.content === 'string')
      .map((e) => e.content)
      .join('\n\n');
    return {
      index,
      total: finalTotal,
      continuationLabel,
      title: cardTitle,
      markdown: orig && finalTotal === result.chunks.length ? orig.markdown : mdText,
      elements,
      charCount: orig && finalTotal === result.chunks.length ? orig.charCount : mdText.length,
      tableCount: orig && finalTotal === result.chunks.length ? orig.tableCount : 0,
      convertedTableCount: orig && finalTotal === result.chunks.length ? orig.convertedTableCount : 0,
      collapsedCodeCount: orig && finalTotal === result.chunks.length ? orig.collapsedCodeCount : 0,
    };
  });

  const cards = finalChunks.map((chunk) =>
    makeFeishuCard20({
      elements: chunk.elements,
      title: chunk.title,
      template,
    }),
  );

  return {
    ...result,
    chunks: finalChunks,
    totalChunks: finalTotal,
    cards,
  };
}
