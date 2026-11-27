import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { discoverProjectHarnessDocs } from './project-harness-loader.mjs';

function cleanLine(value, fallback = '') {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2014\u2013]/g, ' ')
    .trim();
  return text || fallback;
}

function normalizeStringList(value, fallback = []) {
  if (Array.isArray(value)) {
    const items = value.map((item) => cleanLine(item)).filter(Boolean);
    return items.length > 0 ? items : fallback.slice();
  }
  const single = cleanLine(value);
  if (!single) return fallback.slice();
  return single
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);
}

function formatDateYmd(isoOrDate) {
  const date = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(date.getTime())) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function buildDeterministicCaseId(record) {
  const explicitBugId = cleanLine(record.bugId);
  if (explicitBugId) {
    const safeToken = explicitBugId.replace(/[^A-Za-z0-9_-]/g, '').toUpperCase();
    if (safeToken) {
      return `AC-${safeToken}`;
    }
  }
  const seed = [
    cleanLine(record.role),
    cleanLine(record.module),
    cleanLine(record.pageRoute),
    cleanLine(record.title),
    cleanLine(record.expectedAssertion),
  ].join('|');
  const hash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 8).toUpperCase();
  return `AC-${hash}`;
}

function resolveNearestExistingRealPath(targetPath) {
  let cursor = path.resolve(targetPath);
  const trailing = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const existingReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return trailing.length > 0 ? path.join(existingReal, ...trailing) : existingReal;
}

function isInsideRepoRoot(repoRoot, targetPath) {
  const rootReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const targetReal = resolveNearestExistingRealPath(targetPath);
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function normalizeFixRecord(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('修复记录必须是非空对象');
  }

  const bugId = cleanLine(raw.bugId || raw.id);
  const bitableRecordId = cleanLine(raw.bitableRecordId || raw.recordId);
  const title = cleanLine(raw.title || raw.summary, '未命名缺陷修复');
  const role = cleanLine(raw.role || raw.reporterRole || raw.reporter?.role, '普通员工');
  const moduleName = cleanLine(raw.module || raw.pageContext?.module, '未指定模块');
  const pageRoute = cleanLine(raw.pageRoute || raw.route || raw.pageContext?.route, '未提供页面路径');
  const steps = normalizeStringList(raw.actionPath || raw.steps || raw.pageContext?.action, [
    `以「${role}」身份进入页面 ${pageRoute}`,
    '执行触发问题的核心业务操作并提交',
  ]);
  const expectedAssertions = normalizeStringList(
    raw.expectedAssertion || raw.expectedAssertions || raw.expectedBehavior,
    ['页面展示、权限校验与数据结果与项目规范一致，且不再复现原缺陷']
  );
  const observedIssue = cleanLine(raw.observedIssue || raw.description, title);
  const rootCause = cleanLine(raw.rootCause || raw.plan?.rootCause, '待补充根因');
  const fixSummary = cleanLine(raw.fixSummary || raw.plan?.fixPlan, '已完成代码修复并通过验证');
  const changedFiles = normalizeStringList(raw.changedFiles || raw.files || raw.plan?.files, []);
  const branch = cleanLine(raw.branch || raw.fixBranch, '');
  const resolvedAt = cleanLine(raw.resolvedAt, new Date().toISOString());

  const rawVerify = raw.verificationResult && typeof raw.verificationResult === 'object' ? raw.verificationResult : {};
  const verificationResult = {
    passed: Boolean(rawVerify.passed),
    command: cleanLine(rawVerify.command, ''),
    summary: cleanLine(rawVerify.summary, ''),
  };

  return {
    bugId,
    bitableRecordId,
    title,
    type: cleanLine(raw.type, 'bug') === 'improvement' ? 'improvement' : 'bug',
    role,
    module: moduleName,
    pageRoute,
    steps,
    expectedAssertions,
    observedIssue,
    rootCause,
    fixSummary,
    changedFiles,
    branch,
    resolvedAt,
    verificationResult,
  };
}

export function buildRegressionCase(rawFixRecord) {
  const record = normalizeFixRecord(rawFixRecord);
  const caseId = buildDeterministicCaseId(record);
  const dateStr = formatDateYmd(record.resolvedAt);
  const anchorTag = `<!-- eval-case-id: ${caseId} -->`;

  const stepLines = record.steps.map((step, index) => `${index + 1}. ${step}`);
  const assertionLines = record.expectedAssertions.map((assertion) => `- ${assertion}`);
  const filesText = record.changedFiles.length > 0 ? record.changedFiles.join(', ') : '未记录具体文件';

  const markdownEntry = [
    anchorTag,
    `## ${caseId} ${record.title}`,
    `- 记录日期：${dateStr}`,
    `- 关联编号：${record.bugId || '无'}${record.bitableRecordId ? ` (多维表格 ${record.bitableRecordId})` : ''}`,
    `- 触发角色：${record.role}`,
    `- 所属模块与页面：${record.module} / ${record.pageRoute}`,
    `- 原缺陷现象：${record.observedIssue}`,
    `- 涉及文件：${filesText}`,
    '- 回归操作路径：',
    ...stepLines.map((line) => `  ${line}`),
    '- 期望断言：',
    ...assertionLines.map((line) => `  ${line}`),
    `<!-- /eval-case-id: ${caseId} -->`,
  ].join('\n');

  return {
    caseId,
    anchorId: caseId,
    bugId: record.bugId,
    bitableRecordId: record.bitableRecordId,
    title: record.title,
    role: record.role,
    module: record.module,
    pageRoute: record.pageRoute,
    steps: record.steps,
    expectedAssertions: record.expectedAssertions,
    changedFiles: record.changedFiles,
    markdownEntry,
  };
}

