import {
  ERROR_COPY,
  fillCopy,
  formatUptime,
  getHarnessLabel,
  middleTruncatePath,
  MODE_LABELS,
  UI_COPY,
  VERIFY_ERROR_MAP,
} from '../harnesses/labels.mjs';
import { ACCESS_MODE_OPTIONS, DEFAULT_ACCESS_MODE, normalizeAccessMode } from '../auth/access-modes.mjs';
import { HARNESS_CATALOG } from '../harnesses/catalog.mjs';
import { bootOnboardingClient } from './ui-client.mjs';
import { MOTION, renderOnboardingStyles } from './ui-styles.mjs';

/**
 * 本地接入页的 HTML 骨架。
 *
 * 只负责把双视图（首次接入 / 日常状态卡）的静态结构拼出来：
 * 样式来自 ui-styles.mjs，交互来自 ui-client.mjs，文案来自 labels.mjs。
 * 页面里不出现任何行内样式属性，全部显隐由 class 与 data-* 驱动，以通过严格 CSP。
 */

const COPY = UI_COPY;

/**
 * 负责人身份与同事使用权限的网页文案。三档名字与说明直接取自飞书设置卡，两端一字不差。
 * 模板里不出现间隔点；需要拼接的说明由前端运行时写入。
 */
export const OWNER_COPY = Object.freeze({
  accessTitle: '谁可以在飞书里用它',
  accessRecommended: '推荐',
  accessSaved: '已保存',
  accessSaveFailed: '没保存成功，已恢复原来的选择，请再点一次',
  accessLocked: '先去飞书私聊机器人发第一句话完成绑定后再开放',
  ownerTitle: '负责人飞书账号',
  ownerBound: '已自动绑定你的飞书账号',
  ownerAccount: '账号 {id}',
  ownerPending: '待认领',
  ownerPendingSub: '去飞书给机器人发第一句私聊即自动绑为你',
  ownerRebind: '更换负责人账号',
  ownerClaim: '用配对码认领',
  ownerRebindBusy: '正在生成',
  pairLabel: '配对码',
  pairAria: '配对码 {code}',
  pairHint: '用新的飞书账号私聊机器人发送这 4 位数字，10 分钟内有效',
  pairClaimHint: '用你的飞书账号私聊机器人发送这 4 位数字，10 分钟内有效',
  pairLeft: '还剩 {n} 分钟',
  pairLeftUnderMinute: '不到 1 分钟',
  pairCancel: '取消换绑',
  pairStartFailed: '配对码没生成成功，请再点一次',
  pairCancelFailed: '取消没成功，这个配对码 10 分钟后也会自动作废',
  pairDone: '已换绑为新的负责人账号',
  pairClaimed: '已认领为你的飞书账号',
  pairExpired: '配对码已过期，需要时再点一次',
  firstRunNote: '连上后你在飞书私聊发第一句话会自动认你为负责人，默认允许群里同事艾特提问',
  statusOwnerHint: '还差一步：去飞书私聊机器人发第一句话，就会自动认你为负责人',
  boundVia: Object.freeze({
    first_dm: '首条私聊自动认领',
    qr: '扫码建机器人时认领',
    qr_register: '扫码建机器人时认领',
    pairing: '用配对码换绑',
    rebind_code: '用配对码换绑',
    manual: '在电脑控制页认领',
    env_seed: '配置文件预设',
  }),
  boundAt: '{date} {via}',
});

/** 三档选项：名字与说明来自飞书设置卡这一个真源。 */
export const ACCESS_OPTIONS_FOR_WEB = Object.freeze(
  ACCESS_MODE_OPTIONS.map((opt) => Object.freeze({ id: opt.id, label: opt.label, desc: opt.desc })),
);

/**
 * 「本机 AI 工具」区的文案。常用清单（找到的程序、装了还差登录的）直接摊开，
 * 只有「问问 AI / 填程序位置 / 用接口密钥」三种低频手动添加放进分段页签。
 * 动态行由前端用 textContent 写入，这里只放模板。
 */
export const HELP_COPY = Object.freeze({
  pickerLink: '没看到你装的 AI？',
  bannerLink: '查找原因或手动添加',
  manualTitle: '还是没找到？手动添加',
  tabsLabel: '手动添加 AI 的三种办法',
  tabAsk: '问问 AI',
  tabPath: '填程序位置',
  tabKey: '用接口密钥',

  foundTitle: '在别的位置找到了，点一下就能用',
  foundRow: '{name}，在 {path}',
  foundBind: '一键启用',
  foundBinding: '正在启用',
  unreadyTitle: '已装好，还差登录一步',
  unreadyLogin: '已装好，点右侧按钮登录一次账号就能用',
  unreadyManual: '已装好，打开这个 AI 工具完成一次登录就能用',
  unreadyBroken: '找到了程序，但它没正常回应，试试更新到新版本',
  unreadyGeneric: '已装好，点右侧按钮登录一次账号就能用',
  loginBtn: '打开登录窗口',
  loginBusy: '正在打开',
  loginOpened: '{name} 的登录窗口已经打开，在里面登好账号后点「重新扫描电脑」就行',
  loginFailed: '这次没能自动打开 {name} 的登录窗口，稍后再点一次试试',
  missingLine: '电脑上没找到：{names}',
  missingMore: '{names} 等 {n} 个',
  missingAll: '看全部没装的',
  missingAllHide: '收起名单',
  allReady: '电脑上找到的 AI 都已经能用了',
  rescan: '重新扫描电脑',
  rescanning: '正在扫描',
  askLabel: '问问 AI 为什么检测不到',
  askPlaceholder: '比如 pi、omp 或 Cursor',
  askBtn: '问一下',
  askBusy: '正在问',
  askEmpty: '先写上那个 AI 的名字',
  askFailed: '这次没问到，稍后再试，或者到「填程序位置」直接贴上它的位置',

  pathIntro: '装在别的位置也没关系，贴上程序的完整位置，马上检测能不能用。',
  pathLabel: '程序位置',
  pathPlaceholderWin: 'D:\tools\omp.exe',
  pathPlaceholderMac: '/usr/local/bin/omp',
  pathBtn: '检测并启用',
  pathBusy: '正在检测',
  pathEmpty: '先贴上程序位置',
  dirLabel: '补充查找的文件夹',
  dirPlaceholderWin: 'D:\tools\bin',
  dirPlaceholderMac: '/opt/tools/bin',
  dirBtn: '加入并重新扫描',
  dirBusy: '正在扫描',
  dirEmpty: '先贴上文件夹位置',
  dirAdded: '已加入，重新扫描好了',
  boundTitle: '你手动添加的',
  bindOk: '{name} 已经可以用了',
  bindPending: '已记下这个位置，但它还没准备好：{msg}',
  bindFailed: '没检测成功，确认位置写对了再试一次',

  keyIntro: '没装命令行 AI 也能用：选一家，贴上接口密钥就行。',
  presetLegend: '选一家',
  autoFilled: '地址和推荐模型已经自动填好',
  editEndpoint: '修改',
  baseLabel: '接口地址',
  basePlaceholder: 'https://… 或本机 http://127.0.0.1:11434/v1',
  modelLabel: '模型',
  modelPlaceholder: '比如 deepseek-chat',
  keyLabel: '接口密钥',
  keyPlaceholder: '粘贴密钥，只保存在这台电脑上',
  keyShow: '显示',
  keyHide: '隐藏',
  verifyBtn: '验证并添加',
  verifyBusy: '正在验证',
  keyEmpty: '先粘贴接口密钥',
  baseInvalid: '地址要以 https 开头；本机的 Ollama 或 LM Studio 可以用 http://127.0.0.1',
  modelEmpty: '填一个模型名',
  addOk: '{name} 已加入可用列表',
  addFailed: '验证没通过，检查密钥是否复制完整',
  providersTitle: '已添加的接口',
  keySaved: '密钥已保存在这台电脑',
  remove: '删除',
  removeArmed: '再点删除',
  removed: '已删除',
  removeFailed: '没删掉，请再试一次',
});

/** 桌面工作台各卡片的标题与说明。 */
export const DASH_COPY = Object.freeze({
  brandSub: '本机管理页',
  aiTitle: '回答你的 AI',
  aiSub: '点一下就换，新对话立即使用',
  aiEmpty: '还没有能直接用的 AI。看看下面的清单，登录好一个就会出现在这里。',
  aiJump: '换一个',
  savedTick: '已保存',
  repoSave: '保存',
  autostartHint: '关掉这个网页、重启电脑都不影响，飞书里随时能找到它',
  dangerTitle: '后台运行与机器人',
  dangerSub: '平时不用动这里，每个按钮都会先让你再点一次确认',
  dangerRebindHint: '想把助手换到另一个飞书机器人上时再用',
  perksTitle: '连好以后',
  perks: Object.freeze([
    '在手机或电脑飞书里找到机器人，直接打字就能聊',
    '发「设置」随时换 AI 或改代码文件夹',
    '电脑开机自动在后台运行，关掉这个网页也不影响',
  ]),
});

/**
 * 「连进飞书豆包工作」：先讲清要不要开，再给精确到飞书真按钮的三步指引。
 * 飞书界面上的真实按钮名单独放在 key 字段里，网页渲染成按钮样式的小标签，
 * 用户照着点就行（按钮名原样照搬，所以里面会出现飞书自带的间隔点）。
 */
