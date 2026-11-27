/**
 * 全项目唯一的友好中文词典（单一真源）。
 *
 * 网页、飞书卡片、机器人回复与入门文档统一从这里取模型名、状态名与界面文案，
 * 同一件事处处同一个叫法。新增或改写文案时只改这里，并保持：
 *   1. 零工程黑话（见 JARGON_BLACKLIST）；
 *   2. 零长短破折号（U+2014 / U+2013）；
 *   3. 一行最多一个间隔点。
 */

export const PRODUCT_NAME = '飞书 AI 助手';

/** 本机 AI 模型的友好显示名（按注册表 id 索引）。 */
export const HARNESS_LABELS = Object.freeze({
  agy: 'Antigravity',
  'ark-coding-plan': '豆包编程版',
  'doubao-ark': '豆包编程版',
  arkcli: '豆包 (火山方舟)',
  qwen: '通义千问',
  kimi: 'Kimi',
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  qoder: 'Qoder',
  qodercli: 'Qoder',
  omp: 'OMP',
  pi: 'Pi',
  custom: '自定义 AI',
  hermes: 'Hermes',
  grok: 'Grok',
  'cursor-agent': 'Cursor',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  aider: 'Aider',
  goose: 'Goose',
  cline: 'Cline',
  roo: 'Roo Code',
  kilocode: 'Kilo Code',
  kilo: 'Kilo Code',
  openhands: 'OpenHands',
  auggie: 'Augment',
  droid: 'Factory Droid',
  amp: 'Amp',
  crush: 'Crush',
  cn: 'Continue',
  vibe: 'Mistral Vibe',
  kiro: 'Kiro',
  'kiro-cli': 'Kiro',
  junie: 'JetBrains Junie',
  jules: 'Google Jules',
  devin: 'Devin',
  rovodev: 'Rovo Dev',
  acli: 'Rovo Dev',
  autohand: 'Autohand',
  codebuff: 'Codebuff',
  letta: 'Letta',
  plandex: 'Plandex',
  openclaw: 'OpenClaw',
  codebuddy: '腾讯 CodeBuddy',
  cbc: '腾讯 CodeBuddy',
  workbuddy: '腾讯 WorkBuddy',
  iflow: '阿里心流',
  bl: '阿里云百炼',
  trae: 'Trae',
  'trae-agent': 'Trae',
  'trae-cli': 'Trae',
  zcode: '智谱 ZCode',
  glm: '智谱 GLM',
  mimo: '小米 MiMo',
  mimocode: '小米 MiMo',
  'minimax-code': 'MiniMax 编程版',
  mmx: 'MiniMax 编程版',
  mcode: 'MiniMax 编程版',
  deepseek: 'DeepSeek',
  'deepseek-cli': 'DeepSeek',
  codearts: '华为云码道',
  comate: '百度文心快码',
  comatecli: '百度文心快码',
  siliconflow: '硅基流动',
  dashscope: '通义百炼',
  moonshot: '月之暗面',
  minimax: 'MiniMax',
  hunyuan: '腾讯混元',
  stepfun: '阶跃星辰',
  openrouter: 'OpenRouter',
  ollama: 'Ollama 本地模型',
  lmstudio: 'LM Studio 本地模型',
});

/** 运行期从 custom-harnesses.json 动态注册的自定义 AI 友好名。 */
const runtimeCustomLabels = new Map();

export function registerCustomHarnessLabel(id, label) {
  const key = String(id ?? '').trim().toLowerCase();
  const cleanLabel = String(label ?? '').trim();
  if (!key || !cleanLabel) return;
  if (Object.prototype.hasOwnProperty.call(HARNESS_LABELS, key)) return;
  runtimeCustomLabels.set(key, cleanLabel);
}

export function clearCustomHarnessLabels() {
  runtimeCustomLabels.clear();
}

/** 未知 id 且没有任何名字可用时的兜底叫法。 */
export const UNKNOWN_AI_LABEL = '未命名的 AI';

/**
 * 取模型友好名。已知 id 一律返回词典名；动态注册项返回自定义名；未知 id 回退到调用方给的名字，再回退到 id 本身。
 */
export function getHarnessLabel(id, fallbackName = '') {
  const key = String(id ?? '').trim().toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(HARNESS_LABELS, key)) {
    return HARNESS_LABELS[key];
  }
  if (key && runtimeCustomLabels.has(key)) {
    return runtimeCustomLabels.get(key);
  }
  const fallback = String(fallbackName ?? '').trim();
  return fallback || key || UNKNOWN_AI_LABEL;
}

/** 会话工作方式。 */
export const MODE_LABELS = Object.freeze({
  chat: '日常聊天',
  bug: '排查改码（先看方案再动手）',
});