function escapeSingleQuoted(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r?\n/g, ' ');
}

export function buildMinimalTestScaffold(regressionCase, { framework = 'node:test' } = {}) {
  const slug = String(regressionCase.caseId || 'regression')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  const suggestedTestFile = `tests/regression-${slug}.test.mjs`;

  const testTitle = `${regressionCase.caseId} [${regressionCase.role}] ${regressionCase.title}`;
  const importHeader =
    framework === 'vitest'
      ? "import { describe, it, expect } from 'vitest';"
      : "import test from 'node:test';\nimport assert from 'node:assert/strict';";

  const stepComments = regressionCase.steps.map((step, i) => `  // 步骤 ${i + 1}: ${step.replace(/\r?\n/g, ' ')}`);
  const assertionComments = regressionCase.expectedAssertions.map(
    (item, i) => `  // 期望断言 ${i + 1}: ${item.replace(/\r?\n/g, ' ')}`
  );

  const testBodyLines = [
    `  const scenario = {`,
    `    caseId: '${escapeSingleQuoted(regressionCase.caseId)}',`,
    `    role: '${escapeSingleQuoted(regressionCase.role)}',`,
    `    module: '${escapeSingleQuoted(regressionCase.module)}',`,
    `    pageRoute: '${escapeSingleQuoted(regressionCase.pageRoute)}',`,
    `  };`,
    ...stepComments,
    ...assertionComments,
    `  // 请在此替换为真实的业务函数或接口调用，验证修复后的返回结果`,
    framework === 'vitest'
      ? `  expect(scenario.role).toBe('${escapeSingleQuoted(regressionCase.role)}');`
      : `  assert.equal(scenario.role, '${escapeSingleQuoted(regressionCase.role)}');`,
  ];

  const code =
    framework === 'vitest'
      ? [
          importHeader,
          '',
          `describe('${escapeSingleQuoted(regressionCase.module)} 回归验收', () => {`,
          `  it('${escapeSingleQuoted(testTitle)}', async () => {`,
          ...testBodyLines.map((line) => `  ${line}`),
          '  });',
          '});',
          '',
        ].join('\n')
      : [
          importHeader,
          '',
          `test('${escapeSingleQuoted(testTitle)}', async () => {`,
          ...testBodyLines,
          '});',
          '',
        ].join('\n');

  return {
    framework,
    suggestedTestFile,
    caseId: regressionCase.caseId,
    code,
  };
}

export function buildDevLogEntry(rawFixRecord, regressionCase) {
  const record = normalizeFixRecord(rawFixRecord);
  const dateStr = formatDateYmd(record.resolvedAt);
  const entryId = record.bugId || regressionCase.caseId;
  const anchorTag = `<!-- dev-log-id: ${entryId} -->`;
  const filesText = record.changedFiles.length > 0 ? record.changedFiles.join(', ') : '未记录';
  const verifyText = [record.verificationResult.command, record.verificationResult.summary]
    .filter(Boolean)
    .join(' | ') || '已通过验证';

  const markdownEntry = [
    anchorTag,
    `## ${dateStr} ${entryId} ${record.title}`,
    `- 多维表格记录号：${record.bitableRecordId || '无'}`,
    `- 触发角色与页面：${record.role} / ${record.module} (${record.pageRoute})`,
    `- 根因摘要：${record.rootCause}`,
    `- 修改说明：${record.fixSummary}`,
    `- 涉及文件：${filesText}`,
    `- 修复分支：${record.branch || '当前分支'}`,
    `- 验证结果：${verifyText}`,
    `- 新增验收用例：${regressionCase.caseId}`,
    `<!-- /dev-log-id: ${entryId} -->`,
  ].join('\n');

  return {
    entryId,
    anchorId: entryId,
    date: dateStr,
    markdownEntry,
  };
}

