import fs from 'node:fs';
import path from 'node:path';

export const HARNESS_DOC_SPECS = Object.freeze([
  Object.freeze({
    category: 'prd',
    label: '产品需求文档 (PRD)',
    filePatterns: [
      /(?:^|[-_/])prd(?:[-_./]|$)/i,
      /(?:product[-_]?spec|requirements?|product[-_]?doc)/i,
      /(?:产品需求|需求文档|需求规格|产品说明书)/,
    ],
    headingPatterns: [/(?:产品需求|业务需求|核心流程|\bPRD\b)/i],
    preferTail: false,
  }),
  Object.freeze({
    category: 'dataModel',
    label: '数据模型规范',
    filePatterns: [
      /(?:data[-_]?model|schema|database|db[-_]?design|erd|entities)/i,
      /(?:数据模型|库表设计|表结构|数据库设计|字段字典)/,
    ],
    headingPatterns: [/(?:数据模型|表结构|字段定义|核心实体|数据库设计)/i],
    preferTail: false,
  }),
  Object.freeze({
    category: 'permissions',
    label: '权限与角色规范',
    filePatterns: [
      /(?:permission|rbac|acl|auth[-_]?matrix|roles?[-_]?spec|access[-_]?control)/i,
      /(?:权限规范|权限矩阵|角色权限|访问控制|数据权限)/,
    ],
    headingPatterns: [/(?:权限矩阵|角色权限|访问控制|RBAC|权限边界)/i],
    preferTail: false,
  }),
  Object.freeze({
    category: 'uiSpec',
    label: 'UI 与交互规范',
    filePatterns: [
      /(?:ui[-_]?spec|ui[-_]?guide|design[-_]?system|style[-_]?guide|interaction[-_]?spec)/i,
      /(?:UI规范|界面规范|交互规范|设计规范|视觉规范)/i,
    ],
    headingPatterns: [/(?:UI\s*规范|界面规范|交互规范|组件规范|设计规范)/i],
    preferTail: false,
  }),
  Object.freeze({
    category: 'acceptanceCases',
    label: '验收用例清单',
    filePatterns: [
      /(?:acceptance(?:[-_]?cases?)?|regression(?:[-_]?cases?)?|test[-_]?cases?|qa[-_]?checklist|eval[-_]?cases?)/i,
      /(?:验收用例|回归用例|测试用例|验收清单|验收标准)/,
    ],
    headingPatterns: [/(?:验收用例|回归用例|验收清单|验收标准|期望断言)/i],
    preferTail: true,
  }),
  Object.freeze({
    category: 'devLog',
    label: '开发记录与变更日志',
    filePatterns: [
      /(?:dev[-_]?log|development[-_]?log|changelog|worklog|release[-_]?notes?|decision[-_]?log)/i,
      /(?:开发记录|变更记录|迭代记录|修复记录|开发日志)/,
    ],
    headingPatterns: [/(?:开发记录|变更记录|修复记录|迭代日志|Changelog)/i],
    preferTail: true,
  }),
]);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'vendor',
  'tmp',
  'temp',
  'out',
]);

const PREFERRED_DOC_DIRS = ['docs', 'doc', 'specs', 'spec', 'design', 'wiki', '.harness', 'architecture'];
const ALLOWED_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.sql', '.prisma', '.json', '.yaml', '.yml']);
const BLOCKED_FILENAME_RE = /(?:secret|credential|private[_-]?key|id_rsa|token\.json|\.(?:pem|key|p12|pfx)$)/i;

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_CHARS_PER_DOC = 2200;
const DEFAULT_MAX_TOTAL_CHARS = 10000;

function toPosixRelative(repoRoot, absPath) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