/** 文件修改权限。 */
export const PERMISSION_LABELS = Object.freeze({
  edits: '允许直接改文件',
  readonly: '只读保护（不改原文件）',
});

/** 跨端通用概念的唯一叫法。 */
export const TERMS = Object.freeze({
  aiModel: 'AI 模型',
  aiModelSpoken: '回答用的 AI',
  draftBranch: '独立副本（不碰原代码）',
  draftDir: '副本位置',
  changePreview: '改动预览',
  memory: '自动记住前文',
  quotaPaused: '今日次数已满，已自动暂停',
  quotaUsedUp: 'AI 额度用完了',
  doubaoChannel: '豆包连接通道',
  doubaoUrl: '服务地址',
  doubaoPassword: '连接密码',
});

/** 助手运行状态名。 */
export const STATUS_LABELS = Object.freeze({
  online: '飞书助手在线',
  paused: '飞书助手已暂停',
  checking: '正在查看助手状态…',
  notConnected: '还没连上飞书',
});

/**
 * 本地网页全部可见文案（蓝图 2.2 节定稿）。
 * `{name}`、`{t}`、`{n}`、`{names}` 为占位符，由 fillCopy 填入。
 */
export const UI_COPY = Object.freeze({
  pageTitle: PRODUCT_NAME,
  boot: '正在打开…',
  footer: '应用密钥仅保存在你自己的电脑上，绝不上传第三方服务器',

  domainToLark: '切到海外 Lark',
  domainToFeishu: '切回国内飞书',
  domainGroupLabel: '飞书版本',

  qrTitle: '把电脑里的 AI 连进飞书',
  qrSubtitle: '手机飞书扫一下码，自动建好你的专属助手并后台启动',
  qrLoading: '正在生成飞书二维码…',
  qrReady: '打开手机飞书扫一扫，或点下方按钮直接授权',
  qrStep1: '打开手机飞书「扫一扫」',
  qrStep2: '在手机上按提示确认',
  qrBrowserBtn: '直接用当前浏览器授权',
  qrScanned: '手机已扫上，请在飞书里点一下「确认」',
  qrScannedPill: '已扫上，等你确认',
  qrConfirmed: '授权成功，正在启动助手…',
  qrExpired: '二维码已过期',
  qrDenied: '你在飞书里取消了这次授权',
  qrFailed: '二维码暂时没生成出来',
  qrRefresh: '点此刷新',
  qrAlt: '飞书扫码授权二维码',
  qrUnsupportedHint:
    '当前飞书团队未开放扫码自动建机器人，先点下方按钮用官方模板 10 秒建好，再粘贴密钥即可。',
  qrToManualPrompt: '已有飞书机器人，或公司不允许扫码？',
  qrToManualBtn: '粘贴密钥连接',

  manualBack: '改用手机飞书扫码新建',
  manualTitle: '粘贴飞书机器人密钥',
  manualTemplatePrompt: '还没有飞书机器人？',
  manualTemplateBtn: '用官方模板 10 秒建一个',
  appIdLabel: '应用编号（App ID）',
  appIdPlaceholder: '以 cli_ 开头的一串字符',
  consoleBtn: '去飞书后台复制密钥',
  secretLabel: '应用密钥（App Secret）',
  secretPlaceholder: '粘贴刚复制的密钥（自动去空格）',
  secretSavedPlaceholder: '已保存在电脑本地（不更换请留空）',
  secretShow: '显示',
  secretHide: '隐藏',
  submit: '连接并启动助手',
  submitting: '正在核对密钥并启动…',
  autostartNote: '开机自动静默运行',

  aiDefaultLine: '默认用电脑上的「{name}」回答',
  aiSwitch: '换一个',
  aiChange: '更改',
  aiNone: '尚未检测到已登录的 AI',
  aiNoneBanner:
    '电脑上还没登录可用的 AI 编程命令行工具或接口密钥（如 Antigravity、Claude Code、Codex、豆包编程版、通义千问命令行、Kimi 命令行，也可直接在下方点「手动添加」填入 DeepSeek 等接口密钥），配好后再点右侧「重新扫描电脑」。',
  aiRescan: '重新扫描电脑',
  aiRescanning: '正在扫描…',
  aiPickerTitle: '电脑上可直接用的 AI',
  aiPickerFoot: '支持自动识别豆包、千问、Kimi、Claude、Codex 等，在电脑登录后自动出现',
  aiNotLoggedIn: '还有 {n} 个已安装的 AI 登录账号后可用：{names}',
  aiCurrentTag: '正在用',
  aiSavedRestarted: '已换成「{name}」，助手已重新启动好',
  aiSaved: '已换成「{name}」，新对话立即使用',
  aiSaveFailed: '没换成功，稍后再点一次试试',

  statusOnline: STATUS_LABELS.online,
  statusPaused: STATUS_LABELS.paused,
  statusChecking: STATUS_LABELS.checking,
  uptime: '已守候 {t}',
  uptimeJustNow: '刚刚连上',
  onlineGuide: '现在可以关掉这个网页了。打开飞书搜刚建好的机器人，直接打字就能聊；发「设置」随时换 AI。',
  pausedGuide: '暂停期间飞书里发消息不会有回应，点下面按钮马上恢复。',
  currentAi: '当前回答 AI',
  commandsLabel: '飞书里的小口令',
  commandsValue: '发「设置」随时换 AI 或改代码目录',
  resume: '恢复运行',
  resuming: '正在恢复…',
  resumeFailed: '没能恢复运行，稍后再点一次试试',
  stateLoadFailed: '暂时读不到助手状态，稍后会自动再试',

  pause: '暂停助手',
  pauseArmed: '再点确认暂停',
  pausing: '正在暂停…',
  pauseFailed: '没能暂停，稍后再试一次',
  uninstall: '停止并卸载后台自启',
  uninstallArmed: '再点确认卸载',
  uninstalling: '正在卸载…',
  uninstalled: '已停止后台服务并清理开机自启，现在可以放心移动或删除文件夹',
  uninstallFailed: '卸载未完成，请稍后再试一次',
  uninstallOffline: '已停止后台服务，现在可以安全关闭本页',
  manualCheckTitle: '手动建的应用若在飞书没回应，点这里核对 2 步',
  manualCheckBody: '1. 在飞书开放平台的「事件与回调」选择「使用长连接接收事件」并保存；2. 在「版本管理与发布」点击发布最新版本即可生效。',
  armCancel: '算了',

  doubaoTitle: '连进飞书「豆包工作」',
  optionalTag: '可选',
  doubaoIntro: '日常在飞书里直接找机器人私聊或群聊最快最稳，回答实时跳字、点卡片秒换 AI；只有想把飞书云文档、表格、会议纪要和这台电脑里的代码与 AI 串起来一起干活时，才用得上豆包工作。',
  doubaoPrepare: '我要开，一键准备连接信息',
  doubaoPreparing: '正在准备连接信息…',
  doubaoStep1: '下载并上传技能包',
  doubaoDownload: '下载技能压缩包 (.zip)',
  doubaoStep2: '新建连接器，只填一个地址',
  doubaoStep3: '回豆包开始用',
  doubaoPasswordMask: '••••••••••••••••',
  copy: '复制',
  copyPassword: '复制密码',
  copied: '已复制',
  copyManual: '浏览器没允许自动复制，请手动选中复制：',
  doubaoClose: '关闭连接通道',
  doubaoCloseArmed: '再点确认关闭',
  doubaoClosing: '正在关闭…',
  doubaoClosed: '连接通道已关闭，需要时再点一次就能重新打开。',
  doubaoNoTool:
    '电脑里还少一个免费连接小工具（cloudflared）。直接对你电脑里的 AI 说一句「帮我安装 cloudflared」，装好回来再点一次就行。',
  doubaoFailed: '豆包连接通道没打开，稍后再点一次试试。',

  moreTitle: '日常设置',
  moreSub: '改完自动保存，新对话立即生效',
  repoLabel: '默认改代码的文件夹（纯聊天不用填）',
  repoShort: '代码目录',
  repoPlaceholder: '例如 D:\\我的项目（填好后可在飞书让它查代码问题）',
  modeLabel: '私聊时的工作方式',
  autostartLabel: '开机自动在后台静默运行',
  moreSave: '保存',
  moreSaving: '正在保存',
  moreSaved: '已保存，新对话立即使用新设置',
  moreSaveFailed: '没保存成功，稍后再试一次',
  rebind: '更换绑定的飞书机器人',
  rebindBack: '返回运行状态',

  autoFixedSwap: '应用编号已帮你放回第一格',
  autoFixedSplit: '已帮你把编号和密钥分别填好',
});

