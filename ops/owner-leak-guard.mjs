// 发给别人的产物（发布包、工作伙伴技能包、装进对方电脑的技能）里，绝不能带上打包这台电脑负责人的东西：
// 负责人的用户目录、仓库绝对路径、用户名、git 邮箱，以及负责人自己装的其他技能。
// 指纹全部在打包时从当前电脑现场读取，仓库里不硬编码任何个人信息。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 本产品自己的技能目录名，允许出现在发布包里。
export const PRODUCT_SKILL_NAMES = Object.freeze(['feishu-local-ai', 'feishu-harness-bot', 'feishu-local-harness']);

// 文档里允许出现的占位用户名。
const PLACEHOLDER_USERS = new Set([
  '<user>', '<username>', '<you>', '<name>', 'xxx', 'yourname', 'your-name', 'username', 'user', 'you', 'me',
  'public', 'default', 'all users', 'runneradmin', 'linuxbrew', 'shared', '%username%', '$user', '${user}', 'name', '用户名', '你的用户名', '你',
]);

// 飞书里能定位到具体某个人、某个群、某个应用的编号。文档里的占位写法（cli_xxxxxxxxxxxxxxxx 之类）不算。
const FEISHU_ID_PATTERNS = Object.freeze([
  { re: /\bcli_[a-z0-9]{16}\b/gi, reason: '具体的飞书应用编号' },
  { re: /\bou_[0-9a-f]{32}\b/gi, reason: '具体的飞书用户编号' },
  { re: /\bon_[0-9a-f]{32}\b/gi, reason: '具体的飞书用户编号' },
  { re: /\boc_[0-9a-f]{32}\b/gi, reason: '具体的飞书群编号' },
]);

function isPlaceholderId(id) {
  const body = id.slice(id.indexOf('_') + 1).toLowerCase();
  return new Set(body).size <= 2;
}

// 只放在本机、不进仓库的私密词表（比如自己机器人的名字），每行一个；也可以用环境变量 FEISHU_RELEASE_PRIVATE_WORDS 逗号分隔传入。
export const PRIVATE_WORDS_FILE = path.join('data', 'release-private-words.txt');

function readPrivateWords(roots) {
  const words = new Set();
  for (const raw of String(process.env.FEISHU_RELEASE_PRIVATE_WORDS || '').split(/[,\n]/)) {
    const w = raw.trim();
    if (w.length >= 2) words.add(w);
  }
  for (const root of roots) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(root, PRIVATE_WORDS_FILE), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const w = line.trim();
      if (w.length >= 2 && !w.startsWith('#')) words.add(w);
    }
  }
  return [...words];
}

const TEXT_EXT_RE = /\.(mjs|cjs|js|json|md|txt|cmd|bat|ps1|vbs|command|sh|html|css|yml|yaml|toml|ini|cfg|env|example)$/i;

function safeGit(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function listSkillNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把一个绝对路径做成大小写不敏感、正反斜杠都认的匹配式。 */
function pathPattern(p) {
  const parts = String(p || '')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(escapeRe);
  if (parts.length < 2) return null;
  return new RegExp(parts.join('[\\\\/]+'), 'i');
}

/** 已经是绝对路径（不管是 Windows 盘符写法还是 / 开头）就原样用，否则按当前目录展开。 */
function toAbsolute(p) {
  const text = String(p);
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(text) ? text : path.resolve(text);
}

/**
 * 从当前电脑现场收集负责人指纹。
 */
export function collectOwnerFingerprints({
  homeDir = os.homedir(),
  username = (() => {
    try {
      return os.userInfo().username;
    } catch {
      return '';
    }
  })(),
  projectRoot = process.cwd(),
  extraPaths = [],
  extraTokens = [],
  skillRoots = null,
  includePrivateWords = true,
} = {}) {
  const roots = new Set([toAbsolute(projectRoot)]);
  const commonDir = safeGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], projectRoot);
  if (commonDir) roots.add(path.dirname(commonDir));
  for (const p of extraPaths) if (p) roots.add(toAbsolute(p));

  const tokens = new Set();
  for (const args of [['config', 'user.email'], ['config', '--global', 'user.email']]) {
    const email = safeGit(args, projectRoot);
    if (email && email.includes('@')) tokens.add(email);
  }
  for (const t of extraTokens) if (t && String(t).length >= 4) tokens.add(String(t));
  const privateWords = includePrivateWords ? readPrivateWords([...roots]) : [];

  const dirs = skillRoots || [
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, 'Doubao', 'skills'),
  ];
  const ownerSkills = new Set();
  for (const d of dirs) for (const name of listSkillNames(d)) ownerSkills.add(name);
  for (const name of PRODUCT_SKILL_NAMES) ownerSkills.delete(name);

  return {
    pathPatterns: [homeDir, ...roots].map(pathPattern).filter(Boolean),
    username: String(username || '').trim(),
    tokens: [...tokens],
    privateWords,
    ownerSkillNames: [...ownerSkills],
  };
}