export function appendMarkdownEntryIdempotent(
  filePath,
  {
    anchorKind = 'eval-case-id',
    anchorId,
    headerTitle,
    entryMarkdown,
    repoRoot = '',
    updateIfExists = false,
  } = {}
) {
  if (!filePath) {
    throw new Error('缺少目标 Markdown 文件路径');
  }
  if (!anchorId) {
    throw new Error('缺少幂等锚点编号 anchorId');
  }

  const resolvedFile = path.resolve(filePath);
  if (repoRoot && !isInsideRepoRoot(repoRoot, resolvedFile)) {
    throw new Error(`安全拦截：拒绝写入仓库目录之外的文件 (${filePath})`);
  }

  const startMarker = `<!-- ${anchorKind}: ${anchorId} -->`;
  const endMarker = `<!-- /${anchorKind}: ${anchorId} -->`;

  const existing = fs.existsSync(resolvedFile) ? fs.readFileSync(resolvedFile, 'utf8') : '';

  if (existing.includes(startMarker)) {
    if (!updateIfExists) {
      return {
        status: 'already_exists',
        filePath: resolvedFile,
        anchorId,
        written: false,
      };
    }

    const startIdx = existing.indexOf(startMarker);
    const endIdx = existing.indexOf(endMarker, startIdx);
    if (endIdx >= 0) {
      const updatedContent =
        existing.slice(0, startIdx) +
        entryMarkdown.trim() +
        existing.slice(endIdx + endMarker.length);
      atomicWriteText(resolvedFile, `${updatedContent.trimEnd()}\n`);
      return {
        status: 'updated',
        filePath: resolvedFile,
        anchorId,
        written: true,
      };
    }
  }

  const baseDoc = existing.trim()
    ? existing.trimEnd()
    : `# ${headerTitle || '项目记录'}\n\n本文件由缺陷修复验收流程自动维护，请保留每条记录的锚点注释以防重复写入。`;

  const nextContent = `${baseDoc}\n\n${entryMarkdown.trim()}\n`;
  atomicWriteText(resolvedFile, nextContent);

  return {
    status: existing ? 'appended' : 'created',
    filePath: resolvedFile,
    anchorId,
    written: true,
  };
}

function resolveDocTargetPath(repoPath, explicitPath, discoveredCategory, defaultRelative) {
  if (explicitPath) {
    return path.isAbsolute(explicitPath) ? explicitPath : path.resolve(repoPath, explicitPath);
  }
  const discovery = discoverProjectHarnessDocs(repoPath);
  const matched = discovery.discovered?.[discoveredCategory]?.[0];
  if (matched?.absPath && path.extname(matched.absPath).toLowerCase() === '.md') {
    return matched.absPath;
  }
  return path.resolve(repoPath, defaultRelative);
}

export function crystallizeFixOutcome(rawFixRecord, options = {}) {
  const record = normalizeFixRecord(rawFixRecord);

  if (!record.verificationResult.passed) {
    return {
      ok: false,
      errorCode: 'VERIFICATION_NOT_PASSED',
      error: '修复尚未通过验证，拒绝写入验收用例与开发记录',
      regressionCase: null,
      testScaffold: null,
      devLogEntry: null,
      persistence: null,
    };
  }

  const regressionCase = buildRegressionCase(record);
  const testScaffold = buildMinimalTestScaffold(regressionCase, {
    framework: options.testFramework || 'node:test',
  });
  const devLogEntry = buildDevLogEntry(record, regressionCase);

  const shouldWrite = Boolean(options.repoPath) && options.dryRun !== true;
  if (!shouldWrite) {
    return {
      ok: true,
      regressionCase,
      testScaffold,
      devLogEntry,
      persistence: {
        written: false,
        dryRun: true,
        acceptanceFile: null,
        devLogFile: null,
      },
    };
  }

  const repoRoot = path.resolve(options.repoPath);
  const acceptancePath = resolveDocTargetPath(
    repoRoot,
    options.acceptanceDocPath,
    'acceptanceCases',
    'docs/acceptance-cases.md'
  );
  const devLogPath = resolveDocTargetPath(
    repoRoot,
    options.devLogPath,
    'devLog',
    'docs/dev-log.md'
  );

  const acceptanceResult = appendMarkdownEntryIdempotent(acceptancePath, {
    anchorKind: 'eval-case-id',
    anchorId: regressionCase.anchorId,
    headerTitle: '验收用例',
    entryMarkdown: regressionCase.markdownEntry,
    repoRoot,
    updateIfExists: Boolean(options.updateIfExists),
  });

  const devLogResult = appendMarkdownEntryIdempotent(devLogPath, {
    anchorKind: 'dev-log-id',
    anchorId: devLogEntry.anchorId,
    headerTitle: '开发记录',
    entryMarkdown: devLogEntry.markdownEntry,
    repoRoot,
    updateIfExists: Boolean(options.updateIfExists),
  });

  return {
    ok: true,
    regressionCase,
    testScaffold,
    devLogEntry,
    persistence: {
      written: acceptanceResult.written || devLogResult.written,
      dryRun: false,
      acceptanceFile: acceptanceResult,
      devLogFile: devLogResult,
    },
  };
}