/** 校验与报错的友好说法（按字段归位，便于前端把红框打在对的格子上）。 */
export const ERROR_COPY = Object.freeze({
  missingAppId: { field: 'appId', message: '先粘贴以 cli_ 开头的应用编号。' },
  missingSecret: { field: 'appSecret', message: '再粘贴应用密钥就好。' },
  duplicate: {
    field: 'appSecret',
    message: '两格贴成了同一串内容。第一格填 cli_ 开头的应用编号，第二格填应用密钥。',
  },
  appIdFormat: { field: 'appId', message: '应用编号格式不对，要以 cli_ 开头并完整复制。' },
  notFound: {
    field: 'appId',
    message: '没找到这个机器人。请核对应用编号是否完整；如果你用的是海外版 Lark，点右上角切换到「海外 Lark」再试。',
  },
  secretWrong: { field: 'appSecret', message: '密钥对不上。回飞书后台重新复制一次应用密钥再粘贴。' },
  appDisabled: { field: '', message: '这个机器人还没启用。去飞书后台打开机器人能力并发布后再试。' },
  botNotEnabled: { field: 'appId', message: '密钥核对通过，但这个飞书应用还没开启机器人能力，请去飞书后台开启机器人并发布后再试。' },
  rateLimited: { field: '', message: '点得太快了，等几秒再试一次。' },
  network: { field: '', message: '网络没连上飞书，检查一下网络再试一次。' },
  busy: { field: '', message: '飞书那边有点忙，稍后再试一次。' },
});