function isInsideRoot(rootRealPath, candidateRealPath) {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSafeDocFileName(fileName) {
  if (!fileName || fileName.startsWith('.')) {
    return false;
  }
  if (BLOCKED_FILENAME_RE.test(fileName)) {
    return false;
  }
  const ext = path.extname(fileName).toLowerCase();
  return ALLOWED_EXTENSIONS.has(ext);
}

function readUtf8Head(filePath, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return '';
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function collectCandidateFiles(repoRootReal, { maxDepth = DEFAULT_MAX_DEPTH, maxFiles = 300 } = {}) {
  const files = [];

  function walk(currentDir, depth) {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const fullPath = path.join(currentDir, entry.name);

      let realPath;
      try {
        realPath = fs.realpathSync(fullPath);
      } catch {
        continue;
      }

      if (!isInsideRoot(repoRootReal, realPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(fullPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;
      if (!isSafeDocFileName(entry.name)) continue;

      try {
        const stat = fs.statSync(realPath);
        files.push({
          absPath: realPath,
          relativePath: toPosixRelative(repoRootReal, realPath),
          sizeBytes: stat.size,
        });
      } catch {
        // skip unreadable file
      }
    }
  }

  walk(repoRootReal, 0);
  return files;
}

function scoreCandidateForSpec(candidate, spec, headingSample = '') {
  const rel = candidate.relativePath;
  const baseName = path.posix.basename(rel);
  const firstSegment = rel.split('/')[0].toLowerCase();
  let score = 0;
  const matchedBy = [];

  for (const pattern of spec.filePatterns) {
    if (pattern.test(baseName)) {
      score += 60;
      matchedBy.push('filename');
      break;
    }
    if (pattern.test(rel)) {
      score += 40;
      matchedBy.push('path');
      break;
    }
  }

  if (headingSample) {
    for (const hPattern of spec.headingPatterns) {
      if (hPattern.test(headingSample)) {
        score += 35;
        matchedBy.push('heading');
        break;
      }
    }
  }

  if (score > 0 && PREFERRED_DOC_DIRS.includes(firstSegment)) {
    score += 15;
    matchedBy.push('preferred_dir');
  }

  if (score > 0 && path.posix.extname(baseName).toLowerCase() === '.md') {
    score += 5;
  }

  return { score, matchedBy };
}

function extractFirstHeadings(absPath) {
  try {
    const sample = readUtf8Head(absPath, 1024);
    const lines = sample.split(/\r?\n/).slice(0, 12);
    return lines.filter((line) => /^\s*#{1,3}\s+/.test(line)).join(' ');
  } catch {
    return '';
  }
}

export function discoverProjectHarnessDocs(repoPath, options = {}) {
  const resolvedRoot = path.resolve(String(repoPath || ''));
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) {
    return {
      repoPath: resolvedRoot,
      exists: false,
      discovered: Object.fromEntries(HARNESS_DOC_SPECS.map((s) => [s.category, []])),
      missingCategories: HARNESS_DOC_SPECS.map((s) => s.category),
    };
  }

  const repoRootReal = fs.realpathSync(resolvedRoot);
  const candidates = collectCandidateFiles(repoRootReal, {
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxFiles: options.maxFiles ?? 300,
  });

  const headingCache = new Map();
  const discovered = {};
  const customPaths = options.customPaths && typeof options.customPaths === 'object' ? options.customPaths : {};

  for (const spec of HARNESS_DOC_SPECS) {
    const matches = [];
    const customRel = customPaths[spec.category];
    if (typeof customRel === 'string' && customRel.trim()) {
      const targetAbs = path.resolve(repoRootReal, customRel.trim());
      if (fs.existsSync(targetAbs)) {
        const realTarget = fs.realpathSync(targetAbs);
        if (isInsideRoot(repoRootReal, realTarget)) {
          const stat = fs.statSync(realTarget);
          if (stat.isFile()) {
            matches.push({
              absPath: realTarget,
              relativePath: toPosixRelative(repoRootReal, realTarget),
              sizeBytes: stat.size,
              score: 200,
              matchedBy: ['custom_path'],
            });
          }
        }
      }
    }

    for (const candidate of candidates) {
      if (matches.some((m) => m.relativePath === candidate.relativePath)) continue;
      let headingSample = headingCache.get(candidate.absPath);
      if (headingSample === undefined) {
        headingSample = extractFirstHeadings(candidate.absPath);
        headingCache.set(candidate.absPath, headingSample);
      }

      const { score, matchedBy } = scoreCandidateForSpec(candidate, spec, headingSample);
      if (score >= 35) {
        matches.push({
          ...candidate,
          score,
          matchedBy,
        });
      }
    }

    matches.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath));
    discovered[spec.category] = matches;
  }

  const missingCategories = HARNESS_DOC_SPECS.filter((s) => discovered[s.category].length === 0).map(
    (s) => s.category
  );

  return {
    repoPath: repoRootReal,
    exists: true,
    discovered,
    missingCategories,
  };
}

function splitMarkdownSections(content) {
  const lines = String(content || '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let currentHeading = '(总览)';
  let currentLines = [];

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (headingMatch) {
      if (currentLines.join('\n').trim()) {
        sections.push({
          heading: currentHeading,
          text: currentLines.join('\n').trim(),
        });
      }
      currentHeading = headingMatch[2].trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.join('\n').trim()) {
    sections.push({
      heading: currentHeading,
      text: currentLines.join('\n').trim(),
    });
  }

  return sections;
}

export function extractKeywordsFromFeedback(feedbackContext) {
  if (!feedbackContext) return [];
  const rawParts = [];
  if (typeof feedbackContext === 'string') {
    rawParts.push(feedbackContext);
  } else if (typeof feedbackContext === 'object') {
    rawParts.push(
      feedbackContext.title,
      feedbackContext.description,
      feedbackContext.module,
      feedbackContext.pageRoute,
      feedbackContext.pageName,
      feedbackContext.role,
      feedbackContext.reporter?.role,
      feedbackContext.reporter?.department,
      feedbackContext.pageContext?.module,
      feedbackContext.pageContext?.pageName,
      feedbackContext.pageContext?.route,
      feedbackContext.pageContext?.action
    );
  }

  const combined = rawParts.filter(Boolean).join(' ');
  const tokens = new Set();

  for (const match of combined.matchAll(/[a-zA-Z0-9_-]{3,40}/g)) {
    const token = match[0].toLowerCase();
    if (!['http', 'https', 'true', 'false', 'null', 'page', 'user', 'bug'].includes(token)) {
      tokens.add(token);
    }
  }

  for (const match of combined.matchAll(/[\u4e00-\u9fa5]{2,12}/g)) {
    const phrase = match[0];
    tokens.add(phrase);
    if (phrase.length > 4) {
      for (let i = 0; i <= phrase.length - 2; i += 2) {
        const sub = phrase.slice(i, i + 2);
        if (sub.length === 2) tokens.add(sub);
      }
    }
  }

  return Array.from(tokens).slice(0, 30);
}

export function extractRelevantDocExcerpt(
  content,
  { keywords = [], maxChars = DEFAULT_MAX_CHARS_PER_DOC, preferTail = false } = {}
) {
  const fullText = String(content || '').replace(/\r\n?/g, '\n').trim();
  if (!fullText) {
    return {
      excerpt: '',
      truncated: false,
      matchedHeadings: [],
      totalChars: 0,
    };
  }

  if (fullText.length <= maxChars) {
    const sections = splitMarkdownSections(fullText);
    return {
      excerpt: fullText,
      truncated: false,
      matchedHeadings: sections.map((s) => s.heading),
      totalChars: fullText.length,
    };
  }

  const sections = splitMarkdownSections(fullText);
  if (sections.length <= 1) {
    const sliced = preferTail
      ? `...(已省略前文)\n${fullText.slice(-(maxChars - 16))}`
      : `${fullText.slice(0, maxChars - 16)}\n...(已截断)`;
    return {
      excerpt: sliced,
      truncated: true,
      matchedHeadings: sections.map((s) => s.heading),
      totalChars: fullText.length,
    };
  }

  const lowerKeywords = keywords.map((k) => String(k).toLowerCase()).filter(Boolean);
  const scored = sections.map((section, idx) => {
    const hay = `${section.heading}\n${section.text}`.toLowerCase();
    let score = 0;
    for (const kw of lowerKeywords) {
      if (section.heading.toLowerCase().includes(kw)) {
        score += 12;
      } else if (hay.includes(kw)) {
        score += 4;
      }
    }
    if (idx === 0) score += 3;
    if (preferTail && idx >= Math.max(1, sections.length - 3)) {
      score += 5 + (idx - (sections.length - 3));
    }
    return { ...section, idx, score };
  });

  scored.sort((a, b) => b.score - a.score || (preferTail ? b.idx - a.idx : a.idx - b.idx));

  const picked = [];
  let usedChars = 0;
  for (const item of scored) {
    if (usedChars >= maxChars) break;
    const remaining = maxChars - usedChars;
    if (item.text.length <= remaining) {
      picked.push(item);
      usedChars += item.text.length + 2;
    } else if (remaining >= 180) {
      picked.push({
        ...item,
        text: `${item.text.slice(0, remaining - 14)}\n...(本节已截断)`,
      });
      usedChars = maxChars;
    }
  }

  picked.sort((a, b) => a.idx - b.idx);
  const excerpt = picked.map((s) => s.text).join('\n\n');

  return {
    excerpt,
    truncated: true,
    matchedHeadings: picked.map((s) => s.heading),
    totalChars: fullText.length,
  };
}

export function loadProjectHarness(repoPath, options = {}) {
  const maxCharsPerDoc =
    Number.isFinite(options.maxCharsPerDoc) && options.maxCharsPerDoc >= 300
      ? Math.floor(options.maxCharsPerDoc)
      : DEFAULT_MAX_CHARS_PER_DOC;
  const maxTotalChars =
    Number.isFinite(options.maxTotalChars) && options.maxTotalChars >= 600
      ? Math.floor(options.maxTotalChars)
      : DEFAULT_MAX_TOTAL_CHARS;

  const selectedCategories =
    Array.isArray(options.categories) && options.categories.length > 0
      ? new Set(options.categories)
      : null;

  const discovery = discoverProjectHarnessDocs(repoPath, options);
  const keywords = extractKeywordsFromFeedback(options.feedbackContext);

  const documents = [];
  const missingCategories = [];
  let totalChars = 0;

  for (const spec of HARNESS_DOC_SPECS) {
    if (selectedCategories && !selectedCategories.has(spec.category)) continue;

    const candidates = discovery.discovered[spec.category] || [];
    if (candidates.length === 0) {
      missingCategories.push({ category: spec.category, label: spec.label });
      continue;
    }

    const best = candidates[0];
    const remainingTotal = maxTotalChars - totalChars;
    if (remainingTotal < 200) {
      break;
    }

    const content = readUtf8Head(best.absPath, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    const budget = Math.min(maxCharsPerDoc, remainingTotal);
    const extracted = extractRelevantDocExcerpt(content, {
      keywords,
      maxChars: budget,
      preferTail: spec.preferTail,
    });

    documents.push({
      category: spec.category,
      label: spec.label,
      relativePath: best.relativePath,
      score: best.score,
      matchedBy: best.matchedBy,
      excerpt: extracted.excerpt,
      truncated: extracted.truncated,
      matchedHeadings: extracted.matchedHeadings,
      sourceTotalChars: extracted.totalChars,
    });

    totalChars += extracted.excerpt.length;
  }

  const promptLines = [
    '【项目规范与背景资料】',
    '分析本次反馈时，必须以以下真实项目规范为边界，严禁违背数据模型、角色权限与既有验收标准。',
  ];

  if (documents.length > 0) {
    for (const doc of documents) {
      promptLines.push('');
      promptLines.push(`### ${doc.label} (${doc.relativePath})`);
      promptLines.push(doc.excerpt);
    }
  } else {
    promptLines.push('');
    promptLines.push('未在目标仓库中探测到标准规范文档，请结合真实源码谨慎评估影响范围。');
  }

  if (missingCategories.length > 0) {
    promptLines.push('');
    promptLines.push(
      `缺失文档提醒：仓库未提供 ${missingCategories.map((m) => m.label).join('、')}，请勿凭空编造对应规则。`
    );
  }

  return {
    repoPath: discovery.repoPath,
    exists: discovery.exists,
    loadedAt: new Date().toISOString(),
    keywords,
    documents,
    missingCategories,
    totalChars,
    promptContext: promptLines.join('\n'),
  };
}