export const DOUBAO_COPY = Object.freeze({
  compareTitle: '要不要开？',
  defaultTitle: '日常直接跟飞书机器人聊就够了',
  defaultBadge: '九成场景推荐',
  defaultNote: '不用开这块',
  defaultPoints: Object.freeze([
    '手机和电脑飞书发消息秒回，回答实时一个字一个字跳出来',
    '点卡片就能换 AI，不用记任何口令',
    '开机自动连上，一直在线不掉线',
  ]),
  prosTitle: '开了「豆包工作」能多做什么',
  prosPoints: Object.freeze([
    '把飞书云文档、多维表格、智能会议纪要，和你电脑里的代码与 AI 串起来干活',
    '比如让豆包读完飞书需求文档，转头调你电脑上的 AI 查改本地项目，再直接生成一份飞书文档',
  ]),
  consTitle: '要付出的代价',
  consPoints: Object.freeze([
    '回答比直接跟机器人聊慢一些，也不会实时一个字一个字跳出来',
    '要用的时候电脑得开着，并打开电脑豆包的「本地电脑」模式',
  ]),
  localTitle: '想用的话，点一下就装好',
  onboardLocalPrompt: '只想在豆包工作里用？',
  onboardLocalDone: '已装进本机豆包工作',
  localInstall: '一键装进本机豆包工作',
  localInstalling: '正在装进本机豆包',
  localInstalled: '已装进本机豆包工作，重启电脑也一直有效',
  localRemove: '移除',
  localRemoveArmed: '再点确认移除',
  localRemoving: '正在移除',
  localRemoved: '已从本机豆包工作移除，需要时再点一次就能装回来',
  localFailed: '这次没装进去，稍后再点一次试试',
  localRemoveFailed: '这次没移除成功，稍后再试一次',
  localNoFuss: '不用下压缩包、不用开远程通道、不用填网址和密码，重启电脑也一直有效。',
  localHowTitle: '装好以后这样用：',
  localSteps: Object.freeze([
    Object.freeze({ lead: '打开电脑上的', key: '豆包' }),
    Object.freeze({ lead: '切到', key: '本地电脑', tail: '模式' }),
    Object.freeze({ lead: '直接说', say: '用本机 AI 帮我……' }),
  ]),
  localPhoneLead: '出门在外：用手机豆包点',
  localPhoneKey: '手机遥控电脑',
  localPhoneTail: '，就能连回这台电脑接着干。',
  partnerNote: '如果你们公司在飞书后台用的是「豆包工作伙伴」，也可以在伙伴管理后台按下面这样点，直接绑定这台电脑上的 Claude Code 或 Codex：',
  partnerCrumbs: Object.freeze([
    Object.freeze({ key: '协作智能体' }),
    Object.freeze({ key: '本地智能体' }),
  ]),
  advancedTrigger: '高级：跨网络远程连接器（仅供外部云端调试）',
  advancedLead: '普通使用不需要这一块。只有要让外部云端的豆包连到这台电脑调试时，才需要下载技能包、打开免费远程通道并填地址；通道每次关机重启后网址会变。',
  ctaTitle: '准备远程连接信息',
  ctaBody: '点下面的按钮，在电脑上准备好连接地址和密码，再照着 3 步填进豆包。',
  stepNo: '第 {n} 步',
  readyNote: '连接信息准备好了，照着下面 3 步填进豆包：',
  step1Lead: '先点这个按钮，把技能包存到电脑上：',
  step1Then: '再打开电脑飞书，照着这样点：',
  step1Crumbs: Object.freeze([
    Object.freeze({ key: '豆包', note: '左侧栏，或直接打开豆包工作客户端' }),
    Object.freeze({ key: '插件 · 技能 · 工作台', note: '独立客户端里叫', alt: '插件 · 技能 · 伙伴' }),
    Object.freeze({ key: '技能', note: '页签' }),
    Object.freeze({ key: '+ 添加', note: '右上角' }),
    Object.freeze({ key: '上传技能' }),
  ]),
  step1Last: '选中刚下载的 .zip 文件，等它上传完。',
  step2Lead: '还在刚才的页面，照着这样点：',
  step2Crumbs: Object.freeze([
    Object.freeze({ key: '插件', note: '「技能」旁边的页签，有的版本叫', alt: '连接器' }),
    Object.freeze({ key: '+ 添加', note: '右上角' }),
    Object.freeze({ key: '新建自定义连接器' }),
  ]),
  formLead: '弹出的表单照着这样填：',
  fieldName: '服务器名称',
  nameValue: '本机AI助手',
  nameTip: '名字可以随便起，推荐用这个',
  fieldType: '传输类型',
  typeValue: 'HTTP',
  typeTip: '在下拉里选它',
  fieldUrl: '服务器 URL',
  urlTip: '这个地址里已经带好连接密码，直接粘这一个地址，点「保存」就行，下面的 Headers 不用填。',
  urlShow: '显示',
  urlHide: '隐藏',
  urlReading: '正在读取',
  headersTrigger: '如果界面要求单独填自定义 Headers（请求头）',
  headersLead: '少数界面会把密码单独放进请求头。点「添加」后，左右两格这样填：',
  headerKeyLabel: '左格',
  headerKeyValue: 'Authorization',
  headerValueLabel: '右格',
  headerValueMask: 'Bearer ••••••••••••',
  copyFull: '复制完整内容',
  step3Lead: '保存好之后，回到豆包对话框，输入 / 选这个技能，或者直接说：',
  step3Example: '用本机 AI 帮我……',
  urlChangedNote: '电脑关机重启后网址会变：到时回这里点「复制」，去豆包把服务器 URL 换成新的就行。',
  readFailed: '连接密码没读出来，稍后再点一次试试',
});

/**
 * 按接口密钥添加的 12 个预设：选中后自动填地址与推荐模型，用户只需贴密钥。
 * 地址与模型都可以改；「自定义兼容接口」留空由用户自己填。
 */