const VERIFY_CODE_TO_ERROR = Object.freeze({
  missing_app_id: 'missingAppId',
  missing_app_secret: 'missingSecret',
  duplicate_credentials: 'duplicate',
  invalid_whitespace: 'secretWrong',
  10003: 'appIdFormat',
  10012: 'appDisabled',
  10014: 'secretWrong',
  20001: 'secretWrong',
  99991400: 'rateLimited',
  99991401: 'appDisabled',
  99991429: 'rateLimited',
  99991663: 'notFound',
  99991664: 'secretWrong',
  99991668: 'notFound',
  99991672: 'appDisabled',
  bot_not_enabled: 'botNotEnabled',
  rate_limited: 'rateLimited',
  network_timeout: 'network',
  network_error: 'network',
  fetch_unavailable: 'network',
  http_401: 'secretWrong',
  http_403: 'secretWrong',
  http_500: 'busy',
  http_502: 'busy',
  http_503: 'busy',
});

/**
 * 把校验接口返回的错误码翻译成人话，并告诉前端该把红框打在哪一格。
 * 未知错误码回退到服务端给的中文说明。
 */
export function translateVerifyError(code, fallbackMessage = '') {
  const key = VERIFY_CODE_TO_ERROR[String(code ?? '').trim()];
  if (key && ERROR_COPY[key]) {
    return { key, field: ERROR_COPY[key].field, message: ERROR_COPY[key].message };
  }
  const fallback = String(fallbackMessage || '').trim();
  return { key: '', field: '', message: fallback || '没连上，请核对应用编号和密钥后再试一次。' };
}

/** 映射表的纯数据版本，便于注入网页脚本。 */
export const VERIFY_ERROR_MAP = VERIFY_CODE_TO_ERROR;

/**
 * 在线守候时长（分钟粒度，避免高频跳字）。
 * 本函数会被序列化注入网页脚本，必须保持自包含，不得引用外部变量。
 */
export function formatUptime(ms) {
  const totalMin = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
  if (totalMin < 1) return '';
  if (totalMin < 60) return totalMin + '分钟';
  const totalHour = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (totalHour < 24) return totalHour + '小时' + (min ? min + '分' : '');
  const day = Math.floor(totalHour / 24);
  const hour = totalHour % 24;
  return day + '天' + (hour ? hour + '小时' : '');
}

/**
 * 长路径中间省略，保留盘符头与末尾文件夹名。
 * 本函数会被序列化注入网页脚本，必须保持自包含，不得引用外部变量。
 */
export function middleTruncatePath(input, maxChars) {
  const text = String(input == null ? '' : input);
  const limit = Math.max(12, Number(maxChars) || 36);
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const sepIndex = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  const tail = sepIndex >= 0 ? Array.from(text.slice(sepIndex)) : chars.slice(-Math.floor(limit / 2));
  const keepTail = tail.length > limit - 6 ? tail.slice(-(limit - 6)) : tail;
  const headLen = Math.max(3, limit - keepTail.length - 1);
  return chars.slice(0, headLen).join('') + '…' + keepTail.join('');
}

/** 用 {key} 占位符填文案。 */
export function fillCopy(template, vars = {}) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

/** 用户可见文本中禁止出现的工程黑话与空话。 */
export const JARGON_BLACKLIST = Object.freeze([
  'Harness',
  'Worktree',
  'Daemon',
  'Bitable',
  '熔断',
  '账本',
  '--mode',
  'accept-edits',
  '配置中心',
  '对话引擎',
  '引擎',
  '凭证',
  '只读分析',
  '赋能',
  '抓手',
  '闭环',
  '颗粒度',
  '方式一',
  '方式二',
]);

/** 长短破折号（U+2014 / U+2013），全项目文案禁用。 */
export const FORBIDDEN_DASH_RE = /[\u2013\u2014]/;

/** 返回文本里命中的黑话词（大小写不敏感）。 */
export function findJargon(text) {
  const haystack = String(text ?? '').toLowerCase();
  return JARGON_BLACKLIST.filter((word) => haystack.includes(word.toLowerCase()));
}
