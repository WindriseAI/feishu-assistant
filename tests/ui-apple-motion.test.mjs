import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  ERROR_COPY,
  FORBIDDEN_DASH_RE,
  HARNESS_LABELS,
  JARGON_BLACKLIST,
  MODE_LABELS,
  PERMISSION_LABELS,
  STATUS_LABELS,
  TERMS,
  UI_COPY,
  fillCopy,
  findJargon,
  formatUptime,
  getHarnessLabel,
  middleTruncatePath,
  translateVerifyError,
} from '../src/harnesses/labels.mjs';
import { bootOnboardingClient } from '../src/onboarding/ui-client.mjs';
import { ACCESS_MODE_OPTIONS } from '../src/config-card.mjs';
import {
  ACCESS_OPTIONS_FOR_WEB,
  DASH_COPY,
  DOUBAO_COPY,
  HELP_COPY,
  OWNER_COPY,
  buildClientConfig,
  buildClientScript,
  buildFeishuConsoleUrl,
  escapeHtml,
  getFriendlyHarnessLabel,
  normalizeStartedAt,
  renderOnboardingPage,
  renderUptimeText,
  resolveInitialView,
  sanitizeAppIdForPrefill,
  serializeForScript,
} from '../src/onboarding/ui-page.mjs';
import { MOTION, ONBOARDING_CSS, renderOnboardingStyles } from '../src/onboarding/ui-styles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const OWNED_FILES = [
  'src/harnesses/labels.mjs',
  'src/onboarding/ui-styles.mjs',
  'src/onboarding/ui-client.mjs',
  'src/onboarding/ui-page.mjs',
  'tests/ui-apple-motion.test.mjs',
  'src/config-card.mjs',
  'src/onboarding/web-server.mjs',
];

const HARNESSES = [
  { id: 'agy', name: 'Antigravity CLI', label: 'Antigravity', installed: true, ready: true, reason: 'ok' },
  { id: 'codex', name: 'OpenAI Codex CLI', label: 'Codex', installed: true, ready: true, reason: 'ok' },
  { id: 'qwen', name: 'Qwen Code CLI', label: '通义千问', installed: true, ready: false, reason: '未登录' },
  { id: 'omp', name: 'OMP / Oh-My-Pi CLI', label: 'OMP', installed: false, ready: false, reason: '未安装' },
];

function render(overrides = {}) {
  return renderOnboardingPage({
    csrfToken: 'csrf_token_value',
    cspNonce: 'nonce123',
    initialHarnesses: HARNESSES,
    recommendedHarness: 'agy',
    ...overrides,
  });
}

function extractScript(html) {
  const match = /<script nonce="nonce123">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, '页面应含带 nonce 的脚本');
  return match[1];
}

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ');
}

function attrValues(html) {
  const values = [];
  const re = /\s(?:placeholder|title|aria-label)="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) values.push(m[1]);
  return values.join('\n');
}

/** 飞书界面上的真按钮名原样照搬（自带间隔点），渲染在 .ui-key 小标签里，不算模板拼接。 */
function stripUiKeys(markup) {
  return markup.replace(/<span class="ui-key[^"]*">[^<]*<\/span>/g, '');
}

function sliceById(html, id) {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `缺少 #${id}`);
  return html.slice(start);
}

function paneHtml(html, id, nextId) {
  const start = html.indexOf(`id="${id}"`);
  const end = nextId ? html.indexOf(`id="${nextId}"`) : html.length;
  assert.ok(start >= 0 && end > start, `无法截取 #${id}`);
  return html.slice(start, end);
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}

function mediaBlock(css, query) {
  const start = css.indexOf(`@media (${query})`);
  assert.ok(start >= 0, `缺少 @media (${query})`);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  return css.slice(start);
}

const CLIENT_SRC = bootOnboardingClient.toString();

/* -------------------------------------------------------------------------- */
/* 向后兼容签名                                                                 */
/* -------------------------------------------------------------------------- */

test('ui-page 保留全部原有导出与行为', () => {
  for (const fn of [escapeHtml, sanitizeAppIdForPrefill, getFriendlyHarnessLabel, buildFeishuConsoleUrl, renderOnboardingPage]) {
    assert.equal(typeof fn, 'function');
  }
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  assert.equal(sanitizeAppIdForPrefill('  cli_abc_123 '), 'cli_abc_123');
  assert.equal(sanitizeAppIdForPrefill('"><script>'), '');
  assert.equal(buildFeishuConsoleUrl('cli_x1'), 'https://open.feishu.cn/app/cli_x1/baseinfo');
  assert.equal(buildFeishuConsoleUrl('cli_x1', 'lark'), 'https://open.larksuite.com/app/cli_x1/baseinfo');
  assert.equal(buildFeishuConsoleUrl('bad id'), 'https://open.feishu.cn/app');
  assert.equal(getFriendlyHarnessLabel('agy'), 'Antigravity');
  assert.equal(getFriendlyHarnessLabel('AGY'), 'Antigravity');
  assert.equal(getFriendlyHarnessLabel('unknown-tool', 'Foo CLI'), 'Foo CLI');
  assert.equal(getFriendlyHarnessLabel('unknown-tool'), 'unknown-tool');
  // 不传任何参数也能渲染（旧调用方式）
  const html = renderOnboardingPage();
  assert.match(html, /^<!DOCTYPE html>/);
});

/* -------------------------------------------------------------------------- */
/* 唯一词典                                                                    */
/* -------------------------------------------------------------------------- */

test('labels.mjs 是全项目唯一模型名与状态名真源', () => {
  assert.deepEqual(
    {
      agy: HARNESS_LABELS.agy,
      'ark-coding-plan': HARNESS_LABELS['ark-coding-plan'],
      arkcli: HARNESS_LABELS.arkcli,
      qwen: HARNESS_LABELS.qwen,
      kimi: HARNESS_LABELS.kimi,
      codex: HARNESS_LABELS.codex,
      claude: HARNESS_LABELS.claude,
      gemini: HARNESS_LABELS.gemini,
      opencode: HARNESS_LABELS.opencode,
      qoder: HARNESS_LABELS.qoder,
    },
    {
      agy: 'Antigravity',
      'ark-coding-plan': '豆包编程版',
      arkcli: '豆包 (火山方舟)',
      qwen: '通义千问',
      kimi: 'Kimi',
      codex: 'Codex',
      claude: 'Claude',
      gemini: 'Gemini',
      opencode: 'OpenCode',
      qoder: 'Qoder',
    },
  );
  assert.equal(getHarnessLabel('qwen'), '通义千问');
  assert.equal(MODE_LABELS.chat, '日常聊天');
  assert.equal(MODE_LABELS.bug, '排查改码（先看方案再动手）');
  assert.equal(PERMISSION_LABELS.edits, '允许直接改文件');
  assert.equal(PERMISSION_LABELS.readonly, '只读保护（不改原文件）');
  assert.equal(STATUS_LABELS.online, '飞书助手在线');
  assert.equal(fillCopy(UI_COPY.aiDefaultLine, { name: 'Antigravity' }), '默认用电脑上的「Antigravity」回答');
});

test('全部词典文案零黑话、零长短破折号、每行最多一个间隔点', () => {
  const strings = collectStrings({ HARNESS_LABELS, MODE_LABELS, PERMISSION_LABELS, STATUS_LABELS, TERMS, UI_COPY, ERROR_COPY });
  assert.ok(strings.length > 80);
  for (const s of strings) {
    assert.equal(FORBIDDEN_DASH_RE.test(s), false, `含破折号：${s}`);
    assert.deepEqual(findJargon(s), [], `含黑话：${s}`);
    assert.ok((s.match(/·/g) || []).length <= 1, `间隔点过多：${s}`);
  }
  assert.ok(JARGON_BLACKLIST.includes('Harness'));
  assert.ok(JARGON_BLACKLIST.includes('Worktree'));
  assert.ok(JARGON_BLACKLIST.includes('凭证'));
});

test('校验错误码翻成人话并归位到对的输入框', () => {
  assert.equal(translateVerifyError('10014').field, 'appSecret');
  assert.equal(translateVerifyError(99991663).field, 'appId');
  assert.match(translateVerifyError(99991663).message, /海外 Lark/);
  assert.equal(translateVerifyError('duplicate_credentials').key, 'duplicate');
  assert.equal(translateVerifyError('rate_limited').field, '');
  assert.equal(translateVerifyError('zzz', '服务端说明').message, '服务端说明');
});

test('在线时长按分钟粒度输出，等宽数字不横跳', () => {
  assert.equal(formatUptime(0), '');
  assert.equal(formatUptime(59 * 1000), '');
  assert.equal(formatUptime(14 * 60 * 1000 + 28 * 1000), '14分钟');
  assert.equal(formatUptime(61 * 60 * 1000), '1小时1分');
  assert.equal(formatUptime(2 * 60 * 60 * 1000), '2小时');
  assert.equal(formatUptime(25 * 60 * 60 * 1000), '1天1小时');
  // 序列化后仍可独立执行（会被注入网页）
  const revived = vm.runInNewContext(`(${formatUptime.toString()})`);
  assert.equal(revived(10 * 60 * 1000), '10分钟');
});

test('超长中文目录中间省略，保留盘符头与末尾文件夹', () => {
  const longPath = ['D:', '公司核心项目备份', '2026下半年重构分支', 'packages', 'feishu-enterprise-assistant-service'].join('\\');
  const short = middleTruncatePath(longPath, 34);
  assert.ok(short.startsWith('D:\\'));
  assert.ok(short.includes('…'));
  assert.ok(short.endsWith('service'));
  assert.ok(Array.from(short).length <= 34);
  assert.equal(middleTruncatePath('D:\\a', 34), 'D:\\a');
  const revived = vm.runInNewContext(`(${middleTruncatePath.toString()})`);
  assert.equal(revived(longPath, 34), short);
});