/**
 * 扫一段文本，返回命中的原因列表（不回显命中的原文，避免把个人信息打进日志）。
 */
export function scanTextForOwnerLeaks(text, fingerprints) {
  const hits = [];
  const content = String(text || '');
  for (const re of fingerprints.pathPatterns || []) {
    if (re.test(content)) hits.push('负责人电脑上的目录路径');
  }
  const user = fingerprints.username;
  if (user && !PLACEHOLDER_USERS.has(user.toLowerCase())) {
    const userRe = new RegExp(`(?:^|[\\\\/])(?:Users|home)[\\\\/]+${escapeRe(user)}(?:[\\\\/]|$|["'\\s])`, 'im');
    if (userRe.test(content)) hits.push('负责人的用户名目录');
  }
  for (const token of fingerprints.tokens || []) {
    if (content.toLowerCase().includes(token.toLowerCase())) hits.push('负责人的账号信息');
  }
  for (const word of fingerprints.privateWords || []) {
    if (content.toLowerCase().includes(String(word).toLowerCase())) hits.push('负责人私密词表里的词（比如机器人名字）');
  }
  for (const { re, reason } of FEISHU_ID_PATTERNS) {
    re.lastIndex = 0;
    let idMatch;
    while ((idMatch = re.exec(content))) {
      if (!isPlaceholderId(idMatch[0])) {
        hits.push(reason);
        break;
      }
    }
  }
  // 通用兜底：任何具体的个人用户目录（占位写法除外）。
  const genericRe = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)([^\\/\s"'`<>()]+)/gi;
  let m;
  while ((m = genericRe.exec(content))) {
    const name = m[1].replace(/[.,;:]+$/, '').toLowerCase();
    if (!PLACEHOLDER_USERS.has(name) && !name.startsWith('<') && !name.startsWith('%') && !name.startsWith('$')) {
      hits.push('具体的个人用户目录');
      break;
    }
  }
  return [...new Set(hits)];
}

/** 条目路径里出现负责人自己的其他技能目录名（位于 skill/skills 目录下）。 */
export function scanEntryPathForOwnerSkills(entryName, fingerprints) {
  const segments = String(entryName || '').split(/[\\/]+/);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (/^(skill|skills|\.skills)$/i.test(segments[i]) && (fingerprints.ownerSkillNames || []).includes(segments[i + 1])) {
      return ['负责人的其他技能目录'];
    }
  }
  return [];
}

/**
 * 校验一组即将发出去的条目；有任何命中直接抛错（打包失败）。
 * @param {Array<{ name: string, data: Buffer|string }>} entries
 */
export function assertNoOwnerLeaks(entries, fingerprints = collectOwnerFingerprints()) {
  const problems = [];
  for (const entry of entries) {
    const name = String(entry.name || '');
    const reasons = [...scanEntryPathForOwnerSkills(name, fingerprints)];
    if (TEXT_EXT_RE.test(name) || /(^|\/)[^./]+$/.test(name)) {
      const text = Buffer.isBuffer(entry.data) ? entry.data.toString('utf8') : String(entry.data ?? '');
      reasons.push(...scanTextForOwnerLeaks(text, fingerprints));
    }
    if (reasons.length > 0) problems.push(`${name}：${[...new Set(reasons)].join('、')}`);
  }
  if (problems.length > 0) {
    const err = new Error(`发出去的产物里带了打包这台电脑负责人的东西，已拦下：\n- ${problems.join('\n- ')}`);
    err.code = 'OWNER_LEAK';
    err.problems = problems;
    throw err;
  }
  return { ok: true, checked: entries.length };
}