export const API_PRESETS = Object.freeze([
  Object.freeze({ id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }),
  Object.freeze({ id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' }),
  Object.freeze({ id: 'dashscope', label: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' }),
  Object.freeze({ id: 'volces-ark', label: '火山方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615' }),
  Object.freeze({ id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5' }),
  Object.freeze({ id: 'moonshot', label: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2-turbo-preview' }),
  Object.freeze({ id: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', model: 'MiniMax-M2' }),
  Object.freeze({ id: 'stepfun', label: '阶跃星辰', baseUrl: 'https://api.stepfun.com/v1', model: 'step-2-mini' }),
  Object.freeze({ id: 'hunyuan', label: '腾讯混元', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbos-latest' }),
  Object.freeze({ id: 'qianfan', label: '百度千帆', baseUrl: 'https://qianfan.baidubce.com/v2', model: 'ernie-4.5-turbo-128k' }),
  Object.freeze({ id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/auto' }),
  Object.freeze({ id: 'custom-openai', label: '自定义兼容接口', baseUrl: '', model: '', requiresApiKey: false }),
]);

/** 给排查区「还差一步」用的登录提示：与飞书切换卡同一份说法。 */
function buildLoginHints() {
  const hints = {};
  for (const [id, meta] of Object.entries(HARNESS_CATALOG)) {
    if (meta && meta.loginHint) hints[id] = meta.loginHint;
  }
  return hints;
}

function sanitizePairCode(raw) {
  const code = String(raw ?? '').trim();
  return /^\d{4}$/.test(code) ? code : '';
}

export function escapeHtml(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeAppIdForPrefill(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : '';
}

/** 向后兼容的旧名字：统一转到 labels.mjs 的唯一词典。 */
export function getFriendlyHarnessLabel(id, fallbackName = '') {
  return getHarnessLabel(id, fallbackName);
}

export function buildFeishuConsoleUrl(appId, domain = 'feishu') {
  const host = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  const cleanId = sanitizeAppIdForPrefill(appId);
  if (cleanId) {
    return `${host}/app/${encodeURIComponent(cleanId)}/baseinfo`;
  }
  return `${host}/app`;
}

export function buildFeishuTemplateUrl(domain = 'feishu') {
  const host = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  return `${host}/page/launcher?from=backend_oneclick`;
}

/** 把数据安全地嵌进 <script>：转义尖括号、& 与行分隔符，杜绝提前闭合脚本标签。 */
export function serializeForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 根据已知状态推断首屏视图；状态未知时先放启动骨架，由前端读完状态再落位。
 * 服务端只要传了 configured（true / false），首帧就直接是目标卡片，零跳变。
 */
export function resolveInitialView({ configured, serviceRunning, prefillAppId } = {}) {
  if (configured === true) return serviceRunning ? 'running' : 'paused';
  if (configured === false) return sanitizeAppIdForPrefill(prefillAppId) ? 'manual' : 'qr';
  return 'boot';
}

/**
 * 把服务端给的启动时刻（毫秒数字或 ISO 字符串）收成可信的毫秒时间戳。
 * 拿不准就返回 0：宁可不显示守候时长，也不编一个数字出来。
 */
export function normalizeStartedAt(value, now = Date.now()) {
  if (value == null || value === '') return 0;
  const ms = typeof value === 'number' ? value : /^\d+$/.test(String(value).trim()) ? Number(value) : Date.parse(String(value));
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  // 允许两台时钟有几秒误差；更远的「未来时刻」一律视为不可信
  if (ms > now + 5000) return 0;
  return Math.floor(Math.min(ms, now));
}

/** 首帧在线时长文案：刚启动不满 1 分钟显示「刚刚连上」，其余按分钟粒度。 */
export function renderUptimeText(startedAtMs, now = Date.now()) {
  const text = formatUptime(now - startedAtMs);
  return text ? fillCopy(COPY.uptime, { t: text }) : COPY.uptimeJustNow;
}

/** 给前端脚本的启动参数（只含公开文案与配置，绝不含任何密钥）。 */
export function buildClientConfig({ prefillAppId = '' } = {}) {
  return {
    copy: UI_COPY,
    errors: ERROR_COPY,
    verifyMap: VERIFY_ERROR_MAP,
    motion: MOTION,
    prefillAppId: sanitizeAppIdForPrefill(prefillAppId),
    owner: OWNER_COPY,
    accessModes: ACCESS_OPTIONS_FOR_WEB.map((opt) => opt.id),
    help: HELP_COPY,
    dash: DASH_COPY,
    doubao: DOUBAO_COPY,
    apiPresets: API_PRESETS,
    loginHints: buildLoginHints(),
  };
}

export function buildClientScript(config) {
  return `(${bootOnboardingClient.toString()})(${serializeForScript(config)}, ${formatUptime.toString()}, ${middleTruncatePath.toString()});`;
}

const ICON_CHEVRON =
  '<svg class="chevron fold-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_CHEVRON_SMALL =
  '<svg class="chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_COPY =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="5" y="5" width="8.5" height="8.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10.5 3.2A1.8 1.8 0 0 0 8.8 2H4a2 2 0 0 0-2 2v4.8a1.8 1.8 0 0 0 1.2 1.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const ICON_CHECK =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_ARROW_LEFT =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M10.5 3.5L6 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_ARROW_RIGHT =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5.5 3.5L10 8l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_EXTERNAL =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6.5 3.5h6v6M12.5 3.5L5 11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function busySlot(label, busyLabel) {
  return `<span class="btn-slot"><span class="btn-label">${escapeHtml(label)}</span><span class="btn-busy" aria-hidden="true"><span class="spinner"></span>${escapeHtml(busyLabel)}</span></span>`;
}

function copyButton(id, label) {
  return `<button id="${id}" type="button" class="btn btn-secondary btn-small copy-btn" data-copied="false"><span class="btn-slot"><span class="copy-idle">${ICON_COPY}${escapeHtml(label)}</span><span class="copy-done" aria-hidden="true">${ICON_CHECK}${escapeHtml(COPY.copied)}</span><span class="btn-busy" aria-hidden="true"><span class="spinner"></span>${escapeHtml(label)}</span></span></button>`;
}

function armControl({ wrapId, btnId, idle, armed, busy, extraClass = '' }) {
  return `<div id="${wrapId}" class="arm ${extraClass}" data-armed="false">
          <button id="${btnId}" type="button" class="btn btn-secondary btn-small arm-btn"><span class="btn-slot"><span class="arm-label-idle">${escapeHtml(idle)}</span><span class="arm-label-armed" aria-hidden="true">${escapeHtml(armed)}</span><span class="btn-busy" aria-hidden="true"><span class="spinner"></span>${escapeHtml(busy)}</span></span><span class="arm-progress" aria-hidden="true"></span></button>
          <button type="button" class="pill-btn arm-cancel" tabindex="-1">${escapeHtml(COPY.armCancel)}</button>
        </div>`;
}

function renderChips(readyList, activeId) {
  return readyList
    .map((item) => {
      const id = String(item.id || '');
      const label = escapeHtml(item.label || getHarnessLabel(id, item.name));
      const checked = id === activeId ? 'true' : 'false';
      return `<button type="button" class="chip" role="radio" aria-checked="${checked}" data-harness-id="${escapeHtml(id)}" title="${label}"><span class="chip-dot" aria-hidden="true"></span><span class="chip-label">${label}</span><span class="chip-tag" aria-hidden="true">${escapeHtml(COPY.aiCurrentTag)}</span></button>`;
    })
    .join('');
}

function aiNameSpan(name) {
  return `<span class="ai-has"><span class="ai-name" data-ai-name>${escapeHtml(name)}</span></span>`;
}

function defaultLineHtml(name) {
  const [before, after = ''] = String(COPY.aiDefaultLine).split('{name}');
  return `${escapeHtml(before)}<span class="ai-name" data-ai-name>${escapeHtml(name)}</span>${escapeHtml(after)}`;
}

function noneReadyPill() {
  return `<span class="ai-none-pill">${escapeHtml(COPY.aiNone)}</span>`;
}

/** 「谁可以在飞书里用它」三档单选卡：原生单选框，方向键切换与焦点环都是浏览器自带的。 */
/** 绑定负责人之前「同事私聊也可用」先锁住：免得同事抢先私聊把自己绑成负责人。 */
export const LOCKED_UNTIL_OWNER = 'org_open';

function renderAccessBlock(accessMode, { ownerUnbound = false } = {}) {
  const cards = ACCESS_OPTIONS_FOR_WEB.map((opt) => {
    const checked = opt.id === accessMode ? ' checked' : '';
    const locked = ownerUnbound && opt.id === LOCKED_UNTIL_OWNER;
    const tag = opt.id === DEFAULT_ACCESS_MODE ? `<span class="access-tag">${escapeHtml(OWNER_COPY.accessRecommended)}</span>` : '';
    const lockHint = opt.id === LOCKED_UNTIL_OWNER ? `<span class="access-lock">${escapeHtml(OWNER_COPY.accessLocked)}</span>` : '';
    return `<label class="access-card" data-mode="${escapeHtml(opt.id)}" data-locked="${locked ? 'true' : 'false'}"><input class="access-input" type="radio" name="accessMode" value="${escapeHtml(opt.id)}"${checked}${locked ? ' disabled' : ''}><span class="access-mark" aria-hidden="true">${ICON_CHECK}</span><span class="access-text"><span class="access-name">${escapeHtml(opt.label)}${tag}</span><span class="access-desc">${escapeHtml(opt.desc)}</span>${lockHint}</span></label>`;
  }).join('');
  return `<section id="accessBlock" class="pref-block access-block" data-saved="false" aria-labelledby="accessTitle">
                    <div class="pref-head">
                      <h2 id="accessTitle" class="pref-title">${escapeHtml(OWNER_COPY.accessTitle)}</h2>
                      <span class="saved-tick" aria-hidden="true">${ICON_CHECK}${escapeHtml(OWNER_COPY.accessSaved)}</span>
                    </div>
                    <fieldset id="accessModes" class="access-cards" aria-labelledby="accessTitle">${cards}</fieldset>
                    <p id="accessLive" class="sr-only" role="status" aria-live="polite"></p>
                    <div id="accessNoteWrap" class="reveal">
                      <div class="reveal-inner"><p id="accessNote" class="form-note" role="alert"></p></div>
                    </div>
                  </section>`;
}

/** 「负责人飞书账号」状态行与 4 位配对码卡（默认收起，点更换后原位展开）。 */
function renderOwnerBlock({ ownerBound, pendingCode, pendingExpiresAt }) {
  const bound = ownerBound === true;
  const pairing = Boolean(pendingCode);
  const digits = (pendingCode || '0000')
    .split('')
    .map((d) => `<span class="pair-digit">${escapeHtml(pairing ? d : '')}</span>`)
    .join('');
  const pairAria = pairing ? ` aria-label="${escapeHtml(fillCopy(OWNER_COPY.pairAria, { code: pendingCode.split('').join(' ') }))}"` : '';
  const expiresAttr = pairing && pendingExpiresAt ? ` data-expires-at="${escapeHtml(String(pendingExpiresAt))}"` : '';
  return `<section id="ownerBlock" class="pref-block owner-block" data-owner="${bound ? 'bound' : 'pending'}" data-pairing="${pairing ? 'on' : 'off'}"${expiresAttr} aria-labelledby="ownerTitle">
                    <h2 id="ownerTitle" class="pref-title">${escapeHtml(OWNER_COPY.ownerTitle)}</h2>
                    <div class="owner-row">
                      <span class="owner-dot" aria-hidden="true"></span>
                      <div class="owner-text">
                        <p id="ownerState" class="owner-state">${escapeHtml(bound ? OWNER_COPY.ownerBound : OWNER_COPY.ownerPending)}</p>
                        <p id="ownerSub" class="owner-sub">${escapeHtml(bound ? '' : OWNER_COPY.ownerPendingSub)}</p>
                      </div>
                      <button id="btnOwnerRebind" type="button" class="btn btn-secondary btn-small owner-action" aria-expanded="${pairing ? 'true' : 'false'}" aria-controls="pairWrap"${pairing ? ' tabindex="-1"' : ''}>${busySlot(bound ? OWNER_COPY.ownerRebind : OWNER_COPY.ownerClaim, OWNER_COPY.ownerRebindBusy)}</button>
                    </div>
                    <div id="pairWrap" class="reveal pair-reveal${pairing ? ' is-shown' : ''}"${pairing ? '' : ' inert'}>
                      <div class="reveal-inner">
                        <div class="pair-card">
                          <p class="pair-label">${escapeHtml(OWNER_COPY.pairLabel)}</p>
                          <p id="pairCode" class="pair-code num" role="img"${pairAria}>${digits}</p>
                          <p id="pairHint" class="pair-hint">${escapeHtml(bound ? OWNER_COPY.pairHint : OWNER_COPY.pairClaimHint)}</p>
                          <div class="pair-foot">
                            <span id="pairExpire" class="pair-expire num"></span>
                            <button id="btnPairCancel" type="button" class="pill-btn">${escapeHtml(OWNER_COPY.pairCancel)}</button>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div id="ownerNoteWrap" class="reveal">
                      <div class="reveal-inner"><p id="ownerNote" class="form-note" role="status" aria-live="polite"></p></div>
                    </div>
                  </section>`;
}


const ICON_CRUMB =
  '<svg class="icon crumb-sep" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_BRAND =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16h0.5A2.5 2.5 0 0 1 5 13.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><circle cx="9.5" cy="10" r="1.1" fill="currentColor"/><circle cx="14.5" cy="10" r="1.1" fill="currentColor"/></svg>';
const ICON_PLUS_POINT =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const ICON_MINUS_POINT =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.5 8h9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

function pickerTrigger(label) {
  return `<button type="button" class="link-btn" data-picker-trigger aria-haspopup="dialog" aria-expanded="false" aria-controls="aiPicker">${escapeHtml(label)}${ICON_CHEVRON_SMALL}</button>`;
}

/** 动态行没有内容时整块不占位；每块自带标题，内容由前端按 Key 增量写入。 */
function renderHelpField({ id, label, placeholder, btnId, btnLabel, btnBusy, errId, mono = true, primary = false }) {
  return `<div class="field" data-field="${id}">
                      <label class="field-label" for="${id}">${escapeHtml(label)}</label>
                      <div class="input-row">
                        <input id="${id}" type="text" class="input${mono ? ' input-mono' : ''}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="${errId}">
                        <button id="${btnId}" type="button" class="btn ${primary ? 'btn-primary' : 'btn-secondary'}">${busySlot(btnLabel, btnBusy)}</button>
                      </div>
                      <div class="reveal"><div class="reveal-inner"><p id="${errId}" class="field-error" role="alert"></p></div></div>
                    </div>`;
}

/** 首帧直出「已装好还差登录」清单（只在工作台视图），前端签名一致时不再重画。 */
function unreadyRowsFor(list) {
  return list
    .filter((item) => item && item.installed && !item.ready && item.id)
    .map((item) => {
      const id = String(item.id);
      const name = String(item.label || getHarnessLabel(id, item.name));
      const reason = String(item.reason || '');
      const broken = /版本探测失败|没有响应|无响应|超时/.test(reason);
      const canLogin = !broken && !(item.loginAction && item.loginAction.supported === false);
      const desc = broken ? HELP_COPY.unreadyBroken : canLogin ? HELP_COPY.unreadyLogin : HELP_COPY.unreadyManual;
      return { id, name, canLogin, desc };
    });
}

function renderUnreadyItems(rows) {
  return rows
    .map((row) => {
      const btn = row.canLogin
        ? `<button type="button" class="btn btn-secondary btn-small" data-login-id="${escapeHtml(row.id)}">${busySlot(HELP_COPY.loginBtn, HELP_COPY.loginBusy)}</button>`
        : '';
      return `<li class="help-item" data-key="u_${escapeHtml(row.id)}" data-state="wait"><span class="help-dot" aria-hidden="true"></span><span class="help-item-text"><span class="help-item-name">${escapeHtml(row.name)}</span><span class="help-item-desc">${escapeHtml(row.desc)}</span></span>${btn}</li>`;
    })
    .join('');
}

/** 前端用同一套规则算签名：首帧直出的清单签名一致时就不再重画。 */
export function unreadySignature(rows) {
  return rows.map((row) => 'u:' + row.id + ':' + row.desc).join('|');
}

/**
 * 本机 AI 工具清单：找到的、装了差登录的直接摊开；没装的名单与三种手动添加做克制的渐进披露。
 * 工作台视图下它住在「回答你的 AI」卡片里，接入页（一个能用的都没有时）住在卡片下方。
 */
function renderHelpPanel({ unreadyRows = [] } = {}) {
  const H = HELP_COPY;
  const tab = (name, label, selected) =>
    `<button id="helpTab_${name}" type="button" class="help-tab" role="tab" data-tab="${name}" aria-selected="${selected ? 'true' : 'false'}" aria-controls="helpPane_${name}" tabindex="${selected ? '0' : '-1'}">${escapeHtml(label)}</button>`;
  const presets = API_PRESETS.map(
    (p) =>
      `<label class="preset"><input class="preset-input" type="radio" name="apiPreset" value="${escapeHtml(p.id)}"><span class="preset-label">${escapeHtml(p.label)}</span></label>`,
  ).join('');
  const hasUnready = unreadyRows.length > 0;
  const unreadySig = hasUnready ? ` data-sig="${escapeHtml(unreadySignature(unreadyRows))}"` : '';
  return `<section id="aiHelpPanel" class="ai-help" aria-labelledby="helpManualTitle">
            <div class="help-scan">
              <div id="helpFoundWrap" class="reveal" inert>
                <div class="reveal-inner">
                  <div class="help-group">
                    <h3 class="help-sub">${escapeHtml(H.foundTitle)}</h3>
                    <ul id="helpFoundList" class="help-list"></ul>
                  </div>
                </div>
              </div>
              <div id="helpUnreadyWrap" class="reveal${hasUnready ? ' is-shown' : ''}"${hasUnready ? '' : ' inert'}>
                <div class="reveal-inner">
                  <div class="help-group">
                    <h3 class="help-sub">${escapeHtml(H.unreadyTitle)}</h3>
                    <ul id="helpUnreadyList" class="help-list"${unreadySig}>${renderUnreadyItems(unreadyRows)}</ul>
                  </div>
                </div>
              </div>
              <div class="help-missing-row">
                <p id="helpMissing" class="help-muted"></p>
                <button id="btnMissingAll" type="button" class="link-btn link-btn-muted missing-toggle" aria-expanded="false" aria-controls="missingAllWrap" hidden><span class="missing-toggle-label">${escapeHtml(H.missingAll)}</span>${ICON_CHEVRON_SMALL}</button>
                <button id="btnHelpRescan" type="button" class="btn btn-secondary btn-small help-rescan">${busySlot(H.rescan, H.rescanning)}</button>
              </div>
              <div id="missingAllWrap" class="reveal" inert>
                <div class="reveal-inner"><p id="helpMissingAll" class="missing-all"></p></div>
              </div>
              <div id="scanNoteWrap" class="reveal">
                <div class="reveal-inner"><p id="scanNote" class="form-note" role="status" aria-live="polite"></p></div>
              </div>
            </div>

            <div class="help-manual">
              <h3 id="helpManualTitle" class="help-sub">${escapeHtml(H.manualTitle)}</h3>
              <div id="helpTabs" class="help-tabs" role="tablist" aria-label="${escapeHtml(H.tabsLabel)}" data-tab="ask">
                <span class="help-tab-ind" aria-hidden="true"></span>
                ${tab('ask', H.tabAsk, true)}
                ${tab('path', H.tabPath, false)}
                ${tab('key', H.tabKey, false)}
              </div>

              <div id="helpPane_ask" class="help-pane is-active" role="tabpanel" aria-labelledby="helpTab_ask">
                <form id="askWhyForm" class="help-group help-ask" novalidate>
                  ${renderHelpField({ id: 'inputAskWhy', label: H.askLabel, placeholder: H.askPlaceholder, btnId: 'btnAskWhy', btnLabel: H.askBtn, btnBusy: H.askBusy, errId: 'errAskWhy', mono: false })}
                  <div id="askAnswerWrap" class="reveal">
                    <div class="reveal-inner"><p id="askAnswer" class="ask-answer" role="status" aria-live="polite"></p></div>
                  </div>
                </form>
              </div>

              <div id="helpPane_path" class="help-pane" role="tabpanel" aria-labelledby="helpTab_path" hidden>
                <p class="help-intro">${escapeHtml(H.pathIntro)}</p>
                ${renderHelpField({ id: 'inputHarnessPath', label: H.pathLabel, placeholder: H.pathPlaceholderWin, btnId: 'btnBindPath', btnLabel: H.pathBtn, btnBusy: H.pathBusy, errId: 'errHarnessPath', primary: true })}
                ${renderHelpField({ id: 'inputScanDir', label: H.dirLabel, placeholder: H.dirPlaceholderWin, btnId: 'btnAddDir', btnLabel: H.dirBtn, btnBusy: H.dirBusy, errId: 'errScanDir' })}
                <div id="pathNoteWrap" class="reveal">
                  <div class="reveal-inner"><p id="pathNote" class="form-note" role="status" aria-live="polite"></p></div>
                </div>
                <div id="helpBoundWrap" class="reveal">
                  <div class="reveal-inner">
                    <div class="help-group">
                      <p class="help-sub">${escapeHtml(H.boundTitle)}</p>
                      <ul id="helpBoundList" class="help-list"></ul>
                    </div>
                  </div>
                </div>
              </div>

              <div id="helpPane_key" class="help-pane" role="tabpanel" aria-labelledby="helpTab_key" hidden>
                <p class="help-intro">${escapeHtml(H.keyIntro)}</p>
                <fieldset id="presetGrid" class="preset-grid">
                  <legend class="field-label">${escapeHtml(H.presetLegend)}</legend>
                  ${presets}
                </fieldset>
                <div id="apiFormWrap" class="reveal" inert>
                  <div class="reveal-inner">
                    <div id="apiForm" class="help-group api-form" data-endpoint="auto">
                      <p class="endpoint-line"><span id="endpointSummary" class="endpoint-summary">${escapeHtml(H.autoFilled)}</span><button id="btnEditEndpoint" type="button" class="link-btn">${escapeHtml(H.editEndpoint)}</button></p>
                      <div id="endpointWrap" class="reveal">
                        <div class="reveal-inner">
                          <div class="endpoint-fields">
                            <div class="field" data-field="apiBase">
                              <label class="field-label" for="inputApiBase">${escapeHtml(H.baseLabel)}</label>
                              <input id="inputApiBase" type="url" class="input input-mono" placeholder="${escapeHtml(H.basePlaceholder)}" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="errApiBase">
                              <div class="reveal"><div class="reveal-inner"><p id="errApiBase" class="field-error" role="alert"></p></div></div>
                            </div>
                            <div class="field" data-field="apiModel">
                              <label class="field-label" for="inputApiModel">${escapeHtml(H.modelLabel)}</label>
                              <input id="inputApiModel" type="text" class="input input-mono" placeholder="${escapeHtml(H.modelPlaceholder)}" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="errApiModel">
                              <div class="reveal"><div class="reveal-inner"><p id="errApiModel" class="field-error" role="alert"></p></div></div>
                            </div>
                          </div>
                        </div>
                      </div>
                      <div class="field" data-field="apiKey">
                        <label class="field-label" for="inputApiKey">${escapeHtml(H.keyLabel)}</label>
                        <div class="input-row">
                          <input id="inputApiKey" type="password" class="input input-mono" placeholder="${escapeHtml(H.keyPlaceholder)}" autocomplete="new-password" autocapitalize="off" spellcheck="false" aria-describedby="errApiKey">
                          <button id="btnToggleApiKey" type="button" class="btn btn-secondary" aria-pressed="false">${escapeHtml(H.keyShow)}</button>
                        </div>
                        <div class="reveal"><div class="reveal-inner"><p id="errApiKey" class="field-error" role="alert"></p></div></div>
                      </div>
                      <button id="btnApiVerify" type="button" class="btn btn-primary btn-block">${busySlot(H.verifyBtn, H.verifyBusy)}</button>
                    </div>
                  </div>
                </div>
                <div id="keyNoteWrap" class="reveal">
                  <div class="reveal-inner"><p id="keyNote" class="form-note" role="status" aria-live="polite"></p></div>
                </div>
                <div id="helpProvidersWrap" class="reveal">
                  <div class="reveal-inner">
                    <div class="help-group">
                      <p class="help-sub">${escapeHtml(H.providersTitle)}</p>
                      <ul id="helpProviderList" class="help-list"></ul>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>`;
}

/** 飞书界面上的一串真按钮：渲染成按钮样式的小标签，中间用细箭头串起来。 */
function renderCrumbs(crumbs) {
  const items = crumbs
    .map(({ key: btnName, note, alt }, i) => {
      const sep = i > 0 ? ICON_CRUMB : '';
      const altHtml = alt ? ` <span class="ui-key ui-key-sm">${escapeHtml(alt)}</span>` : '';
      const noteHtml = note ? `<span class="crumb-note">${escapeHtml(note)}${altHtml}</span>` : '';
      return `<li class="crumb">${sep}<span class="crumb-body"><span class="ui-key">${escapeHtml(btnName)}</span>${noteHtml}</span></li>`;
    })
    .join('');
  return `<ol class="crumbs">${items}</ol>`;
}

function renderList(points, kind) {
  const icon = kind === 'cons' ? ICON_MINUS_POINT : kind === 'pros' ? ICON_PLUS_POINT : ICON_CHECK;
  return `<ul class="point-list point-${kind}">${points
    .map((t) => `<li><span class="point-icon" aria-hidden="true">${icon}</span><span>${escapeHtml(t)}</span></li>`)
    .join('')}</ul>`;
}

function stepHead(n, title) {
  return `<p class="guide-head"><span class="guide-no num" aria-hidden="true">${n}</span><span class="guide-title"><span class="sr-only">${escapeHtml(fillCopy(DOUBAO_COPY.stepNo, { n }))}</span>${escapeHtml(title)}</span></p>`;
}

function renderLocalSteps(steps) {
  return `<ol class="local-steps">${steps
    .map((step, i) => {
      const keyHtml = step.key ? ` <span class="ui-key">${escapeHtml(step.key)}</span>` : '';
      const tail = step.tail ? ` ${escapeHtml(step.tail)}` : '';
      const say = step.say ? ` <span class="say-bubble say-inline">${escapeHtml(step.say)}</span>` : '';
      return `<li class="local-step"><span class="guide-no num" aria-hidden="true">${i + 1}</span><span class="local-step-text">${escapeHtml(step.lead)}${keyHtml}${tail}${say}</span></li>`;
    })
    .join('')}</ol>`;
}

/**
 * 「连进飞书豆包工作」：先讲清什么时候才用得上，主入口是一键装进本机豆包工作（零下载零填写）；
 * 旧的「下载技能包 + 远程通道 + 填地址密码」完整收进卡片底部默认收起的「高级」折叠项。
 */
function renderDoubaoPanel({ localInstalled = false } = {}) {
  const D = DOUBAO_COPY;
  return `<section id="doubaoPanel" class="panel dash-doubao" data-tunnel="off" data-local="${localInstalled ? 'on' : 'off'}" aria-labelledby="doubaoTitle">
            <header class="panel-head">
              <div class="panel-head-text">
                <h2 id="doubaoTitle" class="panel-title">${escapeHtml(COPY.doubaoTitle)}<span class="optional-tag">${escapeHtml(COPY.optionalTag)}</span></h2>
                <p class="panel-sub">${escapeHtml(COPY.doubaoIntro)}</p>
              </div>
            </header>
            <div class="doubao-layout">
              <div class="doubao-compare" role="group" aria-label="${escapeHtml(D.compareTitle)}">
                <div class="compare-card compare-default">
                  <p class="compare-kicker"><span class="compare-badge">${escapeHtml(D.defaultBadge)}</span><span>${escapeHtml(D.defaultNote)}</span></p>
                  <h3 class="compare-title">${escapeHtml(D.defaultTitle)}</h3>
                  ${renderList(D.defaultPoints, 'ok')}
                </div>
                <div class="compare-card compare-doubao">
                  <h3 class="compare-title">${escapeHtml(D.prosTitle)}</h3>
                  ${renderList(D.prosPoints, 'pros')}
                  <h3 class="compare-title compare-title-cons">${escapeHtml(D.consTitle)}</h3>
                  ${renderList(D.consPoints, 'cons')}
                </div>
              </div>

              <div class="doubao-action">
                <div id="localSkillBox" class="local-box">
                  <h3 class="compare-title">${escapeHtml(D.localTitle)}</h3>
                  <div class="local-install-only">
                    <button id="btnLocalSkillInstall" type="button" class="btn btn-primary btn-block btn-lg">${busySlot(D.localInstall, D.localInstalling)}</button>
                  </div>
                  <div class="local-done-only local-done">
                    <p class="local-status"><span class="owner-dot" aria-hidden="true"></span><span>${escapeHtml(D.localInstalled)}</span></p>
                    ${armControl({ wrapId: 'armLocalSkill', btnId: 'btnLocalSkillRemove', idle: D.localRemove, armed: D.localRemoveArmed, busy: D.localRemoving, extraClass: 'arm-end' })}
                  </div>
                  <p class="local-nofuss">${escapeHtml(D.localNoFuss)}</p>
                  <p class="guide-text">${escapeHtml(D.localHowTitle)}</p>
                  ${renderLocalSteps(D.localSteps)}
                  <p class="guide-text">${escapeHtml(D.localPhoneLead)} <span class="ui-key">${escapeHtml(D.localPhoneKey)}</span>${escapeHtml(D.localPhoneTail)}</p>
                  <div id="localNoteWrap" class="reveal">
                    <div class="reveal-inner"><p id="localNote" class="form-note" role="status" aria-live="polite"></p></div>
                  </div>
                </div>
                <div class="partner-note">
                  <p class="guide-foot">${escapeHtml(D.partnerNote)}</p>
                  ${renderCrumbs(D.partnerCrumbs)}
                </div>
              </div>
            </div>

            <div id="advancedFold" class="fold advanced-fold">
              <button type="button" class="fold-trigger" aria-expanded="false" aria-controls="advancedBody">${ICON_CHEVRON}<span>${escapeHtml(D.advancedTrigger)}</span></button>
              <div id="advancedBody" class="fold-grid">
                <div class="fold-inner" inert>
                  <div class="fold-content advanced-content">
                    <p class="fold-intro">${escapeHtml(D.advancedLead)}</p>
                    <div class="doubao-cta">
                      <h3 class="compare-title">${escapeHtml(D.ctaTitle)}</h3>
                      <p class="panel-sub">${escapeHtml(D.ctaBody)}</p>
                      <button id="btnTunnelStart" type="button" class="btn btn-secondary tunnel-prepare" aria-controls="doubaoBody" aria-expanded="false">${busySlot(COPY.doubaoPrepare, COPY.doubaoPreparing)}</button>
                    </div>
                    <div id="doubaoStepsWrap" class="reveal" inert>
                      <div class="reveal-inner">
                        <div id="doubaoBody" class="doubao-guide">
                          <p class="guide-ready">${ICON_CHECK}<span>${escapeHtml(D.readyNote)}</span></p>
                          <ol class="guide-steps">
                            <li class="guide-step">
                              ${stepHead(1, COPY.doubaoStep1)}
                              <p class="guide-text">${escapeHtml(D.step1Lead)}</p>
                              <div class="guide-action"><a id="btnDownloadZip" class="btn btn-secondary btn-small" href="/api/doubao/skill.zip" download="feishu-local-harness-skill.zip">${escapeHtml(COPY.doubaoDownload)}</a></div>
                              <p class="guide-text">${escapeHtml(D.step1Then)}</p>
                              ${renderCrumbs(D.step1Crumbs)}
                              <p class="guide-text">${escapeHtml(D.step1Last)}</p>
                            </li>
                            <li class="guide-step">
                              ${stepHead(2, COPY.doubaoStep2)}
                              <p class="guide-text">${escapeHtml(D.step2Lead)}</p>
                              ${renderCrumbs(D.step2Crumbs)}
                              <p class="guide-text">${escapeHtml(D.formLead)}</p>
                              <dl class="form-mirror">
                                <div class="mirror-row">
                                  <dt class="mirror-label">${escapeHtml(D.fieldName)}</dt>
                                  <dd class="mirror-value"><div class="copy-row"><code class="mono">${escapeHtml(D.nameValue)}</code>${copyButton('btnCopyServerName', COPY.copy)}</div><p class="mirror-tip">${escapeHtml(D.nameTip)}</p></dd>
                                </div>
                                <div class="mirror-row">
                                  <dt class="mirror-label">${escapeHtml(D.fieldType)}</dt>
                                  <dd class="mirror-value mirror-inline"><span class="ui-key">${escapeHtml(D.typeValue)}</span><span class="mirror-tip">${escapeHtml(D.typeTip)}</span></dd>
                                </div>
                                <div class="mirror-row mirror-row-key">
                                  <dt class="mirror-label">${escapeHtml(D.fieldUrl)}</dt>
                                  <dd class="mirror-value">
                                    <div class="copy-row"><code id="tunnelUrlText" class="mono url-mono" data-revealed="false"></code><span class="copy-pair"><button id="btnRevealUrl" type="button" class="btn btn-secondary btn-small" aria-pressed="false" aria-controls="tunnelUrlText">${busySlot(D.urlShow, D.urlReading)}</button>${copyButton('btnCopyTunnelUrl', COPY.copy)}</span></div>
                                    <p class="mirror-tip mirror-tip-strong">${escapeHtml(D.urlTip)}</p>
                                  </dd>
                                </div>
                              </dl>
                              <div id="headersFold" class="fold headers-fold">
                                <button type="button" class="fold-trigger" aria-expanded="false" aria-controls="headersBody">${ICON_CHEVRON}<span>${escapeHtml(D.headersTrigger)}</span></button>
                                <div id="headersBody" class="fold-grid">
                                  <div class="fold-inner" inert>
                                    <div class="fold-content">
                                      <p class="fold-intro">${escapeHtml(D.headersLead)}</p>
                                      <dl class="form-mirror form-mirror-tight">
                                        <div class="mirror-row">
                                          <dt class="mirror-label">${escapeHtml(D.headerKeyLabel)}</dt>
                                          <dd class="mirror-value"><div class="copy-row"><code class="mono">${escapeHtml(D.headerKeyValue)}</code>${copyButton('btnCopyAuthKey', COPY.copy)}</div></dd>
                                        </div>
                                        <div class="mirror-row">
                                          <dt class="mirror-label">${escapeHtml(D.headerValueLabel)}</dt>
                                          <dd class="mirror-value"><div class="copy-row"><code class="mono mono-mask" aria-hidden="true">${escapeHtml(D.headerValueMask)}</code>${copyButton('btnCopyMcpToken', D.copyFull)}</div></dd>
                                        </div>
                                      </dl>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </li>
                            <li class="guide-step">
                              ${stepHead(3, COPY.doubaoStep3)}
                              <p class="guide-text">${escapeHtml(D.step3Lead)}</p>
                              <p class="say-bubble">${escapeHtml(D.step3Example)}</p>
                            </li>
                          </ol>
                          <p class="guide-foot">${escapeHtml(D.urlChangedNote)}</p>
                          <div class="danger-zone">
                            ${armControl({ wrapId: 'armTunnel', btnId: 'btnTunnelStop', idle: COPY.doubaoClose, armed: COPY.doubaoCloseArmed, busy: COPY.doubaoClosing, extraClass: 'arm-end' })}
                          </div>
                        </div>
                      </div>
                    </div>
                    <div id="doubaoNoteWrap" class="reveal">
                      <div class="reveal-inner"><p id="doubaoBanner" class="form-note" role="status" aria-live="polite"></p></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>`;
}

/**
 * 渲染整页。以下可选参数由服务端按已知状态传入，让首帧直接落在正确卡片上：
 * - configured：true / false；不传则首帧放启动骨架，等前端读完状态再落位。
 * - serviceRunning：已配置时决定在线卡还是暂停卡。
 * - serviceStartedAt：后台服务启动时刻（毫秒或 ISO 字符串），在线卡首帧直接写好守候时长。
 * - targetRepo：默认代码目录，在线卡首帧直接显示（中间省略）。
 * - accessMode：谁可以在飞书里用它（solo / group_collab / org_open），默认推荐档。
 * - ownerBound：负责人飞书账号是否已认领；不传按待认领显示。
 * - ownerPendingRebind：正在换绑时的 { code, expiresAt }，刷新页面也能直接看到配对码。
 * - doubaoLocalSkill：{ installed } 本机豆包工作技能是否已装好，首帧直接显示绿点或安装按钮。
 *
 * 版式：接入页是一张舒展的双栏卡（左边扫码或粘贴，右边说明与默认 AI）；
 * 连上之后是桌面工作台（顶部运行状态，下面左栏本机 AI、右栏日常设置与后台操作，底部豆包工作）。
 * 窄窗口一律平滑回落成单列。
 */
export function renderOnboardingPage({
  csrfToken = '',
  prefillAppId = '',
  cspNonce = '',
  initialDomain = 'feishu',
  initialHarnesses = [],
  recommendedHarness = '',
  configured,
  serviceRunning,
  serviceStartedAt,
  autostartEnabled = true,
  autostartSupported = true,
  targetRepo = '',
  accessMode = DEFAULT_ACCESS_MODE,
  ownerBound,
  ownerPendingRebind = null,
  doubaoLocalSkill = null,
} = {}) {
  const safeCsrf = escapeHtml(csrfToken);
  const safeAppId = sanitizeAppIdForPrefill(prefillAppId);
  const safeAppIdHtml = escapeHtml(safeAppId);
  const safeNonce = escapeHtml(cspNonce);
  const safeDomain = initialDomain === 'lark' ? 'lark' : 'feishu';
  const consoleUrl = escapeHtml(buildFeishuConsoleUrl(safeAppId, safeDomain));
  const templateUrl = escapeHtml(buildFeishuTemplateUrl(safeDomain));

  const list = Array.isArray(initialHarnesses) ? initialHarnesses : [];
  const ready = list.filter((item) => item && item.ready && item.id);
  const activeId = String(recommendedHarness || ready[0]?.id || '');
  const activeItem = list.find((item) => item && item.id === activeId);
  const aiName = activeId
    ? activeItem?.label || getHarnessLabel(activeId, activeItem?.name)
    : ready[0]?.label || '';
  const waiting = list.filter((item) => item && item.installed && !item.ready);
  const waitingNote = waiting.length
    ? COPY.aiNotLoggedIn
        .replace('{n}', String(waiting.length))
        .replace('{names}', waiting.map((item) => item.label || getHarnessLabel(item.id, item.name)).join('、'))
    : '';

  const view = resolveInitialView({ configured, serviceRunning, prefillAppId: safeAppId });
  const pane = view === 'qr' || view === 'manual' ? 'onboard' : view === 'boot' ? 'boot' : 'status';
  const face = view === 'manual' ? 'manual' : 'qr';
  const paneAttrs = (name) => (pane === name ? 'class="pane pane-' + name + ' is-active" aria-hidden="false"' : 'class="pane pane-' + name + '" aria-hidden="true" inert');
  const faceAttrs = (name) => (face === name ? 'class="face face-' + name + ' is-active"' : 'class="face face-' + name + '" inert');
  const statusState = view === 'paused' ? 'paused' : 'running';
  const qrInitial = view === 'qr' ? 'loading' : 'idle';

  // 在线态且服务端给了启动时刻：首帧直接写好「已守候 N 分钟」，前端只接着走表
  const startedAtMs = view === 'running' ? normalizeStartedAt(serviceStartedAt) : 0;
  const uptimeAttrs = startedAtMs ? `data-uptime="shown" data-started-at="${startedAtMs}"` : 'data-uptime="none"';
  const uptimeText = startedAtMs ? renderUptimeText(startedAtMs) : COPY.uptimeJustNow;

  // 代码目录：已知就首帧直出（中间省略、完整路径放 title），前端再按真实宽度精修
  const repoFull = typeof targetRepo === 'string' ? targetRepo.trim() : '';
  const repoShown = repoFull ? middleTruncatePath(repoFull, 34) : '';

  const safeAccessMode = normalizeAccessMode(accessMode);
  const pendingCode = sanitizePairCode(ownerPendingRebind && ownerPendingRebind.code);
  const pendingExpiresAt = pendingCode ? String(ownerPendingRebind.expiresAt ?? '') : '';
  const ownerKnownUnbound = ownerBound === false;

  // 本机 AI 清单：工作台视图住在「回答你的 AI」卡片里并首帧直出；接入页只在一个能用的都没有时出现在卡片下方
  const inDash = pane === 'status';
  const helpPanel = renderHelpPanel({ unreadyRows: inDash ? unreadyRowsFor(list) : [] });
  const helpOutsideShown = !inDash && ready.length === 0 && pane !== 'boot';

  const clientScript = buildClientScript(buildClientConfig({ prefillAppId: safeAppId }));

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <meta name="csrf-token" content="${safeCsrf}">
  <meta name="prefill-app-id" content="${safeAppIdHtml}">
  <title>${escapeHtml(COPY.pageTitle)}</title>
  <style nonce="${safeNonce}">${renderOnboardingStyles()}</style>
</head>
<body>
  <div class="page">
    <main id="stage" class="stage" data-ai-ready="${ready.length}" data-pane="${pane}">
      <header class="topbar">
        <span class="brand-mark" aria-hidden="true">${ICON_BRAND}</span>
        <span class="brand-name">${escapeHtml(COPY.pageTitle)}</span>
        <span class="brand-sub">${escapeHtml(DASH_COPY.brandSub)}</span>
        <button id="copyLinkBtn" type="button" class="link-btn topbar-link" title="复制带本机令牌的链接，粘贴到已登录飞书的浏览器里打开">换个浏览器打开</button>
      </header>
      <div id="copyLinkWrap" class="reveal">
        <div class="reveal-inner"><p id="copyLinkNote" class="form-note" role="status" aria-live="polite"></p></div>
      </div>

      <div id="aiNoneWrap" class="reveal${ready.length === 0 ? ' is-shown' : ''}">
        <div class="reveal-inner">
          <div id="globalBanner" class="callout callout-warn callout-row" role="status">
            <p>${escapeHtml(COPY.aiNoneBanner)} <button type="button" class="link-btn" data-help-open>${escapeHtml(HELP_COPY.bannerLink)}</button></p>
            <button id="btnAiNoneRescan" type="button" class="btn btn-secondary btn-small">${busySlot(COPY.aiRescan, COPY.aiRescanning)}</button>
          </div>
        </div>
      </div>

      <section id="stageCard" class="stage-card" data-view="${view}" data-rebind="false" data-has-repo="${repoFull ? 'true' : 'false'}" data-pairing="${pendingCode ? 'on' : 'off'}" aria-label="${escapeHtml(COPY.pageTitle)}">
        <div id="paneBoot" ${paneAttrs('boot')}>
          <span class="skel skel-title"></span>
          <span class="skel skel-line"></span>
          <span class="skel skel-block"></span>
          <span class="sr-only">${escapeHtml(COPY.boot)}</span>
        </div>

        <div id="paneOnboard" ${paneAttrs('onboard')} data-face="${face}">
          <div class="onboard-bar">
            <button id="btnBackToQr" type="button" class="link-btn link-btn-muted back-link">${ICON_ARROW_LEFT}${escapeHtml(COPY.manualBack)}</button>
            <button id="btnDomainToggle" type="button" class="link-btn link-btn-muted domain-toggle" data-domain="${safeDomain}">${escapeHtml(safeDomain === 'lark' ? COPY.domainToFeishu : COPY.domainToLark)}</button>
            <fieldset class="sr-only" aria-hidden="true">
              <legend>${escapeHtml(COPY.domainGroupLabel)}</legend>
              <input type="radio" name="domain" value="feishu" tabindex="-1"${safeDomain === 'feishu' ? ' checked' : ''}>
              <input type="radio" name="domain" value="lark" tabindex="-1"${safeDomain === 'lark' ? ' checked' : ''}>
            </fieldset>
          </div>

          <div id="onboardFaces" class="onboard-faces">
            <div id="faceQr" ${faceAttrs('qr')}>
              <h1 class="title">${escapeHtml(COPY.qrTitle)}</h1>
              <p class="subtitle">${escapeHtml(COPY.qrSubtitle)}</p>
              <div class="qr-row">
                <div id="qrBox" class="qr-box" data-qr="${qrInitial}">
                  <div class="qr-skel" aria-hidden="true"></div>
                  <div id="qrSvgBox" class="qr-art" role="img" aria-label="${escapeHtml(COPY.qrAlt)}"></div>
                  <div class="qr-overlay qr-overlay-scanned" aria-hidden="true">
                    <span class="scan-pill">${escapeHtml(COPY.qrScannedPill)}</span>
                  </div>
                  <div class="qr-overlay qr-overlay-expired">
                    <p id="qrOverlayText" class="qr-overlay-text">${escapeHtml(COPY.qrExpired)}</p>
                    <button id="btnQrRefresh" type="button" class="btn btn-primary btn-small" tabindex="-1">${escapeHtml(COPY.qrRefresh)}</button>
                  </div>
                </div>
                <div class="qr-info">
                  <p id="qrStatusText" class="qr-status" role="status" aria-live="polite">${escapeHtml(COPY.qrLoading)}</p>
                  <ol class="qr-steps">
                    <li>${escapeHtml(COPY.qrStep1)}</li>
                    <li>${escapeHtml(COPY.qrStep2)}</li>
                  </ol>
                  <a id="qrBrowserBtn" class="btn btn-primary btn-block" href="#" target="_blank" rel="noopener noreferrer" aria-disabled="true" tabindex="-1">${escapeHtml(COPY.qrBrowserBtn)}${ICON_EXTERNAL}</a>
                </div>
              </div>
            </div>

            <div id="faceManual" ${faceAttrs('manual')}>
              <h1 class="title">${escapeHtml(COPY.manualTitle)}</h1>
              <p class="template-line">${escapeHtml(COPY.manualTemplatePrompt)}
                <a id="feishuTemplateLink" class="link-btn" href="${templateUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(COPY.manualTemplateBtn)}${ICON_EXTERNAL}</a>
              </p>
              <div id="manualHintWrap" class="reveal">
                <div class="reveal-inner"><p id="manualHint" class="callout spaced-top" role="status"></p></div>
              </div>

              <form id="credentialsForm" class="form" novalidate>
                <div class="field" data-field="appId">
                  <label class="field-label" for="inputAppId">${escapeHtml(COPY.appIdLabel)}</label>
                  <div class="input-row">
                    <input id="inputAppId" name="appId" type="text" class="input input-mono" placeholder="${escapeHtml(COPY.appIdPlaceholder)}" value="${safeAppIdHtml}" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="errAppId">
                    <a id="feishuConsoleLink" class="btn btn-secondary" href="${consoleUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(COPY.consoleBtn)}${ICON_EXTERNAL}</a>
                  </div>
                  <div class="reveal"><div class="reveal-inner"><p id="errAppId" class="field-error" role="alert"></p></div></div>
                </div>

                <div class="field" data-field="appSecret">
                  <label class="field-label" for="inputAppSecret">${escapeHtml(COPY.secretLabel)}</label>
                  <div class="input-row">
                    <input id="inputAppSecret" name="appSecret" type="password" class="input input-mono" placeholder="${escapeHtml(COPY.secretPlaceholder)}" autocomplete="new-password" autocapitalize="off" spellcheck="false" aria-describedby="errAppSecret">
                    <button id="btnToggleSecret" type="button" class="btn btn-secondary" aria-pressed="false">${escapeHtml(COPY.secretShow)}</button>
                  </div>
                  <div class="reveal"><div class="reveal-inner"><p id="errAppSecret" class="field-error" role="alert"></p></div></div>
                </div>

                <button id="btnSaveAndStart" type="submit" class="btn btn-primary btn-block btn-lg">${busySlot(COPY.submit, COPY.submitting)}</button>
                <div id="credNoteWrap" class="reveal">
                  <div class="reveal-inner"><p id="credBanner" class="form-note" role="status" aria-live="polite"></p></div>
                </div>
              </form>
            </div>
          </div>

          <div class="onboard-foot">
            <div class="onboard-perks">
              <p class="perks-title">${escapeHtml(DASH_COPY.perksTitle)}</p>
              ${renderList(DASH_COPY.perks, 'ok')}
            </div>
            <div class="ai-line picker-host" data-side="top" data-align="start">
              <span class="ai-has dot" aria-hidden="true"></span>
              <span class="ai-has">${defaultLineHtml(aiName)}</span>
              ${noneReadyPill()}
              ${pickerTrigger(COPY.aiSwitch)}
              <div id="aiPicker" class="ai-picker" data-open="false" data-side="top" data-align="start" role="dialog" aria-label="${escapeHtml(COPY.aiPickerTitle)}" inert>
                <div class="picker-head">
                  <span>${escapeHtml(COPY.aiPickerTitle)}</span>
                  <button id="btnRefreshState" type="button" class="link-btn">${escapeHtml(COPY.aiRescan)}</button>
                </div>
                <div id="harnessChips" class="chip-grid" role="radiogroup" aria-label="${escapeHtml(COPY.currentAi)}" data-active="${escapeHtml(activeId)}">${renderChips(ready, activeId)}</div>
                <p id="pickerNotLogged" class="picker-note">${escapeHtml(waitingNote)}</p>
                <p class="picker-foot">${escapeHtml(COPY.aiPickerFoot)}</p>
                <button type="button" class="link-btn picker-help" data-help-open>${escapeHtml(HELP_COPY.pickerLink)}</button>
              </div>
            </div>
            <p class="foot-line foot-note foot-manual-only">${escapeHtml(COPY.autostartNote)}</p>
            <p class="foot-line foot-note owner-first-note">${escapeHtml(OWNER_COPY.firstRunNote)}</p>
            <p class="foot-line foot-qr-only">${escapeHtml(COPY.qrToManualPrompt)}
              <button id="btnToManual" type="button" class="link-btn">${escapeHtml(COPY.qrToManualBtn)}${ICON_ARROW_RIGHT}</button>
            </p>
            <div id="onboardLocal" class="foot-line onboard-local" data-local="${doubaoLocalSkill && doubaoLocalSkill.installed ? 'on' : 'off'}">
              <span class="onboard-local-off">${escapeHtml(DOUBAO_COPY.onboardLocalPrompt)}</span>
              <button id="btnOnboardLocalInstall" type="button" class="link-btn onboard-local-off">${busySlot(DOUBAO_COPY.localInstall, DOUBAO_COPY.localInstalling)}${ICON_ARROW_RIGHT}</button>
              <span class="onboard-local-on local-status"><span class="owner-dot" aria-hidden="true"></span><span>${escapeHtml(DOUBAO_COPY.onboardLocalDone)}</span></span>
              ${armControl({ wrapId: 'armOnboardLocal', btnId: 'btnOnboardLocalRemove', idle: DOUBAO_COPY.localRemove, armed: DOUBAO_COPY.localRemoveArmed, busy: DOUBAO_COPY.localRemoving, extraClass: 'onboard-local-on' })}
            </div>
            <p class="foot-line foot-rebind">
              <button id="btnCancelRebind" type="button" class="link-btn link-btn-muted">${escapeHtml(COPY.rebindBack)}</button>
            </p>
            <div id="onboardNoteWrap" class="reveal">
              <div class="reveal-inner"><p id="onboardNote" class="form-note" role="status" aria-live="polite"></p></div>
            </div>
          </div>
        </div>

        <div id="paneStatus" ${paneAttrs('status')} data-state="${statusState}" ${uptimeAttrs}>
          <div class="dash">
            <section class="panel dash-hero" aria-labelledby="statusTitle">
              <div class="hero-main">
                <header class="status-head">
                  <div class="status-title-row">
                    <span id="liveDot" class="live-dot" aria-hidden="true"></span>
                    <h1 id="statusTitle" class="title" aria-live="polite">${escapeHtml(view === 'paused' ? COPY.statusPaused : COPY.statusOnline)}</h1>
                  </div>
                  <span id="uptimePill" class="uptime-pill num">${escapeHtml(uptimeText)}</span>
                </header>
                <p id="statusGuide" class="subtitle">${escapeHtml(view === 'paused' ? COPY.pausedGuide : COPY.onlineGuide)}</p>
                <div id="ownerHintWrap" class="reveal${ownerKnownUnbound ? ' is-shown' : ''}">
                  <div class="reveal-inner"><p id="ownerHint" class="callout owner-hint spaced-top">${escapeHtml(OWNER_COPY.statusOwnerHint)}</p></div>
                </div>
                <div id="readinessWrap" class="reveal" data-testid="readiness">
                  <div class="reveal-inner">
                    <div class="callout readiness spaced-top">
                      <p id="readinessTitle" class="callout-title">还差一步，同事才能在群里用</p>
                      <p id="readinessScopes" hidden></p>
                      <p id="readinessRange" hidden></p>
                      <p id="readinessGroup">拉进群：在群设置里点「群机器人」→「添加机器人」，搜这个机器人的名字。</p>
                    </div>
                  </div>
                </div>
                <div id="resumeWrap" class="reveal${view === 'paused' ? ' is-shown' : ''}">
                  <div class="reveal-inner">
                    <div class="spaced-top resume-row">
                      <button id="btnRestart" type="button" class="btn btn-success btn-lg"${view === 'paused' ? '' : ' tabindex="-1"'}>${busySlot(COPY.resume, COPY.resuming)}</button>
                    </div>
                  </div>
                </div>
                <div id="manualCheckPanel" class="callout manual-check spaced-top" hidden>
                  <p class="callout-title">${escapeHtml(COPY.manualCheckTitle)}</p>
                  <p>${escapeHtml(COPY.manualCheckBody)}</p>
                </div>
                <div id="statusNoteWrap" class="reveal">
                  <div class="reveal-inner"><p id="statusNote" class="form-note spaced-top" role="status" aria-live="polite"></p></div>
                </div>
              </div>

              <div class="inner-panel hero-facts">
                <div class="inner-row">
                  <span class="inner-label">${escapeHtml(COPY.currentAi)}</span>
                  <span class="inner-value">${aiNameSpan(aiName)}${noneReadyPill()}</span>
                  <button type="button" class="link-btn ai-jump" data-jump="harnessChipsMain">${escapeHtml(DASH_COPY.aiJump)}</button>
                </div>
                <div class="inner-row">
                  <span class="inner-label">${escapeHtml(COPY.commandsLabel)}</span>
                  <span class="inner-value">${escapeHtml(COPY.commandsValue)}</span>
                </div>
                <div id="repoWrap" class="reveal${repoFull ? ' is-shown' : ''}">
                  <div class="reveal-inner">
                    <div class="inner-row repo-row">
                      <span class="inner-label">${escapeHtml(COPY.repoShort)}</span>
                      <span id="repoValue" class="inner-value repo-value"${repoFull ? ` title="${escapeHtml(repoFull)}"` : ''}>${escapeHtml(repoShown)}</span>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <div class="dash-cols">
              <div class="dash-col dash-col-main">
                <section id="aiPanel" class="panel dash-ai" aria-labelledby="aiPanelTitle">
                  <header class="panel-head">
                    <div class="panel-head-text">
                      <h2 id="aiPanelTitle" class="panel-title">${escapeHtml(DASH_COPY.aiTitle)}</h2>
                      <p class="panel-sub">${escapeHtml(DASH_COPY.aiSub)}</p>
                    </div>
                  </header>
                  <div id="harnessChipsMain" class="chip-grid chip-grid-main" role="radiogroup" aria-labelledby="aiPanelTitle" data-active="${escapeHtml(activeId)}" tabindex="-1">${renderChips(ready, activeId)}</div>
                  <p class="ai-empty">${escapeHtml(DASH_COPY.aiEmpty)}</p>
                  <div id="aiHelpSlot" class="ai-help-slot">${inDash ? helpPanel : ''}</div>
                </section>
              </div>

              <div class="dash-col dash-col-side">
                <section id="optionalPanel" class="panel dash-settings" aria-labelledby="settingsTitle">
                  <header class="panel-head">
                    <div class="panel-head-text">
                      <h2 id="settingsTitle" class="panel-title">${escapeHtml(COPY.moreTitle)}</h2>
                      <p class="panel-sub">${escapeHtml(COPY.moreSub)}</p>
                    </div>
                  </header>
                  ${renderOwnerBlock({ ownerBound, pendingCode, pendingExpiresAt })}
                  ${renderAccessBlock(safeAccessMode, { ownerUnbound: ownerKnownUnbound })}
                  <div id="repoPrefRow" class="pref-block pref-row" data-saved="false">
                    <div class="pref-head">
                      <label class="pref-title" for="inputTargetRepo">${escapeHtml(COPY.repoLabel)}</label>
                      <span class="saved-tick" aria-hidden="true">${ICON_CHECK}${escapeHtml(DASH_COPY.savedTick)}</span>
                    </div>
                    <div class="input-row">
                      <input id="inputTargetRepo" type="text" class="input" placeholder="${escapeHtml(COPY.repoPlaceholder)}" autocomplete="off" spellcheck="false">
                      <button id="btnSaveOptional" type="button" class="btn btn-secondary">${busySlot(COPY.moreSave, COPY.moreSaving)}</button>
                    </div>
                  </div>
                  <div id="modePrefRow" class="pref-block pref-row" data-saved="false">
                    <div class="pref-head">
                      <span id="modeTitle" class="pref-title">${escapeHtml(COPY.modeLabel)}</span>
                      <span class="saved-tick" aria-hidden="true">${ICON_CHECK}${escapeHtml(DASH_COPY.savedTick)}</span>
                    </div>
                    <fieldset class="seg" aria-labelledby="modeTitle">
                      <label class="seg-opt"><input type="radio" name="dmMode" value="chat" checked><span>${escapeHtml(MODE_LABELS.chat)}</span></label>
                      <label class="seg-opt"><input type="radio" name="dmMode" value="bug"><span>${escapeHtml(MODE_LABELS.bug)}</span></label>
                    </fieldset>
                  </div>
                  <div id="autostartPrefRow" class="pref-block pref-row" data-saved="false">
                    <label id="autostartRow" class="check-row"${autostartSupported ? '' : ' hidden'}><span class="check-text"><span class="check-label">${escapeHtml(COPY.autostartLabel)}</span><span class="check-hint">${escapeHtml(DASH_COPY.autostartHint)}</span></span><span class="saved-tick" aria-hidden="true">${ICON_CHECK}${escapeHtml(DASH_COPY.savedTick)}</span><input id="inputAutostart" type="checkbox"${autostartEnabled ? ' checked' : ''}${autostartSupported ? '' : ' disabled'} class="switch-input" role="switch"></label>
                  </div>
                  <div id="optionalNoteWrap" class="reveal">
                    <div class="reveal-inner"><p id="optionalBanner" class="form-note" role="status" aria-live="polite"></p></div>
                  </div>
                </section>

                <section class="panel dash-danger" aria-labelledby="dangerTitle">
                  <header class="panel-head">
                    <div class="panel-head-text">
                      <h2 id="dangerTitle" class="panel-title">${escapeHtml(DASH_COPY.dangerTitle)}</h2>
                      <p class="panel-sub">${escapeHtml(DASH_COPY.dangerSub)}</p>
                    </div>
                  </header>
                  <div class="danger-actions">
                    ${armControl({ wrapId: 'armPause', btnId: 'btnStop', idle: COPY.pause, armed: COPY.pauseArmed, busy: COPY.pausing, extraClass: 'pause-only' })}
                    ${armControl({ wrapId: 'armUninstall', btnId: 'btnUninstall', idle: COPY.uninstall, armed: COPY.uninstallArmed, busy: COPY.uninstalling })}
                  </div>
                  <div class="rebind-row">
                    <button id="btnRebind" type="button" class="btn btn-secondary btn-small">${escapeHtml(COPY.rebind)}</button>
                    <span class="rebind-hint">${escapeHtml(DASH_COPY.dangerRebindHint)}</span>
                  </div>
                  <div id="dangerNoteWrap" class="reveal">
                    <div class="reveal-inner"><p id="dangerNote" class="form-note" role="status" aria-live="polite"></p></div>
                  </div>
                </section>
              </div>
            </div>

            ${renderDoubaoPanel({ localInstalled: Boolean(doubaoLocalSkill && doubaoLocalSkill.installed) })}
          </div>
        </div>
      </section>

      <div id="aiHelpWrap" class="reveal ai-help-wrap${helpOutsideShown ? ' is-shown' : ''}"${helpOutsideShown ? '' : ' inert'}>
        <div id="aiHelpHome" class="reveal-inner">${inDash ? '' : helpPanel}</div>
      </div>

      <p class="footer-note">${escapeHtml(COPY.footer)}</p>
    </main>
  </div>

  <script nonce="${safeNonce}">${clientScript}</script>
</body>
</html>`;
}