/* -------------------------------------------------------------------------- */
/* 双视图状态机渲染                                                              */
/* -------------------------------------------------------------------------- */

test('首屏视图由状态推断：扫码 / 粘贴 / 在线 / 暂停 / 启动骨架', () => {
  assert.equal(resolveInitialView({ configured: false }), 'qr');
  assert.equal(resolveInitialView({ configured: false, prefillAppId: 'cli_abc' }), 'manual');
  assert.equal(resolveInitialView({ configured: true, serviceRunning: true }), 'running');
  assert.equal(resolveInitialView({ configured: true, serviceRunning: false }), 'paused');
  assert.equal(resolveInitialView({}), 'boot');

  const qr = render({ configured: false });
  assert.match(qr, /id="stageCard"[^>]*data-view="qr"/);
  assert.match(qr, /id="paneOnboard" class="pane pane-onboard is-active"/);
  assert.match(qr, /data-face="qr"/);
  assert.match(qr, /id="faceQr" class="face face-qr is-active"/);
  assert.match(qr, /id="faceManual" class="face face-manual" inert/);
  assert.match(qr, /id="qrBox" class="qr-box" data-qr="loading"/);
  assert.match(qr, /id="paneStatus" class="pane pane-status" aria-hidden="true" inert/);

  const manual = render({ configured: false, prefillAppId: 'cli_prefill_888' });
  assert.match(manual, /data-view="manual"/);
  assert.match(manual, /id="faceManual" class="face face-manual is-active"/);
  assert.ok(manual.includes('value="cli_prefill_888"'));

  const running = render({ configured: true, serviceRunning: true });
  assert.match(running, /data-view="running"/);
  assert.match(running, /id="paneStatus" class="pane pane-status is-active"/);
  assert.match(running, /data-state="running"/);
  assert.ok(running.includes(UI_COPY.statusOnline));

  const paused = render({ configured: true, serviceRunning: false });
  assert.match(paused, /data-state="paused"/);
  assert.match(paused, /id="resumeWrap" class="reveal is-shown"/);
  assert.ok(paused.includes(UI_COPY.resume));

  const boot = render();
  assert.match(boot, /data-view="boot"/);
  assert.match(boot, /id="paneBoot" class="pane pane-boot is-active"/);
});

test('首屏纯净：接入态不出现重启停止、目录、豆包，未安装 AI 零展示', () => {
  const html = render({ configured: false });
  const onboard = paneHtml(html, 'paneOnboard', 'paneStatus');
  for (const banned of ['重启', '停止', UI_COPY.pause, 'inputTargetRepo', 'doubaoPanel', 'optionalPanel']) {
    assert.equal(onboard.includes(banned), false, `接入面板不应出现：${banned}`);
  }
  const text = visibleText(html);
  assert.equal(text.includes('OMP'), false, '未安装的 AI 不应出现');
  assert.equal(text.includes('未安装'), false);
  assert.ok(text.includes('Antigravity'));
  assert.ok(text.includes('Codex'));
  // 已安装未登录的只在浮层底部一行提示
  assert.ok(html.includes('还有 1 个已安装的 AI 登录账号后可用：通义千问'));
  // 未安装与未登录项都不渲染成可点的按钮
  assert.equal(/data-harness-id="omp"/.test(html), false);
  assert.equal(/data-harness-id="qwen"/.test(html), false);
  assert.ok(html.includes('aria-checked="true" data-harness-id="agy"'));
});

test('本机 0 个就绪 AI：置顶温和提醒与琥珀胶囊，不出现空引号', () => {
  const html = render({ configured: false, initialHarnesses: [], recommendedHarness: '' });
  assert.match(html, /data-ai-ready="0"/);
  assert.match(html, /id="aiNoneWrap" class="reveal is-shown"/);
  assert.ok(html.includes(UI_COPY.aiNoneBanner));
  assert.ok(html.includes(UI_COPY.aiNone));
  assert.equal(visibleText(html).includes('「」'), false);
});

test('严格 CSP：任何视图零行内样式、零行内事件、样式与脚本均带 nonce', () => {
  const variants = [
    render(),
    render({ configured: false }),
    render({ configured: false, prefillAppId: 'cli_prefill_888' }),
    render({ configured: true, serviceRunning: true }),
    render({ configured: true, serviceRunning: false }),
    render({ initialHarnesses: [] }),
  ];
  for (const html of variants) {
    assert.equal(/\bstyle\s*=/i.test(html), false, '严禁 style= 属性');
    assert.equal(/<[^>]+\son[a-z]+\s*=/i.test(html.replace(/<script[\s\S]*?<\/script>/gi, '')), false, '严禁行内事件');
    assert.equal(/javascript:/i.test(html.replace(/<script[\s\S]*?<\/script>/gi, '')), false);
    assert.match(html, /<style nonce="nonce123">/);
    assert.equal((html.match(/<script\b/g) || []).length, 1, '只允许一段带 nonce 的脚本');
    assert.match(html, /<script nonce="nonce123">/);
    assert.match(html, /<meta name="csrf-token" content="csrf_token_value">/);
  }
  assert.equal(/\bstyle\s*=/i.test(CLIENT_SRC), false, '前端脚本源码也不得出现 style= 写法');
  assert.equal(/\.style\b/.test(CLIENT_SRC), false, '前端脚本不得通过 .style 改样式');
});

test('全页可见文案零黑话、零长短破折号', () => {
  for (const html of [render({ configured: false }), render({ configured: true, serviceRunning: true }), render({ configured: true })]) {
    const text = visibleText(html) + '\n' + attrValues(html);
    assert.equal(FORBIDDEN_DASH_RE.test(text), false, '页面含长短破折号');
    assert.deepEqual(findJargon(text), [], '页面含工程黑话');
    assert.ok(html.includes(`<title>${UI_COPY.pageTitle}</title>`));
  }
});

test('自有 5 个文件全文零长短破折号', () => {
  for (const rel of OWNED_FILES) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(FORBIDDEN_DASH_RE.test(src), false, `${rel} 含长短破折号`);
  }
});

test('前端脚本里写死的中文提示同样零黑话零破折号', () => {
  const literals = CLIENT_SRC.match(/'(?:[^'\\\n]|\\.)*'/g) || [];
  const cjk = literals.filter((s) => /[\u4e00-\u9fff]/.test(s));
  for (const s of cjk) {
    assert.deepEqual(findJargon(s), [], `脚本文案含黑话：${s}`);
    assert.equal(FORBIDDEN_DASH_RE.test(s), false);
  }
});

test('关键元素 id 与旧集成测试契约保持兼容', () => {
  const html = render({ prefillAppId: 'cli_prefill_888' });
  for (const id of [
    'inputAppId',
    'inputAppSecret',
    'feishuConsoleLink',
    'feishuTemplateLink',
    'optionalPanel',
    'doubaoPanel',
    'credentialsForm',
    'btnSaveAndStart',
    'qrSvgBox',
    'qrStatusText',
    'qrBrowserBtn',
    'harnessChips',
    'btnRefreshState',
    'btnTunnelStart',
    'btnTunnelStop',
    'btnCopyMcpToken',
    'btnCopyTunnelUrl',
    'tunnelUrlText',
    'btnDownloadZip',
    'inputTargetRepo',
    'inputAutostart',
    'btnSaveOptional',
    'btnStop',
    'btnRestart',
    'globalBanner',
    'credBanner',
    'doubaoBanner',
    'optionalBanner',
  ]) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `#${id} 应唯一存在`);
  }
  assert.ok(html.includes('https://open.feishu.cn/app/cli_prefill_888/baseinfo'));
  assert.ok(html.includes('https://open.feishu.cn/page/launcher?from=backend_oneclick'));
  assert.ok(html.indexOf('name="domain"') < html.indexOf('id="optionalPanel"'));
  assert.ok(html.includes('name="appId"'));
  assert.ok(html.includes('name="appSecret"'));
  assert.ok(html.includes('href="/api/doubao/skill.zip"'));
  // 定稿文案
  assert.ok(html.includes(UI_COPY.manualTemplateBtn));
  assert.ok(html.includes(UI_COPY.doubaoTitle));
  assert.ok(html.includes(UI_COPY.moreTitle));
  assert.ok(html.includes(UI_COPY.submit));
  assert.ok(html.includes(UI_COPY.qrToManualBtn));
});

test('XSS：预填与模型名一律转义，注入脚本的数据无法提前闭合标签', () => {
  const html = render({
    prefillAppId: '"><script>alert(1)</script>',
    initialHarnesses: [{ id: 'evil', label: '<img src=x onerror=alert(1)>', installed: true, ready: true }],
    recommendedHarness: 'evil',
  });
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<img src=x'), false);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.equal(serializeForScript({ a: '</script><b>' }).includes('</script>'), false);
  assert.equal(serializeForScript({ a: '\u2028' }).includes('\u2028'), false);
});

/* -------------------------------------------------------------------------- */
/* 前端脚本完整性                                                               */
/* -------------------------------------------------------------------------- */

test('ui-client 是真实函数，序列化注入后语法完整且自包含', () => {
  assert.equal(typeof bootOnboardingClient, 'function');
  assert.ok(CLIENT_SRC.startsWith('function bootOnboardingClient('));
  assert.doesNotThrow(() => new vm.Script(`(${CLIENT_SRC})`));
  const script = buildClientScript({ copy: UI_COPY, motion: MOTION, prefillAppId: '' });
  assert.doesNotThrow(() => new vm.Script(script));
  assert.equal(/<\/script/i.test(script), false);
  assert.equal(/\bimport\s*\(|\bimport\s+[\w{*]/.test(CLIENT_SRC), false, '前端函数不得依赖 import');
  const pageScript = extractScript(render({ configured: false }));
  assert.doesNotThrow(() => new vm.Script(pageScript));
  assert.ok(pageScript.includes('"qrTitle"'), '文案以数据形式注入');
});

test('ui-client 在无 DOM 卡片时安全退出，不抛错', () => {
  const noop = () => {};
  const fakeDoc = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    documentElement: { classList: { add: noop, remove: noop } },
    addEventListener: noop,
    title: '',
  };
  const fakeWin = {
    location: { search: '' },
    history: { replaceState: noop },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (fn) => fn(),
    CSSStartingStyleRule: function CSSStartingStyleRule() {},
  };
  const context = vm.createContext({ document: fakeDoc, window: fakeWin });
  const fn = vm.runInContext(`(${CLIENT_SRC})`, context);
  assert.doesNotThrow(() => fn({ copy: UI_COPY, motion: MOTION }, formatUptime, middleTruncatePath));
});

test('前端行为钩子：零夺焦、可见性暂停、按 Key 增量、粘贴净化、防串号', () => {
  // 按 Key 增量打补丁，不再 innerHTML 清空重建
  assert.ok(CLIENT_SRC.includes('data-harness-id'));
  assert.equal(/innerHTML\s*=/.test(CLIENT_SRC), false);
  // 输入中不覆盖、10 秒宽限
  assert.ok(CLIENT_SRC.includes('TYPING_GRACE_MS = 10000'));
  assert.ok(CLIENT_SRC.includes('userIsTyping()'));
  assert.ok(CLIENT_SRC.includes('S.dirty'));
  // 页面隐藏暂停轮询
  assert.ok(CLIENT_SRC.includes("'visibilitychange'"));
  assert.ok(CLIENT_SRC.includes('doc.hidden'));
  // 二维码过期停泊，不自动无限重拉
  assert.ok(CLIENT_SRC.includes("setQrState('expired'"));
  // 已配置不自动拉码，手动成功作废扫码会话
  assert.ok(/function onConnected[\s\S]*?abandonQr\(\)/.test(CLIENT_SRC));
  // 粘贴净化与纠偏
  assert.ok(CLIENT_SRC.includes("addEventListener('paste'"));
  assert.ok(CLIENT_SRC.includes('cleanToken'));
  assert.ok(CLIENT_SRC.includes('isAppIdLike'));
  // 焦点从不滚屏
  assert.ok(CLIENT_SRC.includes('preventScroll: true'));
  // 不使用原生弹窗
  assert.equal(/\b(alert|confirm|prompt)\s*\(/.test(CLIENT_SRC), false);
});

/* -------------------------------------------------------------------------- */
/* 14 项状态跃迁动效钩子                                                         */
/* -------------------------------------------------------------------------- */

test('统一 Token：曲线、时长、浅深色材质与圆角', () => {
  const css = renderOnboardingStyles();
  assert.equal(css, ONBOARDING_CSS);
  for (const token of [
    '--ease-out-quart: cubic-bezier(0.23, 1, 0.32, 1)',
    '--ease-in-out-quart: cubic-bezier(0.77, 0, 0.175, 1)',
    '--ease-apple-sheet: cubic-bezier(0.32, 0.72, 0, 1)',
    '--ease-spring-pop: cubic-bezier(0.34, 1.42, 0.64, 1)',
    '--ease-spring-pop: linear(',
    '--dur-press: 100ms',
    '--dur-quick: 160ms',
    '--dur-normal: 220ms',
    '--dur-layout: 280ms',
    '--dur-morph: 420ms',
    '--dur-pulse: 2400ms',
    '--radius-card: 18px',
    '--radius-inner: 12px',
    '--radius-control: 10px',
    '--radius-pill: 999px',
    '@supports (transition-timing-function: linear(0, 1))',
  ]) {
    assert.ok(css.includes(token), `缺少 Token：${token}`);
  }
  assert.equal(MOTION.durMorph, 420);
  assert.equal(MOTION.armMs, 3500);
  assert.equal(MOTION.copyHoldMs, 1800);
  assert.equal(/#000000\b|#000\b/i.test(css), false, '禁用纯黑');
});

test('T01 首次入场：@starting-style 显影 + 老内核类名兜底', () => {
  assert.match(ONBOARDING_CSS, /@starting-style\s*\{\s*\.stage-card\s*\{\s*opacity: 0;\s*transform: translateY\(8px\) scale\(0\.985\);/);
  assert.ok(ONBOARDING_CSS.includes('transform-origin: center top'));
  assert.ok(ONBOARDING_CSS.includes('html.js-enter .stage-card'));
  assert.ok(ONBOARDING_CSS.includes('transition: opacity 240ms var(--ease-out-quart) 40ms'), '页脚延后 40ms');
  assert.ok(CLIENT_SRC.includes('CSSStartingStyleRule'));
});

test('T02 二维码骨架微光到清晰显影，固定 176 防跳动', () => {
  assert.ok(ONBOARDING_CSS.includes('width: 176px'));
  assert.ok(ONBOARDING_CSS.includes('height: 176px'));
  assert.ok(ONBOARDING_CSS.includes('@keyframes qr-sheen'));
  assert.ok(ONBOARDING_CSS.includes('animation: qr-sheen 1400ms linear infinite'));
  assert.match(ONBOARDING_CSS, /@starting-style\s*\{\s*\.qr-svg\s*\{\s*opacity: 0;\s*transform: scale\(0\.96\);\s*filter: blur\(3px\);/);
  assert.ok(CLIENT_SRC.includes("'/api/qr/start'"));
  assert.ok(CLIENT_SRC.includes('token !== S.qr.token'), '中途切页可丢弃旧请求');
});

test('T03 扫上呼吸环与过期毛玻璃遮罩', () => {
  assert.ok(ONBOARDING_CSS.includes('.qr-box[data-qr="scanned"] .qr-svg'));
  assert.ok(ONBOARDING_CSS.includes('opacity: 0.16'));
  assert.ok(ONBOARDING_CSS.includes('@keyframes scan-ring'));
  assert.ok(ONBOARDING_CSS.includes('scale(1.14)'));
  assert.ok(ONBOARDING_CSS.includes('animation: scan-ring var(--dur-pulse)'));
  assert.ok(ONBOARDING_CSS.includes('backdrop-filter: blur(6px)'));
  assert.ok(ONBOARDING_CSS.includes('.qr-box[data-qr="expired"] .qr-overlay-expired .btn'));
  assert.ok(CLIENT_SRC.includes("'access_denied'"));
});

test('T04 接入卡原位收拢为在线状态卡：三拍编排 + WAAPI FLIP', () => {
  assert.ok(ONBOARDING_CSS.includes('.stage-card[data-morph="connect"] .pane.is-active'));
  assert.ok(ONBOARDING_CSS.includes('transition-delay: 240ms'));
  assert.ok(ONBOARDING_CSS.includes('transform: scale(0.97)'), '第 1 拍旧内容微缩退场');
  assert.ok(ONBOARDING_CSS.includes('.pane-status:not(.is-active) { transform: translateY(6px)'));
  assert.ok(CLIENT_SRC.includes("morph: 'connect'"));
  assert.ok(/el\.card\.animate\(\[\{ height: h0 \+ 'px' \}, \{ height: h1 \+ 'px' \}\]/.test(CLIENT_SRC));
  assert.ok(CLIENT_SRC.includes('MOTION.durMorph'));
  assert.ok(CLIENT_SRC.includes('MOTION.morphDelay'));
  assert.ok(CLIENT_SRC.includes("transform: 'scale(0.8)'"), '绿点一次性弹簧落位');
});

test('T05 扫码与粘贴双面切换：方向一致 + 单网格叠层', () => {
  assert.ok(ONBOARDING_CSS.includes('.face-qr { transform: translateX(-10px); }'));
  assert.ok(ONBOARDING_CSS.includes('.face-manual { transform: translateX(10px); }'));
  assert.ok(ONBOARDING_CSS.includes('grid-area: 1 / 1'));
  assert.ok(ONBOARDING_CSS.includes('opacity 160ms var(--ease-out-quart)'));
  assert.ok(ONBOARDING_CSS.includes('opacity 220ms var(--ease-out-quart)'));
  assert.ok(CLIENT_SRC.includes('MOTION.durLayout'));
  assert.ok(CLIENT_SRC.includes('focusSoft(el.inputAppId.value.trim() ? el.inputAppSecret : el.inputAppId)'), '预填时聚焦密钥框');
});

test('T06 按下微缩、悬停门禁、加载态叠层锁宽', () => {
  assert.ok(ONBOARDING_CSS.includes('transform: scale(0.98)'));
  assert.ok(ONBOARDING_CSS.includes('var(--dur-press)'));
  assert.ok(ONBOARDING_CSS.includes('@media (hover: hover) and (pointer: fine)'));
  assert.ok(ONBOARDING_CSS.includes('.btn-slot { display: inline-grid; }'));
  assert.ok(ONBOARDING_CSS.includes('.btn[aria-busy="true"] .btn-label'));
  assert.ok(ONBOARDING_CSS.includes('translateY(-5px) scale(0.95)'));
  assert.ok(ONBOARDING_CSS.includes('animation: spin 650ms linear infinite'));
  assert.ok(CLIENT_SRC.includes("setAttribute('aria-busy', 'true')"));
  // 悬停样式不得出现在门禁之外
  const outsideHover = ONBOARDING_CSS.replace(mediaBlock(ONBOARDING_CSS, 'hover: hover) and (pointer: fine'), '');
  assert.equal(/:hover/.test(outsideHover), false);
});

test('T07 复制成功勾号弹出并 1800ms 自动复原', () => {
  assert.ok(ONBOARDING_CSS.includes('.copy-btn[data-copied="true"]'));
  assert.ok(ONBOARDING_CSS.includes('rotate(-8deg)'));
  assert.ok(ONBOARDING_CSS.includes('transform 220ms var(--ease-spring-pop)'));
  assert.ok(CLIENT_SRC.includes("setAttribute('data-copied', 'true')"));
  assert.ok(CLIENT_SRC.includes('MOTION.copyHoldMs'));
  assert.ok(CLIENT_SRC.includes("transform: 'scale(0.97)'"), '1800ms 内重复复制轻闪确认');
});

test('T08 抽屉 Grid 0fr 到 1fr 非对称开合 + 浮层从触发点弹出', () => {
  assert.ok(ONBOARDING_CSS.includes('grid-template-rows: 0fr;'));
  assert.ok(ONBOARDING_CSS.includes('grid-template-rows: 1fr;'));
  assert.ok(ONBOARDING_CSS.includes('transition: grid-template-rows 260ms var(--ease-apple-sheet)'));
  assert.ok(ONBOARDING_CSS.includes('transition: grid-template-rows 180ms var(--ease-out-quart)'));
  assert.ok(ONBOARDING_CSS.includes('transform: rotate(180deg)'));
  assert.ok(ONBOARDING_CSS.includes('transform-origin: top right'));
  assert.ok(ONBOARDING_CSS.includes('transform: scale(0.95)'));
  assert.ok(CLIENT_SRC.includes("setInert(inner, !open)"), '收起态 inert 防 Tab 落入');
  const html = render({ configured: true, serviceRunning: true });
  assert.ok(html.includes('aria-controls="doubaoBody"'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.equal(/<details\b/.test(html), false, '不再使用原生 details 闪开闪关');
});

test('T09 危险操作原位二次确认，3.5 秒自动收回', () => {
  assert.ok(ONBOARDING_CSS.includes('.arm[data-armed="true"] .arm-progress'));
  // 倒计时条由 WAAPI 驱动，与自动收回计时器同一时长；重新进入待确认先丢弃旧动画、从满格起步
  assert.ok(CLIENT_SRC.includes("progress.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }]"));
  assert.ok(/function arm\(\) \{[\s\S]*?dropProgress\(\);[\s\S]*?progress\.animate/.test(CLIENT_SRC));
  // 收回时冻结在当前帧淡出，淡完释放动画
  assert.ok(/function disarm\(\) \{[\s\S]*?frozen\.pause\(\)/.test(CLIENT_SRC));
  assert.ok(CLIENT_SRC.includes('MOTION.armMs'));
  assert.ok(CLIENT_SRC.includes("evt.key !== 'Escape'"));
  const html = render({ configured: true, serviceRunning: true });
  assert.ok(html.includes(UI_COPY.pause));
  assert.ok(html.includes(UI_COPY.pauseArmed));
  assert.ok(html.includes(UI_COPY.armCancel));
  assert.ok(html.includes(UI_COPY.doubaoClose));
  assert.ok(html.includes(UI_COPY.doubaoCloseArmed));
});

test('T10 在线时长等宽数字、分钟粒度、对齐整分钟刷新、不翻牌', () => {
  assert.ok(ONBOARDING_CSS.includes('font-variant-numeric: tabular-nums'));
  assert.ok(CLIENT_SRC.includes('UPTIME_TICK_MS = 60000'));
  assert.ok(CLIENT_SRC.includes('60000 - (elapsed % 60000)'), '对齐到下一个整分钟边界');
  // 拿不到真实启动时刻就不显示，不再用浏览器本地记录猜一个
  assert.equal(CLIENT_SRC.includes('localStorage'), false);
  assert.match(render({ configured: true, serviceRunning: true }), /class="uptime-pill num"/);
});

test('T11 校验失败阻尼轻抖，输入即自愈', () => {
  assert.ok(CLIENT_SRC.includes("{ transform: 'translateX(-5px)' }"));
  assert.ok(CLIENT_SRC.includes("{ transform: 'translateX(1.5px)' }"));
  assert.ok(CLIENT_SRC.includes("duration: 280, easing: 'ease-out'"));
  assert.ok(CLIENT_SRC.includes('S.shakeAnim.cancel()'), '连点先取消上一段');
  assert.ok(/addEventListener\('input', function \(\) \{\s*markTouched\(field\);\s*clearFieldError\(field\);/.test(CLIENT_SRC));
  assert.ok(ONBOARDING_CSS.includes('.field[data-invalid="true"] .input'));
});

test('T12 全局可打断：零 transition all、仅环境循环用 keyframes、从当前高度起步', () => {
  assert.equal(/transition\s*:\s*all\b/i.test(ONBOARDING_CSS), false);
  assert.equal(/transition-property\s*:\s*all\b/i.test(ONBOARDING_CSS), false);
  const keyframes = (ONBOARDING_CSS.match(/@keyframes\s+([\w-]+)/g) || []).map((s) => s.split(/\s+/)[1]).sort();
  assert.deepEqual(keyframes, ['qr-sheen', 'scan-ring', 'spin']);
  assert.ok(/var h0 = el\.card\.getBoundingClientRect\(\)\.height;\s*cancelHeightAnim\(\);/.test(CLIENT_SRC));
  assert.equal(/pointer-events:\s*none/.test(ONBOARDING_CSS.match(/\.stage-card\s*\{[^}]*\}/)[0]), false, '外框不锁交互');
  // 只动合成友好属性：过渡列表里不出现布局属性
  const transitions = ONBOARDING_CSS.match(/transition:[^;]+;/g) || [];
  for (const t of transitions) {
    assert.equal(/\b(width|height|top|left|margin|padding)\b/.test(t), false, `不得过渡布局属性：${t}`);
  }
});

test('T13 深浅色自动跟随，二维码静区底板保持柔白', () => {
  const dark = mediaBlock(ONBOARDING_CSS, 'prefers-color-scheme: dark');
  assert.ok(dark.includes('--qr-pad: #F8FAFC'));
  assert.ok(dark.includes('--bg: #0E1014'));
  assert.ok(ONBOARDING_CSS.includes('transition: background-color 220ms ease, color 220ms ease'));
  assert.ok(ONBOARDING_CSS.includes('background-color: var(--qr-pad)'));
  const transparency = mediaBlock(ONBOARDING_CSS, 'prefers-reduced-transparency: reduce');
  assert.ok(transparency.includes('--surface-translucent: var(--surface)'));
});

test('T14 窄窗与放大：dvh 居中可退化滚动、断点堆叠、不裁顶', () => {
  assert.ok(ONBOARDING_CSS.includes('min-height: 100dvh'));
  assert.ok(ONBOARDING_CSS.includes('margin: auto'));
  assert.ok(ONBOARDING_CSS.includes('@media (max-width: 520px)'));
  assert.equal(/top:\s*50%/.test(ONBOARDING_CSS), false);
  assert.equal(/translateY\(-50%\)/.test(ONBOARDING_CSS), false);
  assert.equal(/\bheight:\s*40px/.test(ONBOARDING_CSS), false, '按钮不写死高度');
  assert.ok(ONBOARDING_CSS.includes('min-height: 2.5rem'));
  assert.ok(ONBOARDING_CSS.includes('overflow-wrap: anywhere'), '超长隧道地址可断行');
  assert.ok(ONBOARDING_CSS.includes('grid-template-columns: repeat(auto-fill, minmax(9.375rem, 1fr))'));
});

test('减少动态效果：去位移缩放模糊与高度插值，保留透明度与颜色', () => {
  const reduced = mediaBlock(ONBOARDING_CSS, 'prefers-reduced-motion: reduce');
  for (const needle of [
    '.face.is-active',
    'transform: none',
    'filter: none',
    'transition: opacity 150ms ease',
    '.qr-skel::after { animation: none; }',
    '.scan-pill::after { animation: none; display: none; }',
    '.arm-progress { display: none; }',
    'transition-duration: 0ms',
    '.fold-chevron',
    '.ai-picker',
    '@starting-style',
  ]) {
    assert.ok(reduced.includes(needle), `减少动态效果缺少：${needle}`);
  }
  assert.equal(/translate|scale\(|rotate\(/.test(reduced.replace(/transform: none/g, '')), false, '降级块内不得再引入位移');
  // JS 侧高度变形、轻抖与弹簧都尊重系统设置
  assert.ok(CLIENT_SRC.includes("matchMedia('(prefers-reduced-motion: reduce)')"));
  assert.ok(/if \(!reduced && needsHeight/.test(CLIENT_SRC));
  assert.ok(/function shake\(node\) \{\s*if \(!node \|\| prefersReduced\(\)/.test(CLIENT_SRC));
});

/* -------------------------------------------------------------------------- */
/* 精修：首屏零跳闪、FLIP 读写顺序、极端边界                                      */
/* -------------------------------------------------------------------------- */

test('SSR 首帧直出守候时长：服务端给了启动时刻就写好文案并交给前端接着走表', () => {
  const now = Date.now();
  const started = now - (14 * 60 + 28) * 1000;
  assert.equal(normalizeStartedAt(started, now), started);
  assert.equal(normalizeStartedAt(new Date(started).toISOString(), now), started);
  assert.equal(normalizeStartedAt(String(started), now), started);
  assert.equal(normalizeStartedAt('', now), 0);
  assert.equal(normalizeStartedAt('not a date', now), 0);
  assert.equal(normalizeStartedAt(now + 60 * 60 * 1000, now), 0, '未来时刻不可信');
  assert.equal(renderUptimeText(started, now), '已守候 14分钟');
  assert.equal(renderUptimeText(now - 20 * 1000, now), UI_COPY.uptimeJustNow);

  const html = render({ configured: true, serviceRunning: true, serviceStartedAt: started });
  assert.match(html, /id="paneStatus"[^>]*data-uptime="shown" data-started-at="\d+"/);
  assert.ok(html.includes('>已守候 14分钟<'));
  // 不知道启动时刻：整块隐藏，不编数字
  const unknown = render({ configured: true, serviceRunning: true });
  assert.match(unknown, /id="paneStatus"[^>]*data-uptime="none"/);
  assert.equal(/data-started-at=/.test(unknown), false);
  // 暂停态不带守候时长
  const paused = render({ configured: true, serviceRunning: false, serviceStartedAt: started });
  assert.match(paused, /data-uptime="none"/);
  // 前端读 SSR 种子，在线态启动即走表
  assert.ok(CLIENT_SRC.includes("parseStartedAt(el.paneStatus.getAttribute('data-started-at'))"));
  assert.ok(/else if \(paneOf\(S\.view\) === 'status'\) \{\s*startUptimeTicker\(\);/.test(CLIENT_SRC));
});

test('SSR 首帧直出代码目录：中间省略、完整路径进 title，不再首帧后突然撑高', () => {
  const longPath = ['D:', '公司核心项目备份', '2026下半年重构分支', 'packages', 'feishu-enterprise-assistant-service'].join('\\');
  const html = render({ configured: true, serviceRunning: true, targetRepo: longPath });
  assert.match(html, /data-has-repo="true"/);
  assert.match(html, /id="repoWrap" class="reveal is-shown"/);
  assert.ok(html.includes(`title="${escapeHtml(longPath)}"`));
  assert.ok(html.includes(`>${escapeHtml(middleTruncatePath(longPath, 34))}<`));
  const empty = render({ configured: true, serviceRunning: true });
  assert.match(empty, /id="repoWrap" class="reveal"/);
  // 目录行单行显示，前端用离屏 canvas 量字宽按真实宽度中间省略
  assert.match(ONBOARDING_CSS, /\.repo-value \{[^}]*white-space: nowrap;/);
  assert.ok(CLIENT_SRC.includes('measureText'));
  assert.ok(CLIENT_SRC.includes('ResizeObserver'));
});

test('首屏零跳闪：骨架晚 360ms 才露面，状态先到就无过渡直接落位', () => {
  assert.match(ONBOARDING_CSS, /\.skel \{[^}]*transition: opacity 200ms var\(--ease-out-quart\) 360ms;/);
  assert.match(ONBOARDING_CSS, /@starting-style \{\s*\.skel \{ opacity: 0; \}/);
  assert.ok(ONBOARDING_CSS.includes('.stage-card.is-instant .pane'));
  assert.ok(CLIENT_SRC.includes('BOOT_INSTANT_MS = 360'));
  assert.ok(/function decideView\(\) \{[\s\S]*?bootCanSettleInstantly\(\)[\s\S]*?\{ instant: instant \}/.test(CLIENT_SRC));
  // 预填直达：SSR 直出粘贴面时光标直接进密钥框
  assert.ok(
    /else if \(S\.view === 'manual'\) \{[\s\S]*?focusSoft\(el\.inputAppId && el\.inputAppId\.value\.trim\(\) \? el\.inputAppSecret : el\.inputAppId\)/.test(CLIENT_SRC),
  );
});

test('FLIP 严格读写读：先量旧高度，一次写完，再量新高度；新面板内容在量之前就落定', () => {
  const body = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function setView('), CLIENT_SRC.indexOf('function setQrState('));
  const firstRead = body.indexOf('var h0 = el.card.getBoundingClientRect().height;');
  const firstWrite = body.indexOf('closePicker(false);');
  const paneRender = body.indexOf("if (nextPane === 'status') renderStatus();");
  const secondRead = body.indexOf('var h1 = el.card.getBoundingClientRect().height;');
  assert.ok(firstRead > 0 && firstRead < firstWrite, '先读后写');
  assert.ok(firstWrite < paneRender && paneRender < secondRead, '新面板文案在量新高度之前写好，收尾不再跳');
  assert.equal((body.match(/getBoundingClientRect/g) || []).length, 2, '一次切换只读两次布局');
  // 换面板时展开块直接落到终态，避免量到半截高度
  assert.ok(ONBOARDING_CSS.includes('.stage-card.is-settling .reveal'));
  assert.ok(body.includes("el.card.classList.remove('is-settling');"));
  // 同一面板内的变化（在线与暂停互换）交给展开块自己的 Grid 过渡，不再叠加整卡高度动画
  assert.ok(body.includes('var needsHeight = structural && !instant'));
  // 动画只在播放期间存在：结束即清掉 is-morphing，不写任何行内样式
  assert.ok(body.includes("el.card.classList.remove('is-morphing');"));
  assert.equal(/fill: 'forwards'/.test(body), false, '高度动画不得用 forwards 把临时高度钉死');
});

test('WAAPI 弹簧曲线有老内核兜底，不认 linear() 的浏览器不会在切换中途抛错', () => {
  assert.ok(CLIENT_SRC.includes("win.CSS.supports('transition-timing-function', 'linear(0, 1)')"));
  assert.ok(CLIENT_SRC.includes('easing: springEasing()'));
  assert.equal(CLIENT_SRC.includes('easing: MOTION.springPopLinear'), false);
});

test('深浅色对比度：小字与实心按钮均达 WCAG AA，二维码瓷片颜色走 Token', () => {
  function lum(hex) {
    const n = hex.replace('#', '');
    const ch = [0, 2, 4]
      .map((i) => parseInt(n.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }
  function ratio(a, b) {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  }
  function token(block, name) {
    const m = new RegExp(`--${name}: (#[0-9A-Fa-f]{6})`).exec(block);
    assert.ok(m, `缺少 --${name}`);
    return m[1];
  }
  const light = ONBOARDING_CSS.slice(0, ONBOARDING_CSS.indexOf('@supports'));
  const dark = mediaBlock(ONBOARDING_CSS, 'prefers-color-scheme: dark');
  for (const [block, label] of [
    [light, '浅色'],
    [dark, '深色'],
  ]) {
    for (const bg of ['bg', 'surface', 'surface-subtle']) {
      assert.ok(ratio(token(block, 'text-muted'), token(block, bg)) >= 4.5, `${label} text-muted on ${bg}`);
      assert.ok(ratio(token(block, 'text-secondary'), token(block, bg)) >= 4.5, `${label} text-secondary on ${bg}`);
    }
    assert.ok(ratio(token(block, 'on-primary'), token(block, 'primary-solid')) >= 4.5, `${label} 主按钮`);
    assert.ok(ratio(token(block, 'on-primary'), token(block, 'success-solid')) >= 4.5, `${label} 恢复运行按钮`);
  }
  assert.ok(ratio(token(light, 'qr-accent-ink'), token(light, 'qr-accent')) >= 4.5, '扫上胶囊');
  // 二维码区不再写死颜色
  const qrRules = ONBOARDING_CSS.slice(ONBOARDING_CSS.indexOf('/* 二维码区 */'), ONBOARDING_CSS.indexOf('.qr-info {'));
  assert.equal(/#[0-9A-Fa-f]{3,6}\b|rgba?\(/.test(qrRules), false, '二维码区颜色全部走 Token');
  assert.ok(ONBOARDING_CSS.includes('box-shadow: inset 0 0 0 1px var(--qr-edge)'), '瓷片 1px 内描边');
});

test('break-ui 极端边界：320px 窄窗与 200% 放大不横向溢出、超长地址折行、按钮不被挤出', () => {
  assert.match(ONBOARDING_CSS, /html \{[^}]*overflow-x: clip;/);
  assert.match(ONBOARDING_CSS, /body \{[^}]*overflow-x: clip;/);
  assert.equal(/overflow-x:\s*hidden/.test(ONBOARDING_CSS), false);
  assert.equal(/100vw/.test(ONBOARDING_CSS), false);
  // 顶栏两个文字按钮放大后可折行，不再 nowrap 撑破卡片
  assert.equal(ONBOARDING_CSS.includes('.onboard-bar .link-btn { white-space: nowrap; }'), false);
  // 二维码瓷片极窄时随容器收缩
  assert.match(ONBOARDING_CSS, /\.qr-box \{[^}]*max-width: 100%;/);
  // 复制行：地址可折行，按钮锁死不缩，空间不够时整颗换到下一行
  assert.match(ONBOARDING_CSS, /\.copy-row \{[^}]*flex-wrap: wrap;/);
  assert.match(ONBOARDING_CSS, /\.mono \{[^}]*flex: 1 1 12rem;[^}]*overflow-wrap: anywhere;/);
  assert.ok(ONBOARDING_CSS.includes('.copy-row .btn { flex-shrink: 0; white-space: nowrap; }'));
});

test('hallmark 底线：模板与页脚零间隔点拼接、文案零内嵌箭头、全部可点元素有 focus-visible', () => {
  for (const html of [
    render({ configured: false }),
    render({ configured: false, prefillAppId: 'cli_prefill_888' }),
    render({ configured: true, serviceRunning: true }),
  ]) {
    const markup = stripUiKeys(html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, ''));
    assert.equal(markup.includes('·'), false, '模板与页脚里不再用间隔点拼接');
  }
  for (const s of collectStrings(UI_COPY)) {
    assert.equal(/[←→↗]/.test(s), false, `按钮文案不用字符箭头紧贴文字：${s}`);
  }
  assert.ok(ONBOARDING_CSS.includes('.pill-btn:focus-visible'));
  assert.ok(ONBOARDING_CSS.split('\n').find((l) => l.trim()).startsWith('/* Hallmark ·'));
});

test('终审回归：扫码作废立即停轮询、强刷与换绑透传、复制按钮加载态不叠字、改自启不强杀重启', () => {
  // P0-3: cancelled 立即 abandonQr 并退出轮询，startQr 透传 forceRefresh 与 allowReplace
  assert.match(
    CLIENT_SRC,
    /if \(status === 'cancelled'\) \{\s*abandonQr\(\);\s*setQrState\('expired'/,
    'cancelled 必须立即 abandonQr 并切 expired 退出轮询',
  );
  assert.ok(CLIENT_SRC.includes('forceRefresh: Boolean(opts.forceRefresh)'));
  assert.ok(CLIENT_SRC.includes('allowReplace: Boolean(S.rebind)'));
  assert.ok(CLIENT_SRC.includes('startQr({ forceRefresh: true })'));

  // P0-4: 复制按钮进入 aria-busy="true" 时隐藏 .copy-idle 与 .copy-done（含 reduced-motion）
  assert.match(
    ONBOARDING_CSS,
    /\.btn\[aria-busy="true"\] \.btn-label,\s*\.btn\[aria-busy="true"\] \.copy-idle,\s*\.btn\[aria-busy="true"\] \.copy-done,/,
  );
  const reducedBlock = mediaBlock(ONBOARDING_CSS, 'prefers-reduced-motion: reduce');
  assert.ok(reducedBlock.includes('.btn[aria-busy="true"] .copy-idle'));
  assert.ok(reducedBlock.includes('.btn[aria-busy="true"] .copy-done'));

  // P1-2: 保存可选设置与开机自启走 /api/settings/preferences，不再直接调 /api/service/restart 强杀
  const saveBlock = CLIENT_SRC.slice(
    CLIENT_SRC.indexOf('if (el.btnSaveOptional)'),
    CLIENT_SRC.indexOf('if (el.btnRebind)'),
  );
  assert.ok(saveBlock.includes("apiPost('/api/settings/preferences'"));
  assert.ok(saveBlock.includes('autostart: autostart'));
  assert.equal(saveBlock.includes('/api/service/restart'), false, '改开机自启绝不直接调 restart 强杀对话');
});

/* -------------------------------------------------------------------------- */
/* 负责人身份与同事使用权限                                                         */
/* -------------------------------------------------------------------------- */

test('负责人与权限文案：零黑话、零破折号、每行最多一个间隔点，三档与飞书卡一字不差', () => {
  const strings = collectStrings(OWNER_COPY);
  assert.ok(strings.length > 20);
  for (const s of strings) {
    assert.equal(FORBIDDEN_DASH_RE.test(s), false, `含破折号：${s}`);
    assert.deepEqual(findJargon(s), [], `含黑话：${s}`);
    assert.ok((s.match(/·/g) || []).length <= 1, `间隔点过多：${s}`);
    assert.equal(/[←→↗]/.test(s), false);
  }
  assert.deepEqual(
    ACCESS_OPTIONS_FOR_WEB.map((o) => [o.id, o.label, o.desc]),
    ACCESS_MODE_OPTIONS.map((o) => [o.id, o.label, o.desc]),
  );
  const cfg = buildClientConfig({});
  assert.equal(cfg.owner, OWNER_COPY, '负责人文案以数据形式交给前端');
  assert.deepEqual(cfg.accessModes, ['solo', 'group_collab', 'org_open']);
});

test('日常设置卡顶部：负责人账号在前、谁可以在飞书里用它三档单选卡紧随，默认推荐档，原生单选可用方向键', () => {
  const html = render({ configured: true, serviceRunning: true });
  const drawer = paneHtml(html, 'optionalPanel');
  const accessAt = drawer.indexOf('id="accessBlock"');
  const ownerAt = drawer.indexOf('id="ownerBlock"');
  const repoAt = drawer.indexOf('id="inputTargetRepo"');
  assert.ok(ownerAt > 0 && ownerAt < accessAt && accessAt < repoAt, '负责人账号与使用范围放在日常设置最上面');
  assert.ok(html.includes(OWNER_COPY.accessTitle));
  const drawerMarkup = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  assert.equal((drawerMarkup.match(/name="accessMode"/g) || []).length, 3);
  assert.match(html, /<input class="access-input" type="radio" name="accessMode" value="group_collab" checked>/);
  for (const opt of ACCESS_MODE_OPTIONS) {
    assert.ok(html.includes(`>${opt.label}`), `缺少档位：${opt.label}`);
    assert.ok(html.includes(opt.desc), `缺少说明：${opt.desc}`);
  }
  assert.ok(html.includes(`<span class="access-tag">${OWNER_COPY.accessRecommended}</span>`));
  assert.match(html, /<fieldset id="accessModes" class="access-cards" aria-labelledby="accessTitle">/);

  const open = render({ configured: true, serviceRunning: true, accessMode: 'org_open' });
  assert.match(open, /value="org_open" checked>/);
  assert.equal(/value="group_collab" checked/.test(open), false);
  const junk = render({ configured: true, serviceRunning: true, accessMode: '<script>' });
  assert.match(junk, /value="group_collab" checked>/, '脏值回落推荐档');

  // 已保存原位微反馈：无横幅、可读屏
  assert.match(html, /<span class="saved-tick" aria-hidden="true">/);
  assert.match(html, /id="accessLive" class="sr-only" role="status" aria-live="polite"/);
  assert.ok(ONBOARDING_CSS.includes('.access-block[data-saved="true"] .saved-tick'));
  assert.ok(ONBOARDING_CSS.includes('.access-card:has(.access-input:focus-visible)'), '焦点环');
  assert.ok(ONBOARDING_CSS.includes('.access-card:has(.access-input:checked)'));
});

test('负责人飞书账号：已绑定、待认领、配对中三种首帧直出，配对码大号等宽数字', () => {
  const bound = render({ configured: true, serviceRunning: true, ownerBound: true });
  assert.match(bound, /id="ownerBlock" class="pref-block owner-block" data-owner="bound" data-pairing="off"/);
  assert.ok(bound.includes(`>${OWNER_COPY.ownerBound}<`));
  assert.ok(bound.includes(OWNER_COPY.ownerRebind));
  assert.match(bound, /id="pairWrap" class="reveal pair-reveal" inert/);
  assert.match(bound, /id="ownerHintWrap" class="reveal"/);

  const pending = render({ configured: true, serviceRunning: true, ownerBound: false });
  assert.match(pending, /data-owner="pending"/);
  assert.ok(pending.includes(`>${OWNER_COPY.ownerPending}<`));
  assert.ok(pending.includes(OWNER_COPY.ownerPendingSub));
  assert.ok(pending.includes(OWNER_COPY.ownerClaim));
  assert.match(pending, /id="ownerHintWrap" class="reveal is-shown"/, '在线卡提醒还差一步认领');

  const expiresAt = new Date(Date.now() + 9 * 60 * 1000).toISOString();
  const pairing = render({
    configured: true,
    serviceRunning: true,
    ownerBound: true,
    ownerPendingRebind: { code: '4829', expiresAt },
  });
  assert.match(pairing, /data-pairing="on"/);
  assert.match(pairing, /id="pairWrap" class="reveal pair-reveal is-shown">/);
  assert.ok(pairing.includes('aria-label="配对码 4 8 2 9"'));
  assert.ok(
    pairing.includes(
      '<span class="pair-digit">4</span><span class="pair-digit">8</span><span class="pair-digit">2</span><span class="pair-digit">9</span>',
    ),
  );
  assert.ok(pairing.includes(OWNER_COPY.pairHint));
  assert.ok(pairing.includes(OWNER_COPY.pairCancel));
  assert.ok(pairing.includes(`data-expires-at="${expiresAt}"`));
  assert.match(pairing, /id="btnOwnerRebind"[^>]*aria-expanded="true"[^>]*tabindex="-1"/);

  // 非法配对码不渲染
  const bad = render({ configured: true, serviceRunning: true, ownerPendingRebind: { code: '<b>12', expiresAt } });
  assert.match(bad, /id="ownerBlock"[^>]*data-pairing="off"/);

  assert.match(ONBOARDING_CSS, /\.pair-digit \{[^}]*font-variant-numeric: tabular-nums;/);
  assert.ok(ONBOARDING_CSS.includes('.pair-reveal.is-shown { transition: grid-template-rows 280ms var(--ease-apple-sheet); }'));
  assert.ok(ONBOARDING_CSS.includes('.pair-reveal.is-shown .pair-digit:nth-child(4)'));

  for (const html of [bound, pending, pairing]) {
    const markup = stripUiKeys(html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, ''));
    assert.equal(markup.includes('·'), false);
    assert.equal(/\bstyle\s*=/i.test(html), false);
    const text = visibleText(html) + '\n' + attrValues(html);
    assert.equal(FORBIDDEN_DASH_RE.test(text), false);
    assert.deepEqual(findJargon(text), []);
    for (const id of ['accessBlock', 'accessModes', 'ownerBlock', 'btnOwnerRebind', 'pairWrap', 'pairCode', 'btnPairCancel', 'ownerNote']) {
      assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `#${id} 应唯一存在`);
    }
  }
});

test('首次接入只多一行柔和说明，不加任何开关', () => {
  const html = render({ configured: false });
  const onboard = paneHtml(html, 'paneOnboard', 'paneStatus');
  assert.ok(onboard.includes(OWNER_COPY.firstRunNote));
  for (const banned of ['accessMode', 'btnOwnerRebind', 'pairCode']) {
    assert.equal(onboard.includes(banned), false, `接入面板不应出现：${banned}`);
  }
});

test('前端：改档位即时保存不重启、连按只存最后一档、失败原位退回；换绑走配对码并加快轮询', () => {
  assert.ok(CLIENT_SRC.includes("apiPost('/api/settings/preferences', { accessMode: wanted })"));
  assert.ok(CLIENT_SRC.includes('ACCESS_SAVE_DEBOUNCE_MS'));
  assert.ok(/\.catch\(function \(\) \{[\s\S]{0,200}checkAccessRadio\(S\.access\.mode\)/.test(CLIENT_SRC), '失败退回原档位');
  assert.ok(CLIENT_SRC.includes("setAttribute('data-saved', 'true')"));
  assert.ok(CLIENT_SRC.includes("apiPost('/api/owner/rebind', { action: 'start' })"));
  assert.ok(CLIENT_SRC.includes("apiPost('/api/owner/rebind', { action: 'cancel' })"));
  assert.ok(CLIENT_SRC.includes('PAIR_POLL_MS = 2500'));
  assert.ok(CLIENT_SRC.includes('S.owner && S.owner.pending ? PAIR_POLL_MS : STATE_POLL_MS'));
  // 配对码消失且已绑定：提示换绑成功；过期：提示过期
  assert.ok(CLIENT_SRC.includes('OWNER_COPY.pairDone'));
  assert.ok(CLIENT_SRC.includes('OWNER_COPY.pairExpired'));
  // 收起时焦点送回入口，键盘焦点不掉进看不见的地方
  assert.ok(/el\.pairWrap\.contains\(doc\.activeElement\)\) focusSoft\(el\.btnOwnerRebind\)/.test(CLIENT_SRC));
  assert.ok(CLIENT_SRC.includes('setInert(el.pairWrap, !on)'));
  // 页面隐藏时倒计时也停
  assert.ok(/if \(doc\.hidden\) \{[\s\S]*?stopPairTicker\(\);/.test(CLIENT_SRC));
  // 依旧零行内样式
  assert.equal(/\.style\b/.test(CLIENT_SRC), false);
});

test('减少动态效果：配对码与已保存提示只留透明度，不位移不缩放；窄屏配对码缩小', () => {
  const reduced = mediaBlock(ONBOARDING_CSS, 'prefers-reduced-motion: reduce');
  for (const needle of ['.pair-digit', '.pair-card', '.saved-tick', '.access-mark .icon', '.pair-reveal.is-shown { transition-duration: 0ms; }']) {
    assert.ok(reduced.includes(needle), `减少动态效果缺少：${needle}`);
  }
  const narrow = mediaBlock(ONBOARDING_CSS, 'max-width: 520px');
  assert.ok(narrow.includes('.pair-digit'), '320px 窄屏配对码缩小不溢出');
});

/* -------------------------------------------------------------------------- */
/* 桌面工作台重设计：大屏舒展、常用设置摊开、豆包利弊先行、零命令行                 */
/* -------------------------------------------------------------------------- */

const UNREADY_HARNESSES = [
  ...HARNESSES,
  { id: 'claude', name: 'Claude Code', label: 'Claude', installed: true, ready: false, reason: '未登录' },
  { id: 'kiro', name: 'Kiro CLI', label: 'Kiro', installed: true, ready: false, reason: '版本探测失败：没有响应' },
];

test('新增文案零黑话、零破折号、零命令行，Antigravity 不翻译', () => {
  const strings = collectStrings({ DASH_COPY, DOUBAO_COPY, HELP_COPY });
  assert.ok(strings.length > 60);
  for (const s of strings) {
    assert.equal(FORBIDDEN_DASH_RE.test(s), false, `含破折号：${s}`);
    assert.deepEqual(findJargon(s), [], `含黑话：${s}`);
    assert.equal(/终端|命令行运行|login|init|CSRF|daemon|STDIO|OAuth|token/i.test(s), false, `把命令行或黑话甩给用户：${s}`);
    assert.equal(/不是[^，。]*而是/.test(s), false, `生硬句式：${s}`);
  }
  for (const html of [render({ configured: true, serviceRunning: true }), render({ configured: false })]) {
    const text = visibleText(html);
    assert.equal(text.includes('反重力'), false);
    assert.equal(/在终端运行|\bclaude login\b|arkcli init|凭证/.test(text), false);
  }
});

test('桌面工作台：外框铺到 82rem，接入页 60rem 双栏，宽屏主次两栏，窄屏回落单列', () => {
  assert.match(ONBOARDING_CSS, /\.stage \{[^}]*max-width: 82rem;/);
  assert.ok(ONBOARDING_CSS.includes('.stage[data-pane="onboard"],\n.stage[data-pane="boot"] { max-width: 60rem; }'));
  const wide = mediaBlock(ONBOARDING_CSS, 'min-width: 880px');
  assert.ok(wide.includes('.dash-cols { grid-template-columns: minmax(0, 7fr) minmax(0, 5fr);'));
  assert.ok(wide.includes('.pane-onboard {'));
  assert.ok(wide.includes('border-left: 1px solid var(--border)'), '接入卡右栏用竖线分区');
  assert.ok(mediaBlock(ONBOARDING_CSS, 'min-width: 1024px').includes('.doubao-layout'));
  // 连上之后外框退成透明，里面每块自成一张卡
  assert.ok(ONBOARDING_CSS.includes('.stage-card[data-view="running"],\n.stage-card[data-view="paused"] {'));
  const html = render({ configured: true, serviceRunning: true });
  assert.match(html, /<main id="stage" class="stage" data-ai-ready="2" data-pane="status">/);
  assert.match(render({ configured: false }), /data-pane="onboard"/);
  for (const id of ['aiPanel', 'harnessChipsMain', 'optionalPanel', 'doubaoPanel', 'dangerNote']) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `#${id} 应唯一存在`);
  }
  // 前端切换面板时同步外框宽度档位
  assert.ok(CLIENT_SRC.includes("el.stage.setAttribute('data-pane', pane)"));
});

test('常用设置全部摊开：负责人、使用范围、代码文件夹、工作方式、开机自启都在明面卡片里，不进折叠栏', () => {
  const html = render({ configured: true, serviceRunning: true, ownerBound: true });
  const settings = paneHtml(html, 'optionalPanel', 'dangerTitle');
  for (const needle of ['id="ownerBlock"', 'id="accessBlock"', 'id="inputTargetRepo"', 'name="dmMode"', 'id="inputAutostart"']) {
    assert.ok(settings.includes(needle), `日常设置缺少：${needle}`);
  }
  assert.equal(/fold-inner|fold-trigger|<details/.test(settings), false, '日常设置不得再藏进折叠栏');
  assert.ok(html.includes(UI_COPY.moreTitle));
  // 逐项自动保存：只发改动的那一项，原位亮「已保存」，失败退回
  assert.ok(CLIENT_SRC.includes("scheduleSave('dmMode', { dmMode: true }, el.modePrefRow)"));
  assert.ok(CLIENT_SRC.includes("scheduleSave('autostart', { autostart: true }, el.autostartPrefRow)"));
  assert.ok(CLIENT_SRC.includes("row.setAttribute('data-saved', 'true')"));
  assert.ok(CLIENT_SRC.includes('el.inputAutostart.checked = Boolean(S.autostartBaseline)'), '失败把开关退回原样');
  assert.ok(ONBOARDING_CSS.includes('.pref-row[data-saved="true"] .saved-tick'));
  // 开关滑块只动 transform，减少动态效果时不滑动
  assert.ok(ONBOARDING_CSS.includes('.check-row .switch-input:checked::before { transform: translateX(1.125rem); }'));
  assert.ok(mediaBlock(ONBOARDING_CSS, 'prefers-reduced-motion: reduce').includes('.check-row .switch-input::before'));
  // 低频与会打断的操作单独一张卡，仍是原位二次确认
  const danger = paneHtml(html, 'dangerTitle', 'doubaoPanel');
  for (const id of ['armPause', 'armUninstall', 'btnRebind']) assert.ok(danger.includes(`id="${id}"`));
});

test('本机 AI 清单在工作台里摊开：已就绪可一键切换，装了差登录的给「打开登录窗口」，没装的名单渐进披露', () => {
  const html = render({ configured: true, serviceRunning: true, initialHarnesses: UNREADY_HARNESSES });
  const aiCard = paneHtml(html, 'aiPanel', 'optionalPanel');
  assert.ok(aiCard.includes('id="aiHelpPanel"'), '清单住在 AI 卡片里');
  assert.ok(aiCard.includes('id="harnessChipsMain"'));
  assert.ok(aiCard.includes('aria-checked="true" data-harness-id="agy"'));
  assert.ok(aiCard.includes('data-login-id="claude"'));
  assert.equal(aiCard.includes('data-login-id="kiro"'), false, '没正常回应的不给登录按钮');
  assert.ok(aiCard.includes(HELP_COPY.unreadyLogin));
  assert.ok(aiCard.includes(HELP_COPY.unreadyBroken));
  assert.match(aiCard, /id="helpUnreadyWrap" class="reveal is-shown"/);
  assert.equal(/data-harness-id="(claude|qwen|omp)"/.test(html), false, '未就绪的不渲染成可切换的卡片');
  assert.equal(/<details|aiHelpTrigger/.test(html), false);
  // 前端：登录窗口接口、事件委托、签名与首帧一致
  assert.ok(CLIENT_SRC.includes("apiPost('/api/launch-harness-login', { harnessId: id })"));
  assert.ok(CLIENT_SRC.includes("closest('[data-login-id]')"));
  assert.ok(CLIENT_SRC.includes("sig: 'u:' + h.id + ':' + desc"));
  assert.match(html, /id="helpUnreadyList" class="help-list" data-sig="u:qwen:[^"]+\|u:claude:[^"]+\|u:kiro:[^"]+"/);
  // 没装的完整名单默认收着
  assert.match(html, /id="btnMissingAll"[^>]*aria-expanded="false"[^>]*hidden/);
  assert.match(html, /id="missingAllWrap" class="reveal" inert/);
  // 三种低频手动添加做成分段页签
  for (const tab of ['ask', 'path', 'key']) assert.ok(html.includes(`id="helpTab_${tab}"`));
  // 接入页：一个能用的都没有时清单住在卡片下方
  const none = render({ configured: false, initialHarnesses: [], recommendedHarness: '' });
  assert.match(none, /id="aiHelpWrap" class="reveal ai-help-wrap is-shown"/);
  assert.ok(paneHtml(none, 'aiHelpHome').includes('id="aiHelpPanel"'));
  assert.ok(CLIENT_SRC.includes("var target = pane === 'status' ? slot : home;"));
});

test('豆包工作：先讲清利弊再给三步，飞书真按钮渲染成按钮标签，直连地址掩码可显示可复制，请求头作为备选', () => {
  const html = render({ configured: true, serviceRunning: true });
  const card = paneHtml(html, 'doubaoPanel', 'aiHelpWrap');
  // 利弊对比在按钮之前
  const compareAt = card.indexOf(DOUBAO_COPY.defaultTitle);
  assert.ok(compareAt > 0 && compareAt < card.indexOf('id="btnTunnelStart"'));
  for (const s of [...DOUBAO_COPY.defaultPoints, ...DOUBAO_COPY.prosPoints, ...DOUBAO_COPY.consPoints, DOUBAO_COPY.defaultBadge, DOUBAO_COPY.consTitle]) {
    assert.ok(card.includes(s), `缺少利弊说明：${s}`);
  }
  assert.ok(card.includes(UI_COPY.optionalTag));
  // 精确到飞书真按钮
  for (const name of ['插件 · 技能 · 工作台', '插件 · 技能 · 伙伴', '+ 添加', '上传技能', '新建自定义连接器', '连接器', 'HTTP']) {
    assert.ok(card.includes(`>${name}</span>`), `缺少飞书按钮：${name}`);
  }
  for (const id of ['btnDownloadZip', 'btnCopyServerName', 'tunnelUrlText', 'btnRevealUrl', 'btnCopyTunnelUrl', 'headersFold', 'btnCopyAuthKey', 'btnCopyMcpToken', 'btnTunnelStop']) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `#${id} 应唯一存在`);
  }
  assert.ok(card.includes(DOUBAO_COPY.nameValue));
  assert.ok(card.includes(DOUBAO_COPY.urlTip));
  assert.ok(card.includes('>Authorization<'));
  assert.ok(card.includes(DOUBAO_COPY.headerValueMask));
  assert.match(card, /id="btnTunnelStart"[^>]*aria-controls="doubaoBody" aria-expanded="false"/);
  // 前端：优先 directMcpUrl，没有就 mcpUrl 拼「/口令」；默认遮住，显示才现取，地址一变就作废
  assert.ok(CLIENT_SRC.includes('tunnel.directMcpUrl'));
  assert.ok(CLIENT_SRC.includes("base + '/' + encodeURIComponent(token)"));
  assert.ok(CLIENT_SRC.includes("return 'Bearer ' + token;"));
  assert.ok(/if \(nextUrl !== S\.tunnelUrl \|\| nextDirect !== S\.tunnelDirect\) \{\s*\/\/[^\n]*\n\s*S\.urlRevealed = false;\s*S\.mcpToken = '';/.test(CLIENT_SRC));
  assert.equal(CLIENT_SRC.includes('localStorage'), false, '口令只留在本页内存');
  assert.ok(ONBOARDING_CSS.includes('.dash-doubao[data-tunnel="on"] .doubao-cta { display: none; }'));
});

test('豆包工作主入口是一键装进本机：零下载零填写，装好原地绿点加低调移除，远程连接器收进默认关着的高级折叠项', () => {
  const html = render({ configured: true, serviceRunning: true });
  const card = paneHtml(html, 'doubaoPanel', 'aiHelpWrap');
  const installAt = card.indexOf('id="btnLocalSkillInstall"');
  const advancedAt = card.indexOf('id="advancedFold"');
  assert.ok(installAt > 0 && installAt < advancedAt, '一键安装在前，高级折叠项在卡片最底部');
  assert.match(card, /id="doubaoPanel" class="panel dash-doubao" data-tunnel="off" data-local="off"/);
  assert.ok(card.includes(DOUBAO_COPY.localInstall));
  assert.ok(card.includes(DOUBAO_COPY.localNoFuss));
  assert.ok(card.includes(DOUBAO_COPY.advancedTrigger));
  for (const name of ['本地电脑', '手机遥控电脑', '协作智能体', '本地智能体']) assert.ok(card.includes(`>${name}</span>`), `缺少飞书按钮：${name}`);
  // 旧远程连接器完整保留在高级折叠里，默认收着
  const advanced = card.slice(advancedAt);
  for (const id of ['btnTunnelStart', 'btnDownloadZip', 'tunnelUrlText', 'btnCopyMcpToken', 'btnTunnelStop']) assert.ok(advanced.includes(`id="${id}"`));
  assert.match(advanced, /aria-controls="advancedBody">/);
  assert.match(advanced, /<div class="fold-inner" inert>/);
  // 首帧已装好：直接是绿点
  assert.match(render({ configured: true, serviceRunning: true, doubaoLocalSkill: { installed: true } }), /data-local="on"/);
  assert.ok(ONBOARDING_CSS.includes('.dash-doubao[data-local="on"] .local-install-only { display: none; }'));
  // 前端接口
  assert.ok(CLIENT_SRC.includes("apiPost('/api/doubao/local-skill', {})"));
  assert.ok(CLIENT_SRC.includes("apiDelete('/api/doubao/local-skill')"));
  assert.ok(CLIENT_SRC.includes('data.doubaoLocalSkill'));
  assert.ok(CLIENT_SRC.includes('setFold(el.advancedFold, true)'), '以前开过远程通道就把高级展开一次');
  assert.equal(DOUBAO_COPY.localInstalled.includes('·'), false, '「已装进本机豆包工作」提示不用间隔点');
});

test('UX 走查兜底：长列表自己滚动、掩码账号、绑定负责人前锁住同事私聊档、卸载断线按成功说、统一「重新扫描电脑」', () => {
  // 1. 几十款 AI 不撑出屏幕
  assert.match(ONBOARDING_CSS, /\.chip-grid \{[^}]*max-height: min\(46dvh, 17\.5rem\);[^}]*overflow-y: auto;/);
  assert.ok(ONBOARDING_CSS.includes('.chip-grid-main { max-height: min(52dvh, 21rem); }'));
  // 2. 掩码账号
  assert.ok(CLIENT_SRC.includes("maskedId: String(o.maskedId || '')"));
  assert.ok(CLIENT_SRC.includes('fill(OWNER_COPY.ownerAccount, { id: o.maskedId })'));
  // 3. 绑定负责人前锁住「同事私聊也可用」
  const unbound = render({ configured: true, serviceRunning: true, ownerBound: false });
  assert.match(unbound, /data-mode="org_open" data-locked="true"><input class="access-input" type="radio" name="accessMode" value="org_open" disabled>/);
  assert.ok(unbound.includes(OWNER_COPY.accessLocked));
  const bound = render({ configured: true, serviceRunning: true, ownerBound: true });
  assert.match(bound, /data-mode="org_open" data-locked="false"><input class="access-input" type="radio" name="accessMode" value="org_open">/);
  assert.ok(CLIENT_SRC.includes('var locked = Boolean(S.ownerKnown && S.owner && !S.owner.bound);'));
  // 4. 卸载时后台退出导致断线：按「已停止」友好呈现，并停掉轮询
  assert.ok(/if \(err && !err\.status\) \{[\s\S]{0,400}COPY\.uninstallOffline/.test(CLIENT_SRC));
  assert.ok(UI_COPY.uninstallOffline.includes('可以安全关闭本页'));
  assert.ok(CLIENT_SRC.includes('if (doc.hidden || S.serverGone) return;'));
  // 5. 统一说法
  assert.equal(UI_COPY.aiRescan, '重新扫描电脑');
  assert.equal(HELP_COPY.rescan, '重新扫描电脑');
  for (const html of [render({ configured: true, serviceRunning: true }), render({ configured: false, initialHarnesses: [] })]) {
    assert.equal(visibleText(html).includes('重新检测'), false);
  }
});
