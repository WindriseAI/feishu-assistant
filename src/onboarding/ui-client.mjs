/**
 * 本地接入页的前端状态机。
 *
 * 这里写的是真实的 JavaScript 函数（享受 node --check 与编辑器语法检查），
 * 由 ui-page.mjs 通过 Function.prototype.toString 注入带 nonce 的 <script>。
 * 因为会被整段序列化，函数体必须完全自包含：不得引用本模块的任何外部变量或 import。
 *
 * 视图：boot（启动骨架）/ qr（扫码直连）/ manual（两格粘贴）/ running（在线）/ paused（已暂停）。
 * 所有显隐与过渡只通过 class 与 data-* 属性驱动；需要编程控制的动效一律走 WAAPI（element.animate）。
 */
export function bootOnboardingClient(CFG, formatUptime, middleTruncatePath) {
  'use strict';

  var doc = document;
  var win = window;
  var COPY = CFG.copy || {};
  var ERRORS = CFG.errors || {};
  var VERIFY_MAP = CFG.verifyMap || {};
  var MOTION = CFG.motion || {};
  var PREFILL_APP_ID = String(CFG.prefillAppId || '');
  var OWNER_COPY = CFG.owner || {};
  var HELP = CFG.help || {};
  var API_PRESETS = Array.isArray(CFG.apiPresets) ? CFG.apiPresets : [];
  var DASH = CFG.dash || {};
  var DOUBAO = CFG.doubao || {};
  var ACCESS_MODES = Array.isArray(CFG.accessModes) && CFG.accessModes.length ? CFG.accessModes : ['solo', 'group_collab', 'org_open'];

  var csrfMeta = doc.querySelector('meta[name="csrf-token"]');
  var CSRF_TOKEN = csrfMeta ? csrfMeta.getAttribute('content') || '' : '';

  var STATE_POLL_MS = 6000;
  var UPTIME_TICK_MS = 60000;
  var BOOT_INSTANT_MS = 360;
  var TYPING_GRACE_MS = 10000;
  var NOTE_HIDE_MS = 3600;
  var PAIR_POLL_MS = 2500;
  var PAIR_TICK_MS = 15000;
  var ACCESS_SAVE_DEBOUNCE_MS = 260;
  var SAVED_HOLD_MS = 1600;

  var reducedQuery = win.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function prefersReduced() {
    return Boolean(reducedQuery && reducedQuery.matches);
  }

  function $(id) {
    return doc.getElementById(id);
  }

  function fill(template, vars) {
    return String(template == null ? '' : template).replace(/\{(\w+)\}/g, function (m, k) {
      return vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m;
    });
  }

  // 去掉 URL 里的一次性令牌，避免留在历史记录里
  if (win.location.search && win.location.search.indexOf('token=') !== -1) {
    try {
      win.history.replaceState({}, doc.title, '/setup');
    } catch (_) {}
  }

  // T01 老内核兜底：不支持 @starting-style 时用类名切换完成入场
  if (typeof win.CSSStartingStyleRule === 'undefined') {
    doc.documentElement.classList.add('js-enter');
    win.requestAnimationFrame(function () {
      win.requestAnimationFrame(function () {
        doc.documentElement.classList.remove('js-enter');
      });
    });
  }

  var el = {
    stage: $('stage'),
    card: $('stageCard'),
    paneBoot: $('paneBoot'),
    paneOnboard: $('paneOnboard'),
    paneStatus: $('paneStatus'),
    faceQr: $('faceQr'),
    faceManual: $('faceManual'),
    aiNoneWrap: $('aiNoneWrap'),
    btnAiNoneRescan: $('btnAiNoneRescan'),
    btnDomainToggle: $('btnDomainToggle'),
    btnBackToQr: $('btnBackToQr'),
    btnToManual: $('btnToManual'),
    btnCancelRebind: $('btnCancelRebind'),
    qrBox: $('qrBox'),
    qrSvgBox: $('qrSvgBox'),
    qrStatusText: $('qrStatusText'),
    qrOverlayText: $('qrOverlayText'),
    btnQrRefresh: $('btnQrRefresh'),
    qrBrowserBtn: $('qrBrowserBtn'),
    manualHintWrap: $('manualHintWrap'),
    manualHint: $('manualHint'),
    credentialsForm: $('credentialsForm'),
    inputAppId: $('inputAppId'),
    inputAppSecret: $('inputAppSecret'),
    btnToggleSecret: $('btnToggleSecret'),
    feishuConsoleLink: $('feishuConsoleLink'),
    feishuTemplateLink: $('feishuTemplateLink'),
    btnSaveAndStart: $('btnSaveAndStart'),
    credNoteWrap: $('credNoteWrap'),
    credBanner: $('credBanner'),
    onboardNoteWrap: $('onboardNoteWrap'),
    onboardNote: $('onboardNote'),
    aiPicker: $('aiPicker'),
    harnessChips: $('harnessChips'),
    harnessChipsMain: $('harnessChipsMain'),
    pickerNotLogged: $('pickerNotLogged'),
    btnRefreshState: $('btnRefreshState'),
    liveDot: $('liveDot'),
    statusTitle: $('statusTitle'),
    statusGuide: $('statusGuide'),
    uptimePill: $('uptimePill'),
    resumeWrap: $('resumeWrap'),
    btnRestart: $('btnRestart'),
    statusNoteWrap: $('statusNoteWrap'),
    statusNote: $('statusNote'),
    repoWrap: $('repoWrap'),
    repoValue: $('repoValue'),
    doubaoPanel: $('doubaoPanel'),
    optionalPanel: $('optionalPanel'),
    manualCheckPanel: $('manualCheckPanel'),
    btnTunnelStart: $('btnTunnelStart'),
    doubaoStepsWrap: $('doubaoStepsWrap'),
    tunnelUrlText: $('tunnelUrlText'),
    btnCopyTunnelUrl: $('btnCopyTunnelUrl'),
    btnCopyMcpToken: $('btnCopyMcpToken'),
    btnRevealUrl: $('btnRevealUrl'),
    btnLocalSkillInstall: $('btnLocalSkillInstall'),
    armLocalSkill: $('armLocalSkill'),
    onboardLocal: $('onboardLocal'),
    btnOnboardLocalInstall: $('btnOnboardLocalInstall'),
    armOnboardLocal: $('armOnboardLocal'),
    localNoteWrap: $('localNoteWrap'),
    localNote: $('localNote'),
    advancedFold: $('advancedFold'),
    btnCopyServerName: $('btnCopyServerName'),
    btnCopyAuthKey: $('btnCopyAuthKey'),
    armTunnel: $('armTunnel'),
    doubaoNoteWrap: $('doubaoNoteWrap'),
    doubaoBanner: $('doubaoBanner'),
    inputTargetRepo: $('inputTargetRepo'),
    autostartRow: $('autostartRow'),
    inputAutostart: $('inputAutostart'),
    btnSaveOptional: $('btnSaveOptional'),
    optionalNoteWrap: $('optionalNoteWrap'),
    optionalBanner: $('optionalBanner'),
    armPause: $('armPause'),
    armUninstall: $('armUninstall'),
    btnRebind: $('btnRebind'),
    dangerNoteWrap: $('dangerNoteWrap'),
    dangerNote: $('dangerNote'),
    repoPrefRow: $('repoPrefRow'),
    modePrefRow: $('modePrefRow'),
    autostartPrefRow: $('autostartPrefRow'),
    accessBlock: $('accessBlock'),
    accessModes: $('accessModes'),
    accessLive: $('accessLive'),
    accessNoteWrap: $('accessNoteWrap'),
    accessNote: $('accessNote'),
    ownerBlock: $('ownerBlock'),
    ownerState: $('ownerState'),
    ownerSub: $('ownerSub'),
    btnOwnerRebind: $('btnOwnerRebind'),
    pairWrap: $('pairWrap'),
    pairCode: $('pairCode'),
    pairHint: $('pairHint'),
    pairExpire: $('pairExpire'),
    btnPairCancel: $('btnPairCancel'),
    ownerNoteWrap: $('ownerNoteWrap'),
    ownerNote: $('ownerNote'),
    ownerHintWrap: $('ownerHintWrap'),
    readinessWrap: $('readinessWrap'),
    copyLinkBtn: $('copyLinkBtn'),
    copyLinkWrap: $('copyLinkWrap'),
    copyLinkNote: $('copyLinkNote'),
    readinessScopes: $('readinessScopes'),
    readinessTitle: $('readinessTitle'),
    readinessRange: $('readinessRange'),
  };

  if (!el.card) return;

  var S = {
    view: el.card.getAttribute('data-view') || 'boot',
    configured: null,
    running: false,
    settings: {},
    service: {},
    harnesses: [],
    selectedHarness: el.harnessChips ? el.harnessChips.getAttribute('data-active') || '' : '',
    rebind: false,
    tunnelUrl: '',
    tunnelDirect: '',
    mcpToken: '',
    urlRevealed: false,
    tunnelSeenOn: false,
    serverGone: false,
    autostartBaseline: el.inputAutostart ? el.inputAutostart.checked : true,
    hasAppSecret: false,
    stateTimer: 0,
    stateInFlight: false,
    stateFailures: 0,
    uptimeTimer: 0,
    heightAnim: null,
    morphTimer: 0,
    shakeAnim: null,
    seedStartedAt: 0,
    connectedAt: 0,
    repoWidth: 0,
    repoFont: '',
    touched: {},
    dirty: {},
    pickerTrigger: null,
    qr: { token: 0, sessionId: '', timer: 0, expiresAt: 0, intervalSec: 5, failures: 0, state: 'idle' },
    noteTimers: {},
    access: { mode: '', wanted: '', timer: 0, inFlight: false, savedTimer: 0 },
    owner: null,
    ownerKnown: false,
    pair: { expiresAt: 0, ticker: 0, cancelling: false },
    help: { summoned: false, tab: 'ask', data: null, preset: '', endpointManual: false, missingOpen: false },
    savedTimers: {},
  };

  /* ------------------------------------------------------------------ */
  /* 网络                                                                 */
  /* ------------------------------------------------------------------ */

  function makeError(data, status) {
    var err = new Error((data && data.error) || '请求没成功（' + status + '）');
    err.code = data && data.code ? String(data.code) : '';
    err.status = status;
    return err;
  }

  function apiGet(url) {
    return fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'X-CSRF-Token': CSRF_TOKEN, Accept: 'application/json' },
    }).then(function (resp) {
      return resp
        .json()
        .catch(function () {
          return { ok: false, error: '' };
        })
        .then(function (data) {
          if (!resp.ok || data.ok === false) throw makeError(data, resp.status);
          return data;
        });
    });
  }

  function apiPost(url, payload) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': CSRF_TOKEN,
        Accept: 'application/json',
      },
      body: JSON.stringify(payload || {}),
    }).then(function (resp) {
      return resp
        .json()
        .catch(function () {
          return { ok: false, error: '' };
        })
        .then(function (data) {
          if (!resp.ok || data.ok === false) throw makeError(data, resp.status);
          return data;
        });
    });
  }

  function apiDelete(url) {
    return fetch(url, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'X-CSRF-Token': CSRF_TOKEN, Accept: 'application/json' },
    }).then(function (resp) {
      return resp
        .json()
        .catch(function () {
          return { ok: resp.ok, error: '' };
        })
        .then(function (data) {
          if (!resp.ok || data.ok === false) throw makeError(data, resp.status);
          return data;
        });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 小工具：显隐、提示、按钮忙碌态                                        */
  /* ------------------------------------------------------------------ */

  function setShown(wrap, shown) {
    if (!wrap) return;
    wrap.classList.toggle('is-shown', Boolean(shown));
  }

  function showNote(wrap, node, tone, message, autoHide) {
    if (!wrap || !node) return;
    var key = node.id || 'note';
    if (S.noteTimers[key]) {
      clearTimeout(S.noteTimers[key]);
      S.noteTimers[key] = 0;
    }
    if (!message) {
      setShown(wrap, false);
      return;
    }
    node.textContent = message;
    node.setAttribute('data-tone', tone || 'info');
    setShown(wrap, true);
    if (autoHide) {
      S.noteTimers[key] = setTimeout(function () {
        setShown(wrap, false);
      }, NOTE_HIDE_MS);
    }
  }

  function setBusy(btn, busy) {
    if (!btn) return;
    if (busy) {
      btn.setAttribute('aria-busy', 'true');
      var busyNode = btn.querySelector('.btn-busy');
      if (busyNode) btn.setAttribute('aria-label', busyNode.textContent.trim());
    } else {
      btn.removeAttribute('aria-busy');
      btn.removeAttribute('aria-label');
    }
  }

  function isBusy(btn) {
    return Boolean(btn) && btn.getAttribute('aria-busy') === 'true';
  }

  function setInert(node, inert) {
    if (!node) return;
    if (inert) node.setAttribute('inert', '');
    else node.removeAttribute('inert');
  }

  function focusSoft(node) {
    if (!node || typeof node.focus !== 'function') return;
    try {
      node.focus({ preventScroll: true });
    } catch (_) {
      node.focus();
    }
  }

  function userIsTyping() {
    var active = doc.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && el.card.contains(active)) {
      return true;
    }
    var now = Date.now();
    for (var key in S.touched) {
      if (Object.prototype.hasOwnProperty.call(S.touched, key) && now - S.touched[key] < TYPING_GRACE_MS) {
        return true;
      }
    }
    return false;
  }

  function markTouched(field) {
    S.touched[field] = Date.now();
    S.dirty[field] = true;
  }

  /* ------------------------------------------------------------------ */
  /* 视图状态机与 FLIP 高度变形（T04 / T05 / T12）                          */
  /* ------------------------------------------------------------------ */

  function paneOf(view) {
    if (view === 'qr' || view === 'manual') return 'onboard';
    if (view === 'running' || view === 'paused') return 'status';
    return 'boot';
  }

  function currentFace() {
    return el.paneOnboard ? el.paneOnboard.getAttribute('data-face') || 'qr' : 'qr';
  }

  /**
   * 本机 AI 清单只有一份：工作台视图住进「回答你的 AI」卡片，接入页住在卡片下方。
   * 搬家只是挪节点，事件与输入内容原样保留。
   */
  function placeHelp(pane) {
    var panel = $('aiHelpPanel');
    var slot = $('aiHelpSlot');
    var home = $('aiHelpHome');
    if (!panel || !slot || !home) return;
    var target = pane === 'status' ? slot : home;
    if (panel.parentNode !== target) target.appendChild(panel);
  }

  function applyPanes(view) {
    var pane = paneOf(view);
    if (el.stage) el.stage.setAttribute('data-pane', pane);
    placeHelp(pane);
    [
      [el.paneBoot, 'boot'],
      [el.paneOnboard, 'onboard'],
      [el.paneStatus, 'status'],
    ].forEach(function (pair) {
      var node = pair[0];
      if (!node) return;
      var active = pair[1] === pane;
      node.classList.toggle('is-active', active);
      setInert(node, !active);
      node.setAttribute('aria-hidden', active ? 'false' : 'true');
    });

    if (pane === 'onboard') {
      var face = view === 'manual' ? 'manual' : 'qr';
      el.paneOnboard.setAttribute('data-face', face);
      el.faceQr.classList.toggle('is-active', face === 'qr');
      el.faceManual.classList.toggle('is-active', face === 'manual');
      setInert(el.faceQr, face !== 'qr');
      setInert(el.faceManual, face !== 'manual');
    }
    if (pane === 'status') {
      el.paneStatus.setAttribute('data-state', view === 'paused' ? 'paused' : 'running');
    }
  }

  function cancelHeightAnim() {
    if (S.heightAnim) {
      try {
        S.heightAnim.cancel();
      } catch (_) {}
      S.heightAnim = null;
    }
    el.card.classList.remove('is-morphing');
  }

  /** WAAPI 不认的曲线会直接抛错：老内核没有 linear() 时退回 cubic-bezier 版弹簧。 */
  var SUPPORTS_LINEAR_EASING = Boolean(
    win.CSS && typeof win.CSS.supports === 'function' && win.CSS.supports('transition-timing-function', 'linear(0, 1)'),
  );
  function springEasing() {
    return SUPPORTS_LINEAR_EASING && MOTION.springPopLinear
      ? MOTION.springPopLinear
      : MOTION.easeSpringPop || 'cubic-bezier(0.34, 1.42, 0.64, 1)';
  }

  /**
   * 切换视图（FLIP，严格「读、写、读」三步，整个切换只触发一次强制布局）：
   * 1. 读：先量卡片此刻屏幕上的真实高度（正在播放的高度动画也算，中途打断从当前像素起步）。
   * 2. 写：一次性写完全部 class、data-* 与新面板文案。
   * 3. 读：量新高度，再交给 WAAPI 从旧值过渡到新值；结束即清理，不留任何临时样式。
   * 换面板或换正反面时，新面板里的展开块（.reveal）随这一次布局直接落到终态（is-settling），
   * 保证量到的新高度就是最终高度，动画收尾不会再跳一下。
   * opts.instant：首屏读完状态、骨架还没露面时直接落位，不做任何过渡。
   */
  function setView(next, opts) {
    opts = opts || {};
    var prev = S.view;
    if (prev === next && !opts.force) return;
    var prevPane = paneOf(prev);
    var nextPane = paneOf(next);
    var crossFace = prevPane === 'onboard' && nextPane === 'onboard' && (prev === 'manual') !== (next === 'manual');
    var structural = prevPane !== nextPane || crossFace;
    var morph = opts.morph || '';
    var reduced = prefersReduced();
    var instant = Boolean(opts.instant);

    // 1. 读
    var h0 = el.card.getBoundingClientRect().height;
    cancelHeightAnim();

    // 2. 写
    closePicker(false);
    disarmAll();
    if (S.morphTimer) {
      clearTimeout(S.morphTimer);
      S.morphTimer = 0;
    }
    if (morph && !instant) el.card.setAttribute('data-morph', morph);
    else el.card.removeAttribute('data-morph');
    if (instant) el.card.classList.add('is-instant');
    else if (structural) el.card.classList.add('is-settling');

    S.view = next;
    el.card.setAttribute('data-view', next);
    el.card.setAttribute('data-rebind', S.rebind ? 'true' : 'false');
    applyPanes(next);
    if (nextPane === 'status') renderStatus();

    // 3. 读（同时把上面的写入一次性提交，is-settling / is-instant 在这一刻生效）
    var h1 = el.card.getBoundingClientRect().height;
    el.card.classList.remove('is-settling');
    if (instant) {
      // 再等一帧确认无过渡地画出来之后才摘掉，后续交互恢复正常动效
      win.requestAnimationFrame(function () {
        el.card.classList.remove('is-instant');
      });
    }
    var needsHeight = structural && !instant && Math.abs(h1 - h0) > 1 && h0 > 0;

    if (!reduced && needsHeight && typeof el.card.animate === 'function') {
      var isConnect = morph === 'connect';
      el.card.classList.add('is-morphing');
      var anim = el.card.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], {
        duration: isConnect ? MOTION.durMorph || 420 : MOTION.durLayout || 280,
        delay: isConnect ? MOTION.morphDelay || 140 : 0,
        easing: MOTION.easeAppleSheet || 'cubic-bezier(0.32, 0.72, 0, 1)',
        fill: 'backwards',
      });
      S.heightAnim = anim;
      var done = function () {
        if (S.heightAnim === anim) {
          S.heightAnim = null;
          el.card.classList.remove('is-morphing');
        }
      };
      anim.onfinish = done;
      anim.oncancel = done;
    }

    if (morph === 'connect' && !instant) {
      if (!reduced && el.liveDot && typeof el.liveDot.animate === 'function') {
        el.liveDot.animate(
          [
            { transform: 'scale(0.8)', opacity: 0 },
            { transform: 'scale(1)', opacity: 1 },
          ],
          {
            duration: 420,
            delay: 260,
            easing: springEasing(),
            fill: 'backwards',
          },
        );
      }
      S.morphTimer = setTimeout(function () {
        el.card.removeAttribute('data-morph');
        S.morphTimer = 0;
      }, 900);
    }

    if (nextPane === 'onboard' && opts.focus !== false) {
      if (next === 'manual') {
        win.requestAnimationFrame(function () {
          if (S.view !== 'manual') return;
          var active = doc.activeElement;
          var free = !active || active === doc.body || !el.faceManual.contains(active);
          if (!free) return;
          focusSoft(el.inputAppId.value.trim() ? el.inputAppSecret : el.inputAppId);
        });
      }
    }

    if (nextPane === 'status') {
      startUptimeTicker();
    } else {
      stopUptimeTicker();
    }

    if (next === 'qr') {
      resumeQrIfNeeded(opts.autoStartQr !== false);
    } else {
      stopQrPoll();
    }

    if (prevPane !== nextPane && nextPane === 'onboard') {
      showNote(el.onboardNoteWrap, el.onboardNote, '', '');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 扫码直连（T02 / T03）                                                 */
  /* ------------------------------------------------------------------ */

  function setQrState(state, text, overlayText) {
    S.qr.state = state;
    if (el.qrBox) el.qrBox.setAttribute('data-qr', state);
    if (typeof text === 'string' && el.qrStatusText) el.qrStatusText.textContent = text;
    if (typeof overlayText === 'string' && el.qrOverlayText) el.qrOverlayText.textContent = overlayText;
    var browserReady = state === 'ready' || state === 'scanned';
    if (el.qrBrowserBtn) {
      el.qrBrowserBtn.setAttribute('aria-disabled', browserReady ? 'false' : 'true');
      el.qrBrowserBtn.tabIndex = browserReady ? 0 : -1;
    }
    if (el.btnQrRefresh) el.btnQrRefresh.tabIndex = state === 'expired' || state === 'error' ? 0 : -1;
  }

  function renderSafeSvg(svgString) {
    var box = el.qrSvgBox;
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!svgString || typeof svgString !== 'string') return;
    try {
      var parsed = new DOMParser().parseFromString(svgString, 'image/svg+xml');
      var svg = parsed.documentElement;
      if (!svg || String(svg.nodeName).toLowerCase() !== 'svg') return;
      svg.querySelectorAll('script, foreignObject, style').forEach(function (node) {
        node.remove();
      });
      [svg].concat(Array.prototype.slice.call(svg.querySelectorAll('*'))).forEach(function (node) {
        Array.prototype.slice.call(node.attributes).forEach(function (attr) {
          var name = String(attr.name).toLowerCase();
          var value = String(attr.value || '');
          if (/^on/.test(name) || name === 'style' || (/href$/.test(name) && /^\s*javascript:/i.test(value))) {
            node.removeAttribute(attr.name);
          }
        });
      });
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      var wrap = doc.createElement('div');
      wrap.className = 'qr-svg';
      wrap.appendChild(doc.importNode(svg, true));
      box.appendChild(wrap);
    } catch (_) {}
  }

  function stopQrPoll() {
    if (S.qr.timer) {
      clearTimeout(S.qr.timer);
      S.qr.timer = 0;
    }
  }

  function scheduleQrPoll(intervalSec) {
    stopQrPoll();
    if (doc.hidden || S.view !== 'qr' || !S.qr.sessionId) return;
    var sec = Number(intervalSec) || S.qr.intervalSec || 5;
    S.qr.intervalSec = sec;
    S.qr.timer = setTimeout(pollQrOnce, Math.max(1500, sec * 1000));
  }

  function getDomain() {
    var checked = doc.querySelector('input[name="domain"]:checked');
    return checked && checked.value === 'lark' ? 'lark' : 'feishu';
  }

  function getAutostart() {
    return el.inputAutostart ? Boolean(el.inputAutostart.checked) : true;
  }

  function abandonQr() {
    S.qr.token += 1;
    S.qr.sessionId = '';
    S.qr.expiresAt = 0;
    stopQrPoll();
  }

  function startQr(opts) {
    opts = opts || {};
    abandonQr();
    var token = S.qr.token;
    S.qr.failures = 0;
    setQrState('loading', COPY.qrLoading || '');
    renderSafeSvg('');
    if (el.qrBrowserBtn) el.qrBrowserBtn.setAttribute('href', '#');

    apiPost('/api/qr/start', {
      domain: getDomain(),
      autostart: getAutostart(),
      forceRefresh: Boolean(opts.forceRefresh),
      allowReplace: Boolean(S.rebind),
    })
      .then(function (res) {
        if (token !== S.qr.token) return;
        if (res.status === 'unsupported') {
          fallbackToManual(COPY.qrUnsupportedHint);
          return;
        }
        if (res.status === 'error' || !res.sessionId || !res.svg) {
          setQrState('error', COPY.qrFailed || '', COPY.qrFailed || '');
          return;
        }
        S.qr.sessionId = String(res.sessionId);
        S.qr.expiresAt = Date.now() + Math.max(30, Number(res.expiresIn) || 300) * 1000;
        S.qr.intervalSec = Number(res.intervalSec) || 5;
        renderSafeSvg(res.svg);
        if (res.authUrl && el.qrBrowserBtn) el.qrBrowserBtn.setAttribute('href', String(res.authUrl));
        setQrState('ready', COPY.qrReady || '');
        scheduleQrPoll(S.qr.intervalSec);
      })
      .catch(function () {
        if (token !== S.qr.token) return;
        setQrState('error', COPY.qrFailed || '', COPY.qrFailed || '');
      });
  }

  function resumeQrIfNeeded(allowStart) {
    if (S.view !== 'qr' || doc.hidden) return;
    if (S.qr.sessionId) {
      if (S.qr.expiresAt && Date.now() > S.qr.expiresAt) {
        abandonQr();
        setQrState('expired', COPY.qrReady || '', COPY.qrExpired || '');
        return;
      }
      scheduleQrPoll(S.qr.intervalSec);
      return;
    }
    if (allowStart && (S.qr.state === 'idle' || S.qr.state === 'loading')) {
      startQr();
    }
  }

  function pollQrOnce() {
    S.qr.timer = 0;
    var sid = S.qr.sessionId;
    if (!sid || doc.hidden || S.view !== 'qr') return;
    if (S.qr.expiresAt && Date.now() > S.qr.expiresAt) {
      abandonQr();
      setQrState('expired', COPY.qrReady || '', COPY.qrExpired || '');
      return;
    }
    apiGet('/api/qr/poll?sessionId=' + encodeURIComponent(sid))
      .then(function (res) {
        if (sid !== S.qr.sessionId) return;
        S.qr.failures = 0;
        var status = String(res.status || 'pending');
        if (status === 'confirmed') {
          abandonQr();
          setQrState('confirmed', COPY.qrConfirmed || '');
          onConnected(res);
          return;
        }
        if (status === 'scanned') {
          setQrState('scanned', COPY.qrScanned || '');
          scheduleQrPoll(res.intervalSec);
          return;
        }
        if (status === 'expired') {
          abandonQr();
          setQrState('expired', COPY.qrReady || '', COPY.qrExpired || '');
          return;
        }
        if (status === 'unsupported') {
          abandonQr();
          fallbackToManual(COPY.qrUnsupportedHint);
          return;
        }
        if (status === 'cancelled') {
          abandonQr();
          setQrState('expired', COPY.qrReady || '', COPY.qrExpired || '');
          return;
        }
        if (status === 'error') {
          abandonQr();
          var denied = String(res.errorCode || '') === 'access_denied';
          setQrState('expired', COPY.qrReady || '', denied ? COPY.qrDenied || '' : COPY.qrFailed || '');
          return;
        }
        scheduleQrPoll(res.intervalSec);
      })
      .catch(function () {
        if (sid !== S.qr.sessionId) return;
        S.qr.failures += 1;
        if (S.qr.failures >= 3) {
          abandonQr();
          setQrState('error', COPY.qrFailed || '', COPY.qrFailed || '');
          return;
        }
        scheduleQrPoll(S.qr.intervalSec + S.qr.failures * 2);
      });
  }

  function fallbackToManual(hint) {
    if (hint && el.manualHint) {
      el.manualHint.textContent = hint;
      setShown(el.manualHintWrap, true);
    }
    setView('manual');
  }

  /* ------------------------------------------------------------------ */
  /* 两格粘贴：输入净化、即时纠偏、轻抖与自愈（T11）                         */
  /* ------------------------------------------------------------------ */

  var WRAP_CHARS = /^[\s'"`“”‘’「」『』<>]+|[\s'"`“”‘’「」『』<>]+$/g;

  function cleanToken(value) {
    return String(value == null ? '' : value).replace(WRAP_CHARS, '').replace(/\s+/g, '');
  }

  function splitTokens(text) {
    return String(text == null ? '' : text)
      .split(/[\s,，;；|]+/)
      .map(cleanToken)
      .filter(Boolean);
  }

  function isAppIdLike(token) {
    return /^cli_[A-Za-z0-9_-]{4,}$/.test(token);
  }

  function fieldNodes(field) {
    var input = field === 'appId' ? el.inputAppId : el.inputAppSecret;
    var wrap = input ? input.closest('.field') : null;
    var errWrap = wrap ? wrap.querySelector('.reveal') : null;
    var errNode = wrap ? wrap.querySelector('.field-error') : null;
    return { input: input, wrap: wrap, errWrap: errWrap, errNode: errNode };
  }

  function clearFieldError(field) {
    var n = fieldNodes(field);
    if (!n.wrap) return;
    if (n.wrap.getAttribute('data-invalid') === 'true') {
      n.wrap.removeAttribute('data-invalid');
      if (n.input) n.input.removeAttribute('aria-invalid');
      setShown(n.errWrap, false);
    }
  }

  function shake(node) {
    if (!node || prefersReduced() || typeof node.animate !== 'function') return;
    if (S.shakeAnim) {
      try {
        S.shakeAnim.cancel();
      } catch (_) {}
    }
    S.shakeAnim = node.animate(
      [
        { transform: 'translateX(0)' },
        { transform: 'translateX(-5px)' },
        { transform: 'translateX(4px)' },
        { transform: 'translateX(-2.5px)' },
        { transform: 'translateX(1.5px)' },
        { transform: 'translateX(0)' },
      ],
      { duration: 280, easing: 'ease-out' },
    );
  }

  function showFieldError(field, message) {
    var n = fieldNodes(field);
    if (!n.wrap) return;
    n.wrap.setAttribute('data-invalid', 'true');
    if (n.input) n.input.setAttribute('aria-invalid', 'true');
    if (n.errNode) n.errNode.textContent = message;
    setShown(n.errWrap, true);
    focusSoft(n.input);
    shake(n.input);
  }

  function updateConsoleLink() {
    if (!el.feishuConsoleLink) return;
    var appId = cleanToken(el.inputAppId.value);
    var host = getDomain() === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    el.feishuConsoleLink.setAttribute(
      'href',
      /^[A-Za-z0-9_-]{1,64}$/.test(appId) ? host + '/app/' + encodeURIComponent(appId) + '/baseinfo' : host + '/app',
    );
    if (el.feishuTemplateLink) {
      el.feishuTemplateLink.setAttribute('href', host + '/page/launcher?from=backend_oneclick');
    }
  }

  function insertAtCaret(input, text) {
    var start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    var end = typeof input.selectionEnd === 'number' ? input.selectionEnd : input.value.length;
    try {
      input.setRangeText(text, start, end, 'end');
    } catch (_) {
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
    }
  }

  function handlePaste(field, evt) {
    var data = evt.clipboardData || win.clipboardData;
    if (!data) return;
    var raw = data.getData('text') || '';
    var tokens = splitTokens(raw);
    if (tokens.length === 0) return;
    evt.preventDefault();

    var idToken = '';
    var otherToken = '';
    tokens.forEach(function (t) {
      if (!idToken && isAppIdLike(t)) idToken = t;
      else if (!otherToken && !isAppIdLike(t)) otherToken = t;
    });

    if (field === 'appId' && idToken && otherToken) {
      el.inputAppId.value = idToken;
      el.inputAppSecret.value = otherToken;
      markTouched('appId');
      markTouched('appSecret');
      clearFieldError('appId');
      clearFieldError('appSecret');
      showNote(el.credNoteWrap, el.credBanner, 'success', COPY.autoFixedSplit || '', true);
      updateConsoleLink();
      return;
    }

    if (field === 'appSecret' && idToken && !otherToken) {
      el.inputAppId.value = idToken;
      markTouched('appId');
      clearFieldError('appId');
      showNote(el.credNoteWrap, el.credBanner, 'success', COPY.autoFixedSwap || '', true);
      updateConsoleLink();
      return;
    }

    var input = field === 'appId' ? el.inputAppId : el.inputAppSecret;
    var value = field === 'appId' ? idToken || tokens[0] : otherToken || tokens[0];
    insertAtCaret(input, value);
    markTouched(field);
    clearFieldError(field);
    updateConsoleLink();
  }

  function onConnected(res) {
    S.rebind = false;
    abandonQr();
    if (res && res.settings) S.settings = res.settings;
    if (res && res.service) S.service = res.service;
    S.configured = true;
    S.running = Boolean(S.service && S.service.running);
    S.hasAppSecret = true;
    if (el.inputAppSecret) {
      el.inputAppSecret.value = '';
      el.inputAppSecret.placeholder = COPY.secretSavedPlaceholder || '';
    }
    delete S.dirty.appSecret;
    delete S.touched.appSecret;
    delete S.touched.appId;
    S.connectedAt = Date.now();
    S.seedStartedAt = 0;
    var hold = S.view === 'qr' ? 420 : 0;
    // 扫码接口不带默认 AI：用户在接入前亲手换过，就在连上后补存一次
    var pickedHarness =
      S.dirty.harness && S.selectedHarness && S.selectedHarness !== (S.settings && S.settings.defaultHarness)
        ? S.selectedHarness
        : '';
    setTimeout(function () {
      setView(S.running ? 'running' : 'paused', { morph: 'connect' });
      if (pickedHarness) {
        apiPost('/api/settings/preferences', { defaultHarness: pickedHarness })
          .then(function (r) {
            if (r.settings) S.settings = r.settings;
            if (r.service) S.service = r.service;
          })
          .catch(function () {});
      }
      scheduleStatePoll(1200);
    }, hold);
  }

  function submitCredentials(evt) {
    evt.preventDefault();
    if (isBusy(el.btnSaveAndStart)) return;
    showNote(el.credNoteWrap, el.credBanner, '', '');

    var appId = cleanToken(el.inputAppId.value);
    var appSecret = cleanToken(el.inputAppSecret.value);
    el.inputAppId.value = appId;
    el.inputAppSecret.value = appSecret;

    if (!appId) {
      showFieldError('appId', (ERRORS.missingAppId || {}).message || '');
      return;
    }
    if (!appSecret && !S.hasAppSecret) {
      showFieldError('appSecret', (ERRORS.missingSecret || {}).message || '');
      return;
    }
    if (appSecret && appSecret === appId) {
      showFieldError('appSecret', (ERRORS.duplicate || {}).message || '');
      return;
    }

    setBusy(el.btnSaveAndStart, true);
    var payload = { appId: appId, appSecret: appSecret, domain: getDomain(), autostart: getAutostart() };
    if (S.selectedHarness) payload.defaultHarness = S.selectedHarness;

    apiPost('/api/credentials/save-and-start', payload)
      .then(function (res) {
        setBusy(el.btnSaveAndStart, false);
        if (el.manualCheckPanel) el.manualCheckPanel.hidden = false;
        onConnected(res);
      })
      .catch(function (err) {
        setBusy(el.btnSaveAndStart, false);
        var key = VERIFY_MAP[String(err && err.code ? err.code : '')];
        var entry = key ? ERRORS[key] : null;
        if (entry && entry.field) {
          showFieldError(entry.field, entry.message);
        } else {
          var msg = entry ? entry.message : (err && err.message) || '';
          showNote(el.credNoteWrap, el.credBanner, 'error', msg, false);
          shake(el.btnSaveAndStart);
        }
      });
  }

  /* ------------------------------------------------------------------ */
  /* 本机 AI：按 Key 增量打补丁，零重建零夺焦                               */
  /* ------------------------------------------------------------------ */

  function labelOf(item) {
    return String((item && (item.label || item.name || item.id)) || '');
  }

  function createChip(item) {
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-harness-id', item.id);
    var dot = doc.createElement('span');
    dot.className = 'chip-dot';
    dot.setAttribute('aria-hidden', 'true');
    var label = doc.createElement('span');
    label.className = 'chip-label';
    var tag = doc.createElement('span');
    tag.className = 'chip-tag';
    tag.setAttribute('aria-hidden', 'true');
    tag.textContent = COPY.aiCurrentTag || '';
    btn.appendChild(dot);
    btn.appendChild(label);
    btn.appendChild(tag);
    return btn;
  }

  function renderHarnesses(list, activeId) {
    var all = Array.isArray(list) ? list : [];
    S.harnesses = all;
    var ready = all.filter(function (h) {
      return h && h.ready && h.id;
    });
    [el.harnessChips, el.harnessChipsMain].forEach(function (grid) {
      if (!grid) return;
      var existing = {};
      Array.prototype.slice.call(grid.querySelectorAll('[data-harness-id]')).forEach(function (node) {
        existing[node.getAttribute('data-harness-id')] = node;
      });
      ready.forEach(function (item, index) {
        var node = existing[item.id];
        if (node) delete existing[item.id];
        else node = createChip(item);
        var labelNode = node.querySelector('.chip-label');
        var text = labelOf(item);
        if (labelNode && labelNode.textContent !== text) labelNode.textContent = text;
        if (node.title !== text) node.title = text;
        node.setAttribute('aria-checked', item.id === activeId ? 'true' : 'false');
        if (grid.children[index] !== node) grid.insertBefore(node, grid.children[index] || null);
      });
      Object.keys(existing).forEach(function (key) {
        var stale = existing[key];
        if (stale === doc.activeElement) focusSoft(grid);
        stale.remove();
      });
      grid.setAttribute('data-active', activeId || '');
    });

    var waiting = all.filter(function (h) {
      return h && h.installed && !h.ready;
    });
    if (el.pickerNotLogged) {
      el.pickerNotLogged.textContent = waiting.length
        ? fill(COPY.aiNotLoggedIn, {
            n: waiting.length,
            names: waiting.map(labelOf).join('、'),
          })
        : '';
    }

    var activeItem = all.filter(function (h) {
      return h && h.id === activeId;
    })[0];
    var name = activeItem ? labelOf(activeItem) : ready[0] ? labelOf(ready[0]) : '';
    Array.prototype.slice.call(doc.querySelectorAll('[data-ai-name]')).forEach(function (node) {
      if (node.textContent !== name) node.textContent = name;
    });

    var readyCount = ready.length;
    if (el.stage) el.stage.setAttribute('data-ai-ready', readyCount > 0 ? String(readyCount) : '0');
    setShown(el.aiNoneWrap, readyCount === 0);
  }

  function chooseHarness(id) {
    if (!id || id === S.selectedHarness) {
      closePicker(true);
      return;
    }
    var previous = S.selectedHarness;
    S.selectedHarness = id;
    renderHarnesses(S.harnesses, id);
    closePicker(true);
    var item = S.harnesses.filter(function (h) {
      return h.id === id;
    })[0];
    var name = labelOf(item) || id;
    var notePane = paneOf(S.view) === 'status' ? 'status' : 'onboard';

    if (!S.configured) {
      return;
    }

    apiPost('/api/settings/preferences', { defaultHarness: id })
      .then(function (res) {
        if (res.settings) S.settings = res.settings;
        if (res.service) S.service = res.service;
        var msg = fill(res.restarted ? COPY.aiSavedRestarted : COPY.aiSaved, { name: name });
        if (notePane === 'status') showNote(el.statusNoteWrap, el.statusNote, 'success', msg, true);
        else showNote(el.onboardNoteWrap, el.onboardNote, 'success', msg, true);
      })
      .catch(function () {
        S.selectedHarness = previous;
        renderHarnesses(S.harnesses, previous);
        var msg = COPY.aiSaveFailed || '';
        if (notePane === 'status') showNote(el.statusNoteWrap, el.statusNote, 'error', msg, true);
        else showNote(el.onboardNoteWrap, el.onboardNote, 'error', msg, true);
      });
  }

  function openPicker(trigger) {
    if (!el.aiPicker || !trigger) return;
    var host = trigger.closest('.picker-host');
    if (!host) return;
    if (S.pickerTrigger === trigger && el.aiPicker.getAttribute('data-open') === 'true') {
      closePicker(true);
      return;
    }
    closePicker(false);
    if (el.aiPicker.parentNode !== host) host.appendChild(el.aiPicker);
    el.aiPicker.setAttribute('data-side', host.getAttribute('data-side') || 'bottom');
    el.aiPicker.setAttribute('data-align', host.getAttribute('data-align') || 'start');
    el.aiPicker.setAttribute('data-open', 'true');
    setInert(el.aiPicker, false);
    trigger.setAttribute('aria-expanded', 'true');
    S.pickerTrigger = trigger;
    var checked = el.harnessChips ? el.harnessChips.querySelector('[aria-checked="true"]') : null;
    focusSoft(checked || (el.harnessChips && el.harnessChips.querySelector('.chip')) || el.btnRefreshState);
  }

  function closePicker(restoreFocus) {
    if (!el.aiPicker || el.aiPicker.getAttribute('data-open') !== 'true') return;
    var hadFocus = el.aiPicker.contains(doc.activeElement);
    el.aiPicker.setAttribute('data-open', 'false');
    setInert(el.aiPicker, true);
    var trigger = S.pickerTrigger;
    S.pickerTrigger = null;
    if (trigger) {
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && hadFocus) focusSoft(trigger);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 状态卡：在线时长（T10，分钟粒度 + 等宽数字）                           */
  /* ------------------------------------------------------------------ */

  function parseStartedAt(value) {
    if (value == null || value === '') return 0;
    var ms = typeof value === 'number' ? value : /^\d+$/.test(String(value)) ? Number(value) : Date.parse(String(value));
    if (!Number.isFinite(ms) || ms <= 0 || ms > Date.now() + 5000) return 0;
    return Math.min(ms, Date.now());
  }

  /**
   * 服务启动时刻，只认真实来源：服务端给的 startedAt / uptimeSec、首帧 SSR 种子，
   * 或本页亲手连上 / 恢复的那一刻。都没有就返回 0，守候时长整块不显示，绝不编数字。
   */
  function serviceStartedAt() {
    var svc = S.service || {};
    var fromSvc = parseStartedAt(svc.startedAt);
    if (fromSvc) return fromSvc;
    if (Number(svc.uptimeSec) > 0) return Date.now() - Number(svc.uptimeSec) * 1000;
    if (S.seedStartedAt) return S.seedStartedAt;
    return S.connectedAt || 0;
  }

  function renderUptime() {
    if (!el.uptimePill || !el.paneStatus) return 0;
    if (S.view !== 'running') return 0;
    var started = serviceStartedAt();
    if (!started) {
      el.paneStatus.setAttribute('data-uptime', 'none');
      return 0;
    }
    var text = formatUptime(Date.now() - started);
    var out = text ? fill(COPY.uptime, { t: text }) : COPY.uptimeJustNow || '';
    if (el.uptimePill.textContent !== out) el.uptimePill.textContent = out;
    if (el.paneStatus.getAttribute('data-uptime') !== 'shown') el.paneStatus.setAttribute('data-uptime', 'shown');
    return started;
  }

  /** 对齐到下一个整分钟边界再刷新：数字变化的那一刻就是真实跨分钟的那一刻，不早不晚。 */
  function startUptimeTicker() {
    stopUptimeTicker();
    if (doc.hidden) return;
    var started = renderUptime();
    if (!started) return;
    var elapsed = Math.max(0, Date.now() - started);
    var wait = Math.min(UPTIME_TICK_MS, 60000 - (elapsed % 60000) + 40);
    S.uptimeTimer = setTimeout(startUptimeTicker, Math.max(1000, wait));
  }

  function stopUptimeTicker() {
    if (S.uptimeTimer) {
      clearTimeout(S.uptimeTimer);
      S.uptimeTimer = 0;
    }
  }

  /* 代码目录按真实可用宽度做中间省略：用离屏 canvas 量字宽，不碰页面布局，零强制同步重排 */
  var measureCtx = null;
  function textWidth(text, font) {
    if (!measureCtx) {
      try {
        measureCtx = doc.createElement('canvas').getContext('2d');
      } catch (_) {
        measureCtx = null;
      }
      if (!measureCtx) return -1;
    }
    measureCtx.font = font;
    return measureCtx.measureText(text).width;
  }

  function fitRepo(availWidth) {
    var node = el.repoValue;
    if (!node) return;
    var full =
      S.settings && typeof S.settings.targetRepo === 'string'
        ? S.settings.targetRepo.trim()
        : String(node.getAttribute('title') || '');
    var shown = full ? middleTruncatePath(full, 34) : '';
    var avail = typeof availWidth === 'number' ? availWidth : S.repoWidth || 0;
    if (full && avail > 0 && win.getComputedStyle) {
      // 字体只在尺寸变化（缩放、改字号）时重读一次，平时零样式查询
      if (!S.repoFont) {
        var cs = win.getComputedStyle(node);
        S.repoFont = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
      }
      var font = S.repoFont;
      var fullW = textWidth(full, font);
      if (fullW >= 0) {
        if (fullW <= avail) {
          shown = full;
        } else {
          var lo = 12;
          var hi = Array.from(full).length - 1;
          var best = middleTruncatePath(full, lo);
          while (lo <= hi) {
            var mid = (lo + hi) >> 1;
            var candidate = middleTruncatePath(full, mid);
            if (textWidth(candidate, font) <= avail) {
              best = candidate;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          shown = best;
        }
      }
    }
    if (node.textContent !== shown) node.textContent = shown;
    if (full) node.title = full;
    else node.removeAttribute('title');
  }

  if (el.repoValue && typeof win.ResizeObserver === 'function') {
    new win.ResizeObserver(function (entries) {
      var box = entries[0] && entries[0].contentRect;
      if (!box || !box.width || Math.abs(box.width - (S.repoWidth || 0)) < 1) return;
      S.repoWidth = box.width;
      S.repoFont = '';
      fitRepo(box.width);
    }).observe(el.repoValue);
  }

  function renderStatus() {
    var paused = S.view === 'paused';
    if (el.statusTitle) el.statusTitle.textContent = paused ? COPY.statusPaused || '' : COPY.statusOnline || '';
    if (el.statusGuide) el.statusGuide.textContent = paused ? COPY.pausedGuide || '' : COPY.onlineGuide || '';
    setShown(el.resumeWrap, paused);
    if (el.btnRestart) el.btnRestart.tabIndex = paused ? 0 : -1;
    var repo = String((S.settings && S.settings.targetRepo) || '');
    el.card.setAttribute('data-has-repo', repo ? 'true' : 'false');
    setShown(el.repoWrap, Boolean(repo));
    fitRepo();
    if (!paused) renderUptime();
    renderHelpVisibility();
  }

  /* ------------------------------------------------------------------ */
  /* 全局状态读取：可见性暂停、输入中不覆盖                                 */
  /* ------------------------------------------------------------------ */

  function applySettingsToInputs(settings) {
    if (!settings) return;
    if (!S.dirty.appId && el.inputAppId && !el.inputAppId.value.trim()) {
      el.inputAppId.value = PREFILL_APP_ID || settings.appId || '';
    }
    S.hasAppSecret = Boolean(settings.hasAppSecret);
    if (S.hasAppSecret && el.inputAppSecret) el.inputAppSecret.placeholder = COPY.secretSavedPlaceholder || '';
    if (!S.dirty.targetRepo && el.inputTargetRepo && doc.activeElement !== el.inputTargetRepo) {
      el.inputTargetRepo.value = settings.targetRepo || '';
    }
    if (!S.dirty.dmMode) {
      var dm = doc.querySelector('input[name="dmMode"][value="' + (settings.defaultDmMode === 'bug' ? 'bug' : 'chat') + '"]');
      if (dm) dm.checked = true;
    }
    if (!S.dirty.domain && S.view !== 'qr') setDomain(settings.domain === 'lark' ? 'lark' : 'feishu', false);
    updateConsoleLink();
  }

  /*
   * 豆包连接器只填一个地址：已内置连接密码的直连地址。
   * 服务端给了 directMcpUrl 就直接用；没给就用 mcpUrl 拼上「/口令」。
   * 页面上默认遮住口令那一段，点「显示」才现取口令；口令只留在本页内存里，收起或地址一变就丢掉。
   */
  var URL_MASK = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';

  function tunnelBase() {
    return String(S.tunnelUrl || '').replace(/\/+$/, '');
  }

  function maskedDirectUrl() {
    var base = tunnelBase();
    if (!base) return '';
    var direct = S.tunnelDirect;
    if (!direct || direct.indexOf(base + '/') === 0) return base + '/' + URL_MASK;
    var q = direct.indexOf('?');
    if (q !== -1) return direct.slice(0, q + 1) + URL_MASK;
    return direct.replace(/[^/]+$/, URL_MASK);
  }

  function fullDirectUrl(token) {
    if (S.tunnelDirect) return S.tunnelDirect;
    var base = tunnelBase();
    return base && token ? base + '/' + encodeURIComponent(token) : '';
  }

  function fetchMcpToken() {
    return apiPost('/api/doubao/mcp-token', {}).then(function (res) {
      if (res.service) S.service = res.service;
      if (!res.token) throw new Error('no_token');
      return String(res.token);
    });
  }

  function readDirectUrl() {
    if (S.tunnelDirect) return Promise.resolve(S.tunnelDirect);
    if (S.urlRevealed && S.mcpToken) return Promise.resolve(fullDirectUrl(S.mcpToken));
    return fetchMcpToken().then(fullDirectUrl);
  }

  function renderTunnelUrl() {
    var shown = S.urlRevealed ? fullDirectUrl(S.mcpToken) || maskedDirectUrl() : maskedDirectUrl();
    if (el.tunnelUrlText) {
      if (el.tunnelUrlText.textContent !== shown) el.tunnelUrlText.textContent = shown;
      el.tunnelUrlText.setAttribute('data-revealed', S.urlRevealed ? 'true' : 'false');
    }
    if (el.btnRevealUrl) {
      el.btnRevealUrl.setAttribute('aria-pressed', S.urlRevealed ? 'true' : 'false');
      var label = el.btnRevealUrl.querySelector('.btn-label');
      var text = S.urlRevealed ? DOUBAO.urlHide || '' : DOUBAO.urlShow || '';
      if (label && label.textContent !== text) label.textContent = text;
    }
  }

  function renderTunnel(tunnel) {
    var on = Boolean(tunnel && tunnel.running && (tunnel.mcpUrl || tunnel.publicUrl));
    var nextUrl = on ? String(tunnel.mcpUrl || tunnel.publicUrl) : '';
    var nextDirect = on ? String(tunnel.directMcpUrl || '') : '';
    if (nextUrl !== S.tunnelUrl || nextDirect !== S.tunnelDirect) {
      // 地址换了（比如关机重启后新开的通道）：旧口令和显示状态一起作废
      S.urlRevealed = false;
      S.mcpToken = '';
    }
    S.tunnelUrl = nextUrl;
    S.tunnelDirect = nextDirect;
    if (el.doubaoPanel) el.doubaoPanel.setAttribute('data-tunnel', on ? 'on' : 'off');
    if (el.btnTunnelStart) el.btnTunnelStart.setAttribute('aria-expanded', on ? 'true' : 'false');
    renderTunnelUrl();
    setShown(el.doubaoStepsWrap, on);
    setInert(el.doubaoStepsWrap, !on);
    // 以前开过远程通道：第一次看到它在跑就把「高级」展开一次，免得人找不到；之后开合交给用户
    if (on && !S.tunnelSeenOn && el.advancedFold) setFold(el.advancedFold, true);
    if (on) S.tunnelSeenOn = true;
  }

  /** 本机豆包工作技能：已装好就原地换成绿点与「移除」，没装就是一键安装按钮。 */
  function renderLocalSkill(info) {
    if (!info) return;
    var state = info.installed ? 'on' : 'off';
    if (el.doubaoPanel) el.doubaoPanel.setAttribute('data-local', state);
    if (el.onboardLocal) el.onboardLocal.setAttribute('data-local', state);
  }

  function readLocalSkill(res) {
    if (res && res.doubaoLocalSkill) return res.doubaoLocalSkill;
    if (res && typeof res.installed === 'boolean') return { installed: res.installed };
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* 谁可以在飞书里用它：点一下立即保存，不重启后台                         */
  /* ------------------------------------------------------------------ */

  function normalizeMode(mode) {
    var m = String(mode || '');
    return ACCESS_MODES.indexOf(m) !== -1 ? m : 'group_collab';
  }

  function checkAccessRadio(mode) {
    var radio = el.accessModes ? el.accessModes.querySelector('input[name="accessMode"][value="' + mode + '"]') : null;
    if (radio && !radio.checked) radio.checked = true;
  }

  /** 服务端的值只在用户没在改的时候落到界面上，正在保存的选择不会被轮询顶回去。 */
  function applyAccessMode(mode) {
    var m = normalizeMode(mode);
    var busy = S.access.inFlight || S.access.timer;
    if (!busy) {
      S.access.mode = m;
      S.access.wanted = m;
      checkAccessRadio(m);
    } else if (!S.access.mode) {
      S.access.mode = m;
    }
  }

  function flashSaved() {
    if (!el.accessBlock) return;
    if (S.access.savedTimer) clearTimeout(S.access.savedTimer);
    el.accessBlock.setAttribute('data-saved', 'true');
    if (el.accessLive) {
      el.accessLive.textContent = '';
      el.accessLive.textContent = OWNER_COPY.accessSaved || '';
    }
    S.access.savedTimer = setTimeout(function () {
      el.accessBlock.setAttribute('data-saved', 'false');
      S.access.savedTimer = 0;
    }, SAVED_HOLD_MS);
  }

  /** 日常设置某一行存好了：原位亮一下「已保存」，1.6 秒后自己退场。 */
  function flashRowSaved(row) {
    if (!row) return;
    var name = row.id || 'row';
    if (S.savedTimers[name]) clearTimeout(S.savedTimers[name]);
    row.setAttribute('data-saved', 'true');
    if (el.accessLive) {
      el.accessLive.textContent = '';
      el.accessLive.textContent = DASH.savedTick || OWNER_COPY.accessSaved || '';
    }
    S.savedTimers[name] = setTimeout(function () {
      row.setAttribute('data-saved', 'false');
      S.savedTimers[name] = 0;
    }, SAVED_HOLD_MS);
  }

  function flushAccess() {
    S.access.timer = 0;
    if (S.access.inFlight) return;
    var wanted = S.access.wanted;
    if (!wanted || wanted === S.access.mode) return;
    S.access.inFlight = true;
    showNote(el.accessNoteWrap, el.accessNote, '', '');
    apiPost('/api/settings/preferences', { accessMode: wanted })
      .then(function (res) {
        S.access.mode = normalizeMode(res && res.accessMode ? res.accessMode : wanted);
        if (res && res.owner) applyOwner(res.owner);
        flashSaved();
      })
      .catch(function () {
        // 保存失败：退回上一次真正生效的档位，并就地说明
        S.access.wanted = S.access.mode;
        checkAccessRadio(S.access.mode);
        showNote(el.accessNoteWrap, el.accessNote, 'error', OWNER_COPY.accessSaveFailed || '', true);
      })
      .then(function () {
        S.access.inFlight = false;
        // 保存途中又换了档：接着保存最后一次的选择
        if (S.access.wanted && S.access.wanted !== S.access.mode && !S.access.timer) flushAccess();
      });
  }

  function chooseAccessMode(mode) {
    S.access.wanted = normalizeMode(mode);
    if (S.access.timer) clearTimeout(S.access.timer);
    // 方向键连续切换时只保存停下来的那一档
    S.access.timer = setTimeout(flushAccess, ACCESS_SAVE_DEBOUNCE_MS);
  }

  /* ------------------------------------------------------------------ */
  /* 负责人飞书账号：状态、4 位配对码一键换绑                                 */
  /* ------------------------------------------------------------------ */

  function parseTime(value) {
    if (value == null || value === '') return 0;
    if (typeof value === 'number') return isFinite(value) ? value : 0;
    var text = String(value).trim();
    var ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
    return isFinite(ms) ? ms : 0;
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function describeBound(owner) {
    var viaMap = OWNER_COPY.boundVia || {};
    var via = viaMap[owner.boundVia] || '';
    var at = parseTime(owner.boundAt);
    if (!at) return via;
    var d = new Date(at);
    var date = d.getMonth() + 1 + '月' + d.getDate() + '日 ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return via ? fill(OWNER_COPY.boundAt, { date: date, via: via }) : date;
  }

  function stopPairTicker() {
    if (S.pair.ticker) clearTimeout(S.pair.ticker);
    S.pair.ticker = 0;
  }

  function renderPairExpire() {
    if (!el.pairExpire) return;
    var left = S.pair.expiresAt - Date.now();
    if (!S.pair.expiresAt) {
      el.pairExpire.textContent = '';
      return;
    }
    if (left <= 0) {
      el.pairExpire.textContent = '';
      // 到点了：问一次服务端，由它确认过期后统一收起
      loadState(false);
      return;
    }
    var minutes = Math.ceil(left / 60000);
    el.pairExpire.textContent = left < 60000 ? OWNER_COPY.pairLeftUnderMinute || '' : fill(OWNER_COPY.pairLeft, { n: minutes });
  }

  function startPairTicker() {
    stopPairTicker();
    if (doc.hidden || !S.pair.expiresAt) return;
    renderPairExpire();
    S.pair.ticker = setTimeout(startPairTicker, PAIR_TICK_MS);
  }

  function setPairing(pending, bound) {
    var on = Boolean(pending);
    var wasOn = el.ownerBlock ? el.ownerBlock.getAttribute('data-pairing') === 'on' : false;
    if (el.ownerBlock) el.ownerBlock.setAttribute('data-pairing', on ? 'on' : 'off');
    el.card.setAttribute('data-pairing', on ? 'on' : 'off');
    if (on) {
      var code = String(pending.code || '');
      if (el.pairCode) {
        var digits = el.pairCode.querySelectorAll('.pair-digit');
        for (var i = 0; i < digits.length; i += 1) {
          var ch = code.charAt(i);
          if (digits[i].textContent !== ch) digits[i].textContent = ch;
        }
        el.pairCode.setAttribute('aria-label', fill(OWNER_COPY.pairAria, { code: code.split('').join(' ') }));
      }
      if (el.pairHint) el.pairHint.textContent = bound ? OWNER_COPY.pairHint || '' : OWNER_COPY.pairClaimHint || '';
      S.pair.expiresAt = parseTime(pending.expiresAt);
      startPairTicker();
    } else {
      S.pair.expiresAt = 0;
      stopPairTicker();
      if (el.pairExpire) el.pairExpire.textContent = '';
      // 焦点在收起的卡里：先送回入口按钮，别让键盘焦点掉进看不见的地方
      if (wasOn && el.pairWrap && el.pairWrap.contains(doc.activeElement)) focusSoft(el.btnOwnerRebind);
    }
    setShown(el.pairWrap, on);
    setInert(el.pairWrap, !on);
    if (el.btnOwnerRebind) {
      el.btnOwnerRebind.setAttribute('aria-expanded', on ? 'true' : 'false');
      el.btnOwnerRebind.tabIndex = on ? -1 : 0;
    }
  }

  function renderOwner() {
    var o = S.owner;
    if (!o || !el.ownerBlock) return;
    el.ownerBlock.setAttribute('data-owner', o.bound ? 'bound' : 'pending');
    if (el.ownerState) el.ownerState.textContent = o.bound ? OWNER_COPY.ownerBound || '' : OWNER_COPY.ownerPending || '';
    if (el.ownerSub) {
      // 已绑定时把服务端给的掩码账号也亮出来，方便一眼确认绑的是不是自己
      var account = o.bound && o.maskedId ? fill(OWNER_COPY.ownerAccount, { id: o.maskedId }) : '';
      var sub = o.bound ? [account, describeBound(o)].filter(Boolean).join('，') : OWNER_COPY.ownerPendingSub || '';
      if (el.ownerSub.textContent !== sub) el.ownerSub.textContent = sub;
    }
    var label = el.btnOwnerRebind ? el.btnOwnerRebind.querySelector('.btn-label') : null;
    if (label) label.textContent = o.bound ? OWNER_COPY.ownerRebind || '' : OWNER_COPY.ownerClaim || '';
    setPairing(o.pending, o.bound);
    setShown(el.ownerHintWrap, S.ownerKnown && !o.bound);
    renderAccessLock();
  }

  /** 绑定负责人之前「同事私聊也可用」锁住：免得同事抢先私聊把自己绑成负责人。 */
  function renderAccessLock() {
    var card = el.accessModes ? el.accessModes.querySelector('.access-card[data-mode="org_open"]') : null;
    if (!card) return;
    var locked = Boolean(S.ownerKnown && S.owner && !S.owner.bound);
    card.setAttribute('data-locked', locked ? 'true' : 'false');
    var input = card.querySelector('input');
    if (input) input.disabled = locked;
  }

  function readOwner(raw) {
    var o = raw || {};
    var p = o.pendingRebind;
    return {
      bound: Boolean(o.bound),
      boundAt: o.boundAt == null ? '' : String(o.boundAt),
      boundVia: String(o.boundVia || ''),
      maskedId: String(o.maskedId || ''),
      pending: p && p.active !== false && /^\d{4}$/.test(String(p.code || '')) ? { code: String(p.code), expiresAt: p.expiresAt } : null,
    };
  }

  function applyOwner(raw) {
    var prev = S.owner;
    var next = readOwner(raw);
    // 刚点了取消：在服务端确认前，别让一次旧的轮询结果把卡片又撑开
    if (S.pair.cancelling) next.pending = null;
    S.owner = next;
    S.ownerKnown = true;
    if (prev && prev.pending && !next.pending && !S.pair.cancelling) {
      var expired = S.pair.expiresAt > 0 && Date.now() >= S.pair.expiresAt - 1500;
      // 首帧直出时不知道绑定时间（为空），这时不拿它比，只看是否过期
      var changed = next.bound && (!prev.bound || (prev.boundAt !== '' && next.boundAt !== prev.boundAt));
      if (next.bound && (changed || !expired)) {
        showNote(el.ownerNoteWrap, el.ownerNote, 'success', prev.bound ? OWNER_COPY.pairDone || '' : OWNER_COPY.pairClaimed || '', true);
      } else if (expired) {
        showNote(el.ownerNoteWrap, el.ownerNote, 'info', OWNER_COPY.pairExpired || '', true);
      }
    }
    renderOwner();
    // 配对中加快轮询，配完立刻回到平常节奏
    if (Boolean(prev && prev.pending) !== Boolean(next.pending) && !S.stateInFlight) {
      scheduleStatePoll(next.pending ? PAIR_POLL_MS : undefined);
    }
  }

  function startOwnerRebind() {
    var btn = el.btnOwnerRebind;
    if (!btn || isBusy(btn)) return;
    setBusy(btn, true);
    showNote(el.ownerNoteWrap, el.ownerNote, '', '');
    S.pair.cancelling = false;
    apiPost('/api/owner/rebind', { action: 'start' })
      .then(function (res) {
        setBusy(btn, false);
        var base = S.owner || readOwner(null);
        applyOwner(
          res && res.owner
            ? res.owner
            : { bound: base.bound, boundAt: base.boundAt, boundVia: base.boundVia, pendingRebind: res && res.pendingRebind },
        );
        focusSoft(el.btnPairCancel);
      })
      .catch(function () {
        setBusy(btn, false);
        showNote(el.ownerNoteWrap, el.ownerNote, 'error', OWNER_COPY.pairStartFailed || '', true);
        shake(btn);
      });
  }

  function cancelOwnerRebind() {
    if (S.pair.cancelling) return;
    S.pair.cancelling = true;
    // 先原位收起，按下去立刻有回应；服务端确认放在后面
    if (S.owner) {
      S.owner.pending = null;
      renderOwner();
    }
    focusSoft(el.btnOwnerRebind);
    apiPost('/api/owner/rebind', { action: 'cancel' })
      .then(function (res) {
        S.pair.cancelling = false;
        if (res && res.owner) applyOwner(res.owner);
      })
      .catch(function () {
        S.pair.cancelling = false;
        showNote(el.ownerNoteWrap, el.ownerNote, 'error', OWNER_COPY.pairCancelFailed || '', true);
      });
  }

  /** 首帧直出的负责人状态先接住，第一次轮询回来才能判断「配对码消失」是换绑成功还是过期。 */
  function seedOwnerFromDom() {
    if (!el.ownerBlock) return;
    var pairing = el.ownerBlock.getAttribute('data-pairing') === 'on';
    var code = '';
    if (pairing && el.pairCode) {
      var digits = el.pairCode.querySelectorAll('.pair-digit');
      for (var i = 0; i < digits.length; i += 1) code += digits[i].textContent || '';
    }
    S.owner = {
      bound: el.ownerBlock.getAttribute('data-owner') === 'bound',
      boundAt: '',
      boundVia: '',
      pending: pairing && /^\d{4}$/.test(code) ? { code: code, expiresAt: el.ownerBlock.getAttribute('data-expires-at') || '' } : null,
    };
    if (S.owner.pending) {
      S.pair.expiresAt = parseTime(S.owner.pending.expiresAt);
      startPairTicker();
    }
    var checked = el.accessModes ? el.accessModes.querySelector('input[name="accessMode"]:checked') : null;
    S.access.mode = normalizeMode(checked ? checked.value : '');
    S.access.wanted = S.access.mode;
  }

  /* ------------------------------------------------------------------ */
  /* 「没看到你装的 AI？」排查区：自动排查 / 填程序位置 / 用接口密钥       */
  /* ------------------------------------------------------------------ */

  var HELP_TABS = ['ask', 'path', 'key'];
  var REMOVE_ARM_MS = 3500;

  var hx = {
    wrap: $('aiHelpWrap'),
    panel: $('aiHelpPanel'),
    tabs: $('helpTabs'),
    foundWrap: $('helpFoundWrap'),
    foundList: $('helpFoundList'),
    unreadyWrap: $('helpUnreadyWrap'),
    unreadyList: $('helpUnreadyList'),
    missing: $('helpMissing'),
    missingToggle: $('btnMissingAll'),
    missingAllWrap: $('missingAllWrap'),
    missingAll: $('helpMissingAll'),
    btnRescan: $('btnHelpRescan'),
    scanNoteWrap: $('scanNoteWrap'),
    scanNote: $('scanNote'),
    askForm: $('askWhyForm'),
    inputAsk: $('inputAskWhy'),
    btnAsk: $('btnAskWhy'),
    askWrap: $('askAnswerWrap'),
    askAnswer: $('askAnswer'),
    inputPath: $('inputHarnessPath'),
    btnBindPath: $('btnBindPath'),
    inputDir: $('inputScanDir'),
    btnAddDir: $('btnAddDir'),
    pathNoteWrap: $('pathNoteWrap'),
    pathNote: $('pathNote'),
    boundWrap: $('helpBoundWrap'),
    boundList: $('helpBoundList'),
    presetGrid: $('presetGrid'),
    apiFormWrap: $('apiFormWrap'),
    apiForm: $('apiForm'),
    endpointSummary: $('endpointSummary'),
    btnEditEndpoint: $('btnEditEndpoint'),
    endpointWrap: $('endpointWrap'),
    inputBase: $('inputApiBase'),
    inputModel: $('inputApiModel'),
    inputKey: $('inputApiKey'),
    btnToggleKey: $('btnToggleApiKey'),
    btnVerify: $('btnApiVerify'),
    keyNoteWrap: $('keyNoteWrap'),
    keyNote: $('keyNote'),
    providersWrap: $('helpProvidersWrap'),
    providerList: $('helpProviderList'),
  };

  function readyCountNow() {
    return Number((el.stage && el.stage.getAttribute('data-ai-ready')) || 0) || 0;
  }

  /** 卡片下方那一份只在接入页用：一个能用的 AI 都没有，或用户点了「没看到你装的 AI？」。工作台里它常驻在 AI 卡片中。 */
  function helpShouldShow() {
    var pane = paneOf(S.view);
    if (pane !== 'onboard') return false;
    return readyCountNow() === 0 || S.help.summoned;
  }

  function renderHelpVisibility() {
    if (!hx || !hx.wrap) return;
    var show = helpShouldShow();
    setShown(hx.wrap, show);
    setInert(hx.wrap, !show);
  }

  /** 平滑带进视野并把焦点交过去；等展开过渡走完再滚，避免和高度变化抢同一帧。 */
  function revealInView(node, focusNode, delay) {
    if (!node) return;
    setTimeout(
      function () {
        if (typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ block: 'nearest', behavior: prefersReduced() ? 'auto' : 'smooth' });
        }
        if (focusNode) focusSoft(focusNode);
      },
      prefersReduced() ? 0 : delay || 0,
    );
  }

  function openHelp() {
    if (!hx.panel) return;
    if (el.aiPicker && el.aiPicker.getAttribute('data-open') === 'true') closePicker(false);
    S.help.summoned = true;
    renderHelpVisibility();
    var inDash = paneOf(S.view) === 'status';
    revealInView(hx.panel, $('helpTab_' + S.help.tab), inDash ? 0 : MOTION.durLayout || 280);
  }

  function setMissingOpen(open) {
    S.help.missingOpen = Boolean(open);
    setShown(hx.missingAllWrap, S.help.missingOpen);
    setInert(hx.missingAllWrap, !S.help.missingOpen);
    if (hx.missingToggle) {
      hx.missingToggle.setAttribute('aria-expanded', S.help.missingOpen ? 'true' : 'false');
      var label = hx.missingToggle.querySelector('.missing-toggle-label');
      var text = S.help.missingOpen ? HELP.missingAllHide || '' : HELP.missingAll || '';
      if (label && label.textContent !== text) label.textContent = text;
    }
  }

  function selectHelpTab(key, moveFocus) {
    if (!hx.tabs || HELP_TABS.indexOf(key) === -1) return;
    var prev = S.help.tab;
    if (prev === key) return;
    hx.tabs.setAttribute('data-dir', HELP_TABS.indexOf(key) < HELP_TABS.indexOf(prev) ? 'back' : 'fwd');
    hx.tabs.setAttribute('data-tab', key);
    S.help.tab = key;
    HELP_TABS.forEach(function (name) {
      var tab = $('helpTab_' + name);
      var pane = $('helpPane_' + name);
      var on = name === key;
      if (tab) {
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
      }
      if (pane) {
        pane.hidden = !on;
        pane.classList.toggle('is-active', on);
      }
    });
    if (moveFocus) focusSoft($('helpTab_' + key));
  }

  function helpFieldNodes(input) {
    var wrap = input ? input.closest('.field') : null;
    return {
      wrap: wrap,
      errWrap: wrap ? wrap.querySelector('.reveal') : null,
      errNode: wrap ? wrap.querySelector('.field-error') : null,
    };
  }

  function helpFieldError(input, message) {
    var n = helpFieldNodes(input);
    if (!n.wrap) return;
    n.wrap.setAttribute('data-invalid', 'true');
    input.setAttribute('aria-invalid', 'true');
    if (n.errNode) n.errNode.textContent = message;
    setShown(n.errWrap, true);
    focusSoft(input);
    shake(input);
  }

  function helpClearError(input) {
    var n = helpFieldNodes(input);
    if (!n.wrap || n.wrap.getAttribute('data-invalid') !== 'true') return;
    n.wrap.removeAttribute('data-invalid');
    input.removeAttribute('aria-invalid');
    setShown(n.errWrap, false);
  }

  function makeNode(tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function makeHelpButton(label, busyLabel, extraClass) {
    var btn = makeNode('button', 'btn btn-secondary btn-small' + (extraClass ? ' ' + extraClass : ''));
    btn.type = 'button';
    var slot = makeNode('span', 'btn-slot');
    slot.appendChild(makeNode('span', 'btn-label', label));
    var busy = makeNode('span', 'btn-busy');
    busy.setAttribute('aria-hidden', 'true');
    busy.appendChild(makeNode('span', 'spinner'));
    busy.appendChild(doc.createTextNode(busyLabel || label));
    slot.appendChild(busy);
    btn.appendChild(slot);
    return btn;
  }

  function makeHelpItem(opts) {
    var li = makeNode('li', 'help-item');
    li.setAttribute('data-key', opts.key);
    li.setAttribute('data-state', opts.ready ? 'ready' : 'wait');
    var dot = makeNode('span', 'help-dot');
    dot.setAttribute('aria-hidden', 'true');
    li.appendChild(dot);
    var text = makeNode('span', 'help-item-text');
    text.appendChild(makeNode('span', 'help-item-name', opts.name));
    if (opts.desc) text.appendChild(makeNode('span', 'help-item-desc', opts.desc));
    if (opts.path) text.appendChild(makeNode('span', 'help-item-path', opts.path));
    li.appendChild(text);
    if (opts.button) li.appendChild(opts.button);
    return li;
  }

  /** 列表只在内容真的变了才重画，轮询时不会让行一闪一闪地重新进场。 */
  function patchList(list, wrap, items) {
    if (!list) return;
    var sig = items
      .map(function (it) {
        return it.sig;
      })
      .join('|');
    if (list.getAttribute('data-sig') !== sig) {
      var nodes = items.map(function (it) {
        return it.build();
      });
      if (typeof list.replaceChildren === 'function') list.replaceChildren.apply(list, nodes);
      else {
        while (list.firstChild) list.removeChild(list.firstChild);
        nodes.forEach(function (n) {
          list.appendChild(n);
        });
      }
      list.setAttribute('data-sig', sig);
    }
    if (wrap) {
      setShown(wrap, items.length > 0);
      setInert(wrap, items.length === 0);
    }
  }

  function harnessName(item) {
    return String((item && (item.label || item.name || item.id)) || '');
  }

  /** 装了但还没准备好：只说大白话，不把命令行甩给用户；能登录的给一个「打开登录窗口」按钮。 */
  function isBrokenHarness(item) {
    return /版本探测失败|没有响应|无响应|超时/.test(String((item && item.reason) || ''));
  }

  function canLaunchLogin(item) {
    if (isBrokenHarness(item)) return false;
    if (item && item.loginAction && item.loginAction.supported === false) return false;
    return true;
  }

  function describeUnready(item) {
    if (isBrokenHarness(item)) return HELP.unreadyBroken || '';
    if (!canLaunchLogin(item)) return HELP.unreadyManual || HELP.unreadyGeneric || '';
    return HELP.unreadyLogin || HELP.unreadyGeneric || '';
  }

  function launchLogin(btn) {
    if (!btn || isBusy(btn)) return;
    var id = String(btn.getAttribute('data-login-id') || '');
    if (!id) return;
    var item = (S.harnesses || []).filter(function (h) {
      return h && h.id === id;
    })[0];
    var name = harnessName(item) || id;
    setBusy(btn, true);
    showNote(hx.scanNoteWrap, hx.scanNote, '', '');
    apiPost('/api/launch-harness-login', { harnessId: id })
      .then(function (res) {
        setBusy(btn, false);
        showNote(hx.scanNoteWrap, hx.scanNote, 'success', fill(HELP.loginOpened, { name: name }), false);
        if (res && Array.isArray(res.harnesses)) afterHelpChange(res);
        focusSoft(hx.btnRescan);
      })
      .catch(function (err) {
        setBusy(btn, false);
        var msg = (err && err.status === 400 && err.message) || fill(HELP.loginFailed, { name: name });
        showNote(hx.scanNoteWrap, hx.scanNote, 'error', msg, true);
      });
  }

  function armRemove(btn, onConfirm) {
    btn.addEventListener('click', function () {
      if (isBusy(btn)) return;
      var label = btn.querySelector('.btn-label');
      if (btn.getAttribute('data-armed') !== 'true') {
        btn.setAttribute('data-armed', 'true');
        if (label) label.textContent = HELP.removeArmed || '';
        btn._armTimer = setTimeout(function () {
          btn.removeAttribute('data-armed');
          if (label) label.textContent = HELP.remove || '';
        }, REMOVE_ARM_MS);
        return;
      }
      if (btn._armTimer) clearTimeout(btn._armTimer);
      btn.removeAttribute('data-armed');
      if (label) label.textContent = HELP.remove || '';
      onConfirm();
    });
  }

  function removeHelpEntry(kind, id, btn, noteWrap, noteNode) {
    setBusy(btn, true);
    apiPost('/api/harnesses/custom', { action: 'remove', kind: kind, id: id })
      .then(function (res) {
        setBusy(btn, false);
        afterHelpChange(res);
        showNote(noteWrap, noteNode, 'info', HELP.removed || '', true);
      })
      .catch(function (err) {
        setBusy(btn, false);
        showNote(noteWrap, noteNode, 'error', (err && err.message) || HELP.removeFailed || '', true);
      });
  }

  function renderHelp() {
    if (!hx || !hx.wrap) return;
    var all = Array.isArray(S.harnesses) ? S.harnesses : [];
    var data = S.help.data || {};
    var found = Array.isArray(data.found) ? data.found : [];
    var foundIds = found.map(function (f) {
      return String(f.id || '');
    });

    patchList(
      hx.foundList,
      hx.foundWrap,
      found.map(function (f) {
        var name = harnessName(f);
        var path = String(f.path || '');
        return {
          sig: 'f:' + f.id + ':' + path,
          build: function () {
            var btn = makeHelpButton(HELP.foundBind, HELP.foundBinding);
            btn.addEventListener('click', function () {
              bindHarness({ harnessId: String(f.id || ''), path: path }, btn, hx.scanNoteWrap, hx.scanNote, null);
            });
            return makeHelpItem({ key: 'f_' + f.id, name: name, path: path, button: btn });
          },
        };
      }),
    );

    var unready = all.filter(function (h) {
      return h && h.installed && !h.ready;
    });
    patchList(
      hx.unreadyList,
      hx.unreadyWrap,
      unready.map(function (h) {
        var desc = describeUnready(h);
        return {
          sig: 'u:' + h.id + ':' + desc,
          build: function () {
            var btn = null;
            if (canLaunchLogin(h)) {
              btn = makeHelpButton(HELP.loginBtn, HELP.loginBusy);
              btn.setAttribute('data-login-id', String(h.id || ''));
            }
            return makeHelpItem({ key: 'u_' + h.id, name: harnessName(h), desc: desc, button: btn });
          },
        };
      }),
    );

    if (hx.missing) {
      var missing = all
        .filter(function (h) {
          return h && !h.installed && foundIds.indexOf(String(h.id || '')) === -1;
        })
        .map(harnessName)
        .filter(Boolean);
      var text = '';
      var many = missing.length > 5;
      if (missing.length > 0) {
        var shown = missing.slice(0, 5).join('、');
        text = fill(HELP.missingLine, {
          names: many ? fill(HELP.missingMore, { names: shown, n: missing.length }) : shown,
        });
      } else if (unready.length === 0 && found.length === 0 && all.length > 0) {
        text = HELP.allReady || '';
      }
      if (hx.missing.textContent !== text) hx.missing.textContent = text;
      // 没装的完整名单是低频信息：超过 5 个才给「看全部」，默认收着
      var fullText = many ? missing.join('、') : '';
      if (hx.missingAll && hx.missingAll.textContent !== fullText) hx.missingAll.textContent = fullText;
      if (hx.missingToggle) hx.missingToggle.hidden = !many;
      if (!many && S.help.missingOpen) setMissingOpen(false);
    }

    var bound = [];
    (Array.isArray(data.bindings) ? data.bindings : []).forEach(function (b) {
      bound.push({ kind: 'binding', id: String(b.id || b.harnessId || ''), name: harnessName(b), path: String(b.path || ''), ready: Boolean(b.ready) });
    });
    (Array.isArray(data.extraDirs) ? data.extraDirs : []).forEach(function (d) {
      var dir = typeof d === 'string' ? d : String((d && d.dir) || '');
      var id = typeof d === 'string' ? d : String((d && (d.id || d.dir)) || '');
      if (dir) bound.push({ kind: 'dir', id: id, name: HELP.dirLabel || '', path: dir, ready: true });
    });
    patchList(
      hx.boundList,
      hx.boundWrap,
      bound.map(function (b) {
        return {
          sig: b.kind + ':' + b.id + ':' + b.path + ':' + b.ready,
          build: function () {
            var btn = makeHelpButton(HELP.remove, HELP.remove, 'help-remove');
            armRemove(btn, function () {
              removeHelpEntry(b.kind, b.id, btn, hx.pathNoteWrap, hx.pathNote);
            });
            return makeHelpItem({ key: b.kind + '_' + b.id, name: b.name, path: b.path, ready: b.ready, button: btn });
          },
        };
      }),
    );

    var providers = Array.isArray(data.providers) ? data.providers : [];
    patchList(
      hx.providerList,
      hx.providersWrap,
      providers.map(function (p) {
        var model = String(p.model || '');
        var desc = model ? model + '，' + (HELP.keySaved || '') : HELP.keySaved || '';
        return {
          sig: 'p:' + p.id + ':' + model + ':' + Boolean(p.ready),
          build: function () {
            var btn = makeHelpButton(HELP.remove, HELP.remove, 'help-remove');
            armRemove(btn, function () {
              removeHelpEntry('provider', String(p.id || ''), btn, hx.keyNoteWrap, hx.keyNote);
            });
            return makeHelpItem({ key: 'p_' + p.id, name: harnessName(p), desc: desc, ready: p.ready !== false, button: btn });
          },
        };
      }),
    );
  }

  /** 新增或删除后：服务端给了新列表就直接用，没给就强制重扫一次。 */
  function afterHelpChange(res) {
    if (res && res.harnessHelp) S.help.data = res.harnessHelp;
    if (res && Array.isArray(res.harnesses)) {
      renderHarnesses(res.harnesses, S.selectedHarness);
      renderHelp();
      renderHelpVisibility();
      return Promise.resolve();
    }
    renderHelp();
    return loadState(true);
  }

  function bindHarness(payload, btn, noteWrap, noteNode, input) {
    if (isBusy(btn)) return;
    setBusy(btn, true);
    showNote(noteWrap, noteNode, '', '');
    apiPost('/api/harnesses/custom', { action: 'bind', harnessId: payload.harnessId || '', path: payload.path })
      .then(function (res) {
        setBusy(btn, false);
        var entry = (res && res.entry) || {};
        var name = harnessName(entry) || payload.path;
        if (entry.ready === false) {
          showNote(noteWrap, noteNode, 'info', fill(HELP.bindPending, { msg: String(entry.message || entry.reason || '') }), false);
        } else {
          showNote(noteWrap, noteNode, 'success', fill(HELP.bindOk, { name: name }), true);
          if (input) input.value = '';
        }
        afterHelpChange(res);
      })
      .catch(function (err) {
        setBusy(btn, false);
        var msg = (err && err.message) || HELP.bindFailed || '';
        if (input) helpFieldError(input, msg);
        else showNote(noteWrap, noteNode, 'error', msg, true);
      });
  }

  function cleanPathInput(value) {
    return String(value || '')
      .trim()
      .replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '')
      .trim();
  }

  function submitAskWhy(evt) {
    if (evt) evt.preventDefault();
    if (!hx.inputAsk || isBusy(hx.btnAsk)) return;
    var name = hx.inputAsk.value.trim();
    if (!name) {
      helpFieldError(hx.inputAsk, HELP.askEmpty || '');
      return;
    }
    setBusy(hx.btnAsk, true);
    apiPost('/api/harnesses/ask-why', { name: name })
      .then(function (res) {
        setBusy(hx.btnAsk, false);
        var answer = String((res && (res.answer || res.message)) || '').trim();
        hx.askAnswer.textContent = answer || HELP.askFailed || '';
        hx.askAnswer.setAttribute('data-tone', answer ? 'info' : 'error');
        setShown(hx.askWrap, true);
      })
      .catch(function () {
        setBusy(hx.btnAsk, false);
        hx.askAnswer.textContent = HELP.askFailed || '';
        hx.askAnswer.setAttribute('data-tone', 'error');
        setShown(hx.askWrap, true);
      });
  }

  function findPreset(id) {
    for (var i = 0; i < API_PRESETS.length; i += 1) {
      if (API_PRESETS[i].id === id) return API_PRESETS[i];
    }
    return null;
  }

  function setEndpointManual(manual) {
    S.help.endpointManual = manual;
    if (hx.apiForm) hx.apiForm.setAttribute('data-endpoint', manual ? 'manual' : 'auto');
    setShown(hx.endpointWrap, manual);
    setInert(hx.endpointWrap, !manual);
  }

  function choosePreset(id) {
    var preset = findPreset(id);
    if (!preset) return;
    S.help.preset = id;
    if (hx.inputBase) hx.inputBase.value = preset.baseUrl || '';
    if (hx.inputModel) hx.inputModel.value = preset.model || '';
    [hx.inputBase, hx.inputModel, hx.inputKey].forEach(helpClearError);
    setEndpointManual(!preset.baseUrl);
    setShown(hx.apiFormWrap, true);
    setInert(hx.apiFormWrap, false);
    showNote(hx.keyNoteWrap, hx.keyNote, '', '');
    focusSoft(preset.baseUrl ? hx.inputKey : hx.inputBase);
  }

  /** 只放行 https 与本机地址；真正的拦截在服务端，这里只是提前说清楚。 */
  function isLoopbackBaseUrl(value) {
    var text = String(value || '').trim();
    return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(text);
  }

  function isAllowedBaseUrl(value) {
    var text = String(value || '').trim();
    if (/^https:\/\/[^\s/]+/i.test(text)) return true;
    return isLoopbackBaseUrl(text);
  }

  function submitApiProvider() {
    if (isBusy(hx.btnVerify)) return;
    var preset = findPreset(S.help.preset);
    if (!preset) return;
    var base = hx.inputBase ? hx.inputBase.value.trim() : '';
    var model = hx.inputModel ? hx.inputModel.value.trim() : '';
    var key = hx.inputKey ? hx.inputKey.value.trim() : '';
    if (!isAllowedBaseUrl(base)) {
      setEndpointManual(true);
      helpFieldError(hx.inputBase, HELP.baseInvalid || '');
      return;
    }
    if (!model) {
      setEndpointManual(true);
      helpFieldError(hx.inputModel, HELP.modelEmpty || '');
      return;
    }
    var keyOptional = preset.requiresApiKey === false || isLoopbackBaseUrl(base);
    if (!key && !keyOptional) {
      helpFieldError(hx.inputKey, HELP.keyEmpty || '');
      return;
    }
    setBusy(hx.btnVerify, true);
    apiPost('/api/harnesses/custom', {
      action: 'add-api',
      presetId: preset.id,
      label: preset.label,
      baseUrl: base,
      model: model,
      apiKey: key,
    })
      .then(function (res) {
        setBusy(hx.btnVerify, false);
        // 密钥只在这一次请求里出现：成功后立即清空，界面上不留任何痕迹
        hx.inputKey.value = '';
        var entry = (res && res.entry) || {};
        showNote(hx.keyNoteWrap, hx.keyNote, 'success', fill(HELP.addOk, { name: harnessName(entry) || preset.label }), true);
        afterHelpChange(res);
      })
      .catch(function (err) {
        setBusy(hx.btnVerify, false);
        helpFieldError(hx.inputKey, (err && err.message) || HELP.addFailed || '');
      });
  }

  function bindHelpEvents() {
    if (!hx.wrap) return;
    var isMac = /Mac|Linux|X11/i.test(String((win.navigator && (win.navigator.platform || win.navigator.userAgent)) || ''));
    if (isMac) {
      if (hx.inputPath) hx.inputPath.placeholder = HELP.pathPlaceholderMac || '';
      if (hx.inputDir) hx.inputDir.placeholder = HELP.dirPlaceholderMac || '';
    }

    if (hx.missingToggle) {
      hx.missingToggle.addEventListener('click', function () {
        setMissingOpen(!S.help.missingOpen);
      });
    }

    // 「打开登录窗口」：清单可能是首帧直出的，用事件委托，不管谁画的都能点
    if (hx.unreadyList) {
      hx.unreadyList.addEventListener('click', function (evt) {
        var btn = evt.target && evt.target.closest ? evt.target.closest('[data-login-id]') : null;
        if (btn) launchLogin(btn);
      });
    }

    Array.prototype.slice.call(doc.querySelectorAll('[data-help-open]')).forEach(function (link) {
      link.addEventListener('click', function (evt) {
        evt.stopPropagation();
        openHelp();
      });
    });

    if (hx.tabs) {
      hx.tabs.addEventListener('click', function (evt) {
        var tab = evt.target && evt.target.closest ? evt.target.closest('[data-tab]') : null;
        if (tab && tab !== hx.tabs) selectHelpTab(tab.getAttribute('data-tab'), false);
      });
      // 方向键在页签间移动并直接切换，Home / End 跳到两头
      hx.tabs.addEventListener('keydown', function (evt) {
        var idx = HELP_TABS.indexOf(S.help.tab);
        var next = -1;
        if (evt.key === 'ArrowRight') next = (idx + 1) % HELP_TABS.length;
        else if (evt.key === 'ArrowLeft') next = (idx + HELP_TABS.length - 1) % HELP_TABS.length;
        else if (evt.key === 'Home') next = 0;
        else if (evt.key === 'End') next = HELP_TABS.length - 1;
        if (next === -1) return;
        evt.preventDefault();
        selectHelpTab(HELP_TABS[next], true);
      });
    }

    if (hx.btnRescan) {
      hx.btnRescan.addEventListener('click', function () {
        rescan(hx.btnRescan);
      });
    }

    if (hx.askForm) hx.askForm.addEventListener('submit', submitAskWhy);
    if (hx.btnAsk) hx.btnAsk.addEventListener('click', submitAskWhy);

    [hx.inputAsk, hx.inputPath, hx.inputDir, hx.inputBase, hx.inputModel, hx.inputKey].forEach(function (input) {
      if (!input) return;
      input.addEventListener('input', function () {
        helpClearError(input);
      });
    });

    if (hx.btnBindPath) {
      hx.btnBindPath.addEventListener('click', function () {
        var path = cleanPathInput(hx.inputPath && hx.inputPath.value);
        if (!path) {
          helpFieldError(hx.inputPath, HELP.pathEmpty || '');
          return;
        }
        hx.inputPath.value = path;
        bindHarness({ harnessId: '', path: path }, hx.btnBindPath, hx.pathNoteWrap, hx.pathNote, hx.inputPath);
      });
    }

    if (hx.btnAddDir) {
      hx.btnAddDir.addEventListener('click', function () {
        if (isBusy(hx.btnAddDir)) return;
        var dir = cleanPathInput(hx.inputDir && hx.inputDir.value);
        if (!dir) {
          helpFieldError(hx.inputDir, HELP.dirEmpty || '');
          return;
        }
        setBusy(hx.btnAddDir, true);
        apiPost('/api/harnesses/custom', { action: 'add-dir', dir: dir })
          .then(function (res) {
            setBusy(hx.btnAddDir, false);
            hx.inputDir.value = '';
            showNote(hx.pathNoteWrap, hx.pathNote, 'success', (res && res.message) || HELP.dirAdded || '', true);
            afterHelpChange(res);
          })
          .catch(function (err) {
            setBusy(hx.btnAddDir, false);
            helpFieldError(hx.inputDir, (err && err.message) || HELP.bindFailed || '');
          });
      });
    }

    if (hx.presetGrid) {
      hx.presetGrid.addEventListener('change', function (evt) {
        var target = evt.target;
        if (target && target.name === 'apiPreset' && target.checked) choosePreset(target.value);
      });
    }

    if (hx.btnEditEndpoint) {
      hx.btnEditEndpoint.addEventListener('click', function () {
        setEndpointManual(true);
        focusSoft(hx.inputBase);
      });
    }

    if (hx.btnToggleKey && hx.inputKey) {
      hx.btnToggleKey.addEventListener('click', function () {
        var hidden = hx.inputKey.type === 'password';
        hx.inputKey.type = hidden ? 'text' : 'password';
        hx.btnToggleKey.textContent = hidden ? HELP.keyHide || '' : HELP.keyShow || '';
        hx.btnToggleKey.setAttribute('aria-pressed', hidden ? 'true' : 'false');
      });
    }

    if (hx.btnVerify) hx.btnVerify.addEventListener('click', submitApiProvider);
    if (hx.inputKey) {
      hx.inputKey.addEventListener('keydown', function (evt) {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          submitApiProvider();
        }
      });
    }
    [
      [hx.inputPath, hx.btnBindPath],
      [hx.inputDir, hx.btnAddDir],
    ].forEach(function (pair) {
      if (!pair[0] || !pair[1]) return;
      pair[0].addEventListener('keydown', function (evt) {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          pair[1].click();
        }
      });
    });
  }

  /** 首屏骨架还没露面（360ms 内）就读到了状态：直接落位，不让人看到骨架闪一下。 */
  function bootCanSettleInstantly() {
    if (S.view !== 'boot') return false;
    var perf = win.performance;
    return Boolean(perf && typeof perf.now === 'function' && perf.now() < BOOT_INSTANT_MS);
  }

  function decideView() {
    if (S.rebind) return;
    var configured = Boolean(S.settings && S.settings.configured);
    var instant = bootCanSettleInstantly();
    if (configured) {
      var target = S.running ? 'running' : 'paused';
      if (paneOf(S.view) === 'onboard') {
        if (userIsTyping()) return;
        abandonQr();
      }
      if (S.view !== target) setView(target, { instant: instant });
      else if (paneOf(S.view) === 'status') renderStatus();
      return;
    }
    if (S.view === 'boot' || paneOf(S.view) === 'status') {
      setView(PREFILL_APP_ID ? 'manual' : 'qr', { instant: instant });
    }
  }

  function scheduleStatePoll(delay) {
    if (S.stateTimer) clearTimeout(S.stateTimer);
    S.stateTimer = 0;
    if (doc.hidden || S.serverGone) return;
    var base = S.owner && S.owner.pending ? PAIR_POLL_MS : STATE_POLL_MS;
    var wait = typeof delay === 'number' ? delay : base + Math.min(30000, S.stateFailures * 4000);
    S.stateTimer = setTimeout(function () {
      loadState(false);
    }, wait);
  }

  // 「换个浏览器打开」：取带本机令牌的本页链接放进剪贴板；剪贴板不可用时把链接直接显示出来可手动复制。
  function showCopyLinkNote(text, url) {
    if (!el.copyLinkNote) return;
    el.copyLinkNote.textContent = text;
    if (url) {
      var code = document.createElement('code');
      code.className = 'copy-link-url';
      code.textContent = url;
      el.copyLinkNote.appendChild(document.createElement('br'));
      el.copyLinkNote.appendChild(code);
    }
    setShown(el.copyLinkWrap, true);
    clearTimeout(S.copyLinkTimer);
    S.copyLinkTimer = setTimeout(function () {
      setShown(el.copyLinkWrap, false);
    }, url ? 30000 : 6000);
  }

  if (el.copyLinkBtn) {
    el.copyLinkBtn.addEventListener('click', function () {
      apiGet('/api/setup-link')
        .then(function (data) {
          var url = data && data.url ? String(data.url) : '';
          if (!url) throw new Error('no url');
          var copied =
            navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
              ? navigator.clipboard.writeText(url)
              : Promise.reject(new Error('no clipboard'));
          return copied.then(
            function () {
              showCopyLinkNote('已复制，粘贴到另一个浏览器的地址栏打开就行（只在这台电脑上有效）。', '');
            },
            function () {
              showCopyLinkNote('复制没成功，手动复制下面这行，粘贴到另一个浏览器（只在这台电脑上有效）：', url);
            }
          );
        })
        .catch(function () {
          showCopyLinkNote('没拿到链接，刷新一下本页再试。', '');
        });
    });
  }

  // 一句话 + 一个直达链接；链接用 DOM 拼，不拼 HTML 字符串。
  function fillReadinessLine(node, text, href, linkText) {
    if (!node) return;
    node.textContent = text;
    if (href && /^https:\/\/open\.(feishu\.cn|larksuite\.com)\//.test(href)) {
      var a = document.createElement('a');
      a.className = 'link-btn';
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = ' ' + linkText + ' ↗';
      node.appendChild(a);
    }
    node.hidden = false;
  }

  // 负责人去开放平台开通权限、改可用范围后回到本页：提示还在的话重新查一次（跳过服务端缓存）。
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (!el.readinessWrap || !el.readinessWrap.classList.contains('is-shown')) return;
    if (S.readinessRefreshAt && Date.now() - S.readinessRefreshAt < 5000) return;
    S.readinessRefreshAt = Date.now();
    apiGet('/api/feishu/readiness?refresh=1').then(renderReadiness).catch(function () {});
  });

  function renderReadiness(r) {
    if (!el.readinessWrap) return;
    var missing = r && r.ok && Array.isArray(r.missingScopes) ? r.missingScopes : [];
    var onlyFew = Boolean(r && r.ok && r.visibleOnlyFew);
    if (el.readinessScopes) el.readinessScopes.hidden = true;
    if (el.readinessRange) el.readinessRange.hidden = true;
    if (missing.length > 0) {
      var labels = missing.map(function (m) { return m.label || m.scope; }).join('、');
      fillReadinessLine(el.readinessScopes, '还没开通：' + labels + '。开通后在页面上点一次发布就生效。', r.authUrl, '去开通');
    }
    if (onlyFew) {
      fillReadinessLine(
        el.readinessRange,
        '现在只有你自己能用。新建一个版本，把「可用范围」改成同事所在的部门，保存并发布（可能要管理员点通过）。',
        r.versionUrl,
        '去改可用范围'
      );
    }
    if (el.readinessTitle) {
      el.readinessTitle.textContent = onlyFew ? '还差一步，同事才能在群里用' : '还差几项权限';
    }
    setShown(el.readinessWrap, missing.length > 0 || onlyFew);
  }

  function loadState(forceRefresh) {
    if (S.stateInFlight || S.serverGone) return Promise.resolve();
    S.stateInFlight = true;
    return apiGet('/api/state' + (forceRefresh ? '?refresh=1' : ''))
      .then(function (data) {
        S.stateFailures = 0;
        S.settings = data.settings || {};
        S.service = data.service || {};
        S.configured = Boolean(S.settings.configured);
        S.running = Boolean(S.service.running);
        if (!S.running) S.seedStartedAt = 0;
        if (!S.selectedHarness || (!S.dirty.harness && S.settings.defaultHarness)) {
          S.selectedHarness = S.settings.defaultHarness || data.recommendedHarness || S.selectedHarness || '';
        }
        applySettingsToInputs(S.settings);
        var autoSupported =
          data.autostartSupported !== undefined
            ? Boolean(data.autostartSupported)
            : S.service.autostartSupported !== undefined
              ? Boolean(S.service.autostartSupported)
              : true;
        var autoEnabled =
          data.autostartEnabled !== undefined
            ? Boolean(data.autostartEnabled)
            : S.service.autostartEnabled !== undefined
              ? Boolean(S.service.autostartEnabled)
              : S.service.autoStartOnBoot !== undefined
                ? Boolean(S.service.autoStartOnBoot)
                : S.autostartBaseline;
        if (el.autostartRow) el.autostartRow.hidden = !autoSupported;
        if (el.inputAutostart) {
          el.inputAutostart.disabled = !autoSupported;
          if (!S.dirty.autostart) {
            el.inputAutostart.checked = Boolean(autoEnabled);
            S.autostartBaseline = Boolean(autoEnabled);
          }
        }
        renderHarnesses(data.harnesses || [], S.selectedHarness);
        renderTunnel(data.tunnel || {});
        if (data.doubaoLocalSkill) renderLocalSkill(data.doubaoLocalSkill);
        if (data.accessMode) applyAccessMode(data.accessMode);
        if (data.owner) applyOwner(data.owner);
        if (data.harnessHelp) S.help.data = data.harnessHelp;
        decideView();
        renderHelp();
        renderHelpVisibility();
        if (S.configured && S.running && !S.readinessRequested) {
          S.readinessRequested = true;
          apiGet('/api/feishu/readiness')
            .then(renderReadiness)
            .catch(function () {
              S.readinessRequested = false;
            });
        }
      })
      .catch(function () {
        S.stateFailures += 1;
        if (S.view === 'boot' && S.stateFailures >= 2) {
          setView(PREFILL_APP_ID ? 'manual' : 'qr');
        }
        if (paneOf(S.view) === 'status') {
          showNote(el.statusNoteWrap, el.statusNote, 'error', COPY.stateLoadFailed || '', true);
        }
      })
      .then(function () {
        S.stateInFlight = false;
        scheduleStatePoll(S.view === 'boot' ? 1500 : undefined);
      });
  }

  /* ------------------------------------------------------------------ */
  /* 原位二次确认（T09）                                                  */
  /* ------------------------------------------------------------------ */

  var arms = [];

  function setupArm(armEl, onConfirm) {
    if (!armEl) return;
    var btn = armEl.querySelector('.arm-btn');
    var cancel = armEl.querySelector('.arm-cancel');
    var idleLabel = armEl.querySelector('.arm-label-idle');
    var armedLabel = armEl.querySelector('.arm-label-armed');
    var progress = armEl.querySelector('.arm-progress');
    var progressAnim = null;
    var timer = 0;

    function dropProgress() {
      if (!progressAnim) return;
      try {
        progressAnim.cancel();
      } catch (_) {}
      progressAnim = null;
    }

    function disarm() {
      if (timer) clearTimeout(timer);
      timer = 0;
      if (armEl.getAttribute('data-armed') !== 'true') return;
      armEl.setAttribute('data-armed', 'false');
      if (cancel) cancel.tabIndex = -1;
      if (!isBusy(btn)) btn.removeAttribute('aria-label');
      // 倒计时条冻结在当前帧随透明度淡出，淡完再释放动画，不留任何临时样式
      var frozen = progressAnim;
      if (frozen) {
        try {
          frozen.pause();
        } catch (_) {}
        setTimeout(function () {
          if (frozen === progressAnim && armEl.getAttribute('data-armed') !== 'true') dropProgress();
        }, (MOTION.durQuick || 160) + 40);
      }
    }

    function arm() {
      disarmAll();
      armEl.setAttribute('data-armed', 'true');
      if (cancel) cancel.tabIndex = 0;
      if (armedLabel) btn.setAttribute('aria-label', armedLabel.textContent.trim());
      // 每次进入待确认都从满格起步，和下面的自动收回计时器共用同一个时长
      dropProgress();
      if (progress && !prefersReduced() && typeof progress.animate === 'function') {
        progressAnim = progress.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], {
          duration: MOTION.armMs || 3500,
          easing: 'linear',
          fill: 'forwards',
        });
      }
      timer = setTimeout(disarm, MOTION.armMs || 3500);
    }

    btn.addEventListener('click', function (evt) {
      evt.stopPropagation();
      if (isBusy(btn)) return;
      if (armEl.getAttribute('data-armed') !== 'true') {
        arm();
        return;
      }
      disarm();
      setBusy(btn, true);
      Promise.resolve()
        .then(onConfirm)
        .catch(function () {})
        .then(function () {
          setBusy(btn, false);
          if (idleLabel) btn.removeAttribute('aria-label');
        });
    });

    if (cancel) {
      cancel.addEventListener('click', function (evt) {
        evt.stopPropagation();
        disarm();
        focusSoft(btn);
      });
    }

    arms.push({ el: armEl, disarm: disarm });
  }

  function disarmAll(except) {
    arms.forEach(function (a) {
      if (a.el !== except) a.disarm();
    });
  }

  /* ------------------------------------------------------------------ */
  /* 复制成功原位确认（T07）                                               */
  /* ------------------------------------------------------------------ */

  function copyToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = doc.createElement('textarea');
      ta.value = text;
      ta.className = 'sr-copy-helper';
      ta.setAttribute('readonly', '');
      doc.body.appendChild(ta);
      ta.select();
      var ok = false;
      try {
        ok = doc.execCommand('copy');
      } catch (_) {}
      ta.remove();
      if (ok) resolve();
      else reject(new Error('copy_failed'));
    });
  }

  function flashCopied(btn) {
    if (!btn) return;
    var wasCopied = btn.getAttribute('data-copied') === 'true';
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    btn.setAttribute('data-copied', 'true');
    btn.setAttribute('aria-label', COPY.copied || '');
    if (wasCopied && !prefersReduced() && typeof btn.animate === 'function') {
      btn.animate([{ transform: 'scale(0.97)' }, { transform: 'scale(1)' }], {
        duration: 160,
        easing: MOTION.easeOutQuart || 'ease-out',
      });
    }
    btn._copyTimer = setTimeout(function () {
      btn.setAttribute('data-copied', 'false');
      btn.removeAttribute('aria-label');
      btn._copyTimer = 0;
    }, MOTION.copyHoldMs || 1800);
  }

  /* ------------------------------------------------------------------ */
  /* 折叠抽屉（T08）                                                      */
  /* ------------------------------------------------------------------ */

  function setFold(fold, open) {
    if (!fold) return;
    var trigger = fold.querySelector('.fold-trigger');
    var inner = fold.querySelector('.fold-inner');
    fold.classList.toggle('is-open', open);
    if (trigger) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    setInert(inner, !open);
  }

  Array.prototype.slice.call(doc.querySelectorAll('.fold')).forEach(function (fold) {
    var trigger = fold.querySelector('.fold-trigger');
    if (!trigger) return;
    trigger.addEventListener('click', function () {
      setFold(fold, !fold.classList.contains('is-open'));
    });
  });

  /* ------------------------------------------------------------------ */
  /* 飞书版本切换（默认国内，右上角低调切换）                               */
  /* ------------------------------------------------------------------ */

  function setDomain(domain, userAction) {
    var radio = doc.querySelector('input[name="domain"][value="' + domain + '"]');
    if (radio) radio.checked = true;
    if (el.btnDomainToggle) {
      el.btnDomainToggle.setAttribute('data-domain', domain);
      el.btnDomainToggle.textContent = domain === 'lark' ? COPY.domainToFeishu || '' : COPY.domainToLark || '';
    }
    updateConsoleLink();
    if (userAction) {
      S.dirty.domain = true;
      if (S.view === 'qr') startQr();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 事件绑定                                                             */
  /* ------------------------------------------------------------------ */

  if (el.btnDomainToggle) {
    el.btnDomainToggle.addEventListener('click', function () {
      setDomain(getDomain() === 'lark' ? 'feishu' : 'lark', true);
    });
  }

  if (el.btnToManual) {
    el.btnToManual.addEventListener('click', function () {
      setView('manual');
    });
  }

  if (el.btnBackToQr) {
    el.btnBackToQr.addEventListener('click', function () {
      setView('qr');
      focusSoft(el.qrBrowserBtn && el.qrBrowserBtn.getAttribute('aria-disabled') !== 'true' ? el.qrBrowserBtn : el.btnToManual);
    });
  }

  if (el.btnQrRefresh) {
    el.btnQrRefresh.addEventListener('click', function () {
      startQr({ forceRefresh: true });
    });
  }

  if (el.qrBrowserBtn) {
    el.qrBrowserBtn.addEventListener('click', function (evt) {
      if (el.qrBrowserBtn.getAttribute('aria-disabled') === 'true') evt.preventDefault();
    });
  }

  if (el.btnToggleSecret) {
    el.btnToggleSecret.addEventListener('click', function () {
      var hidden = el.inputAppSecret.type === 'password';
      el.inputAppSecret.type = hidden ? 'text' : 'password';
      el.btnToggleSecret.textContent = hidden ? COPY.secretHide || '' : COPY.secretShow || '';
      el.btnToggleSecret.setAttribute('aria-pressed', hidden ? 'true' : 'false');
    });
  }

  [
    ['appId', el.inputAppId],
    ['appSecret', el.inputAppSecret],
  ].forEach(function (pair) {
    var field = pair[0];
    var input = pair[1];
    if (!input) return;
    input.addEventListener('paste', function (evt) {
      handlePaste(field, evt);
    });
    input.addEventListener('input', function () {
      markTouched(field);
      clearFieldError(field);
      if (field === 'appId') updateConsoleLink();
    });
    input.addEventListener('blur', function () {
      var cleaned = cleanToken(input.value);
      if (cleaned !== input.value) input.value = cleaned;
      if (field === 'appId') updateConsoleLink();
    });
  });

  if (el.credentialsForm) el.credentialsForm.addEventListener('submit', submitCredentials);

  if (el.inputTargetRepo) {
    el.inputTargetRepo.addEventListener('input', function () {
      markTouched('targetRepo');
    });
  }

  Array.prototype.slice.call(doc.querySelectorAll('input[name="dmMode"]')).forEach(function (radio) {
    radio.addEventListener('change', function () {
      S.dirty.dmMode = true;
    });
  });

  Array.prototype.slice.call(doc.querySelectorAll('[data-picker-trigger]')).forEach(function (trigger) {
    trigger.addEventListener('click', function (evt) {
      evt.stopPropagation();
      openPicker(trigger);
    });
  });

  [el.harnessChips, el.harnessChipsMain].forEach(function (grid) {
    if (!grid) return;
    grid.addEventListener('click', function (evt) {
      var chip = evt.target && evt.target.closest ? evt.target.closest('[data-harness-id]') : null;
      if (!chip) return;
      S.dirty.harness = true;
      chooseHarness(chip.getAttribute('data-harness-id'));
    });
  });

  // 顶部「换一个」：平滑带到下方的 AI 卡片，焦点落在正在用的那个上
  Array.prototype.slice.call(doc.querySelectorAll('[data-jump]')).forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = $(btn.getAttribute('data-jump'));
      if (!target) return;
      var focusNode = target.querySelector('[aria-checked="true"]') || target.querySelector('.chip') || target;
      revealInView(target, focusNode, 0);
    });
  });

  function rescan(btn) {
    if (isBusy(btn)) return;
    setBusy(btn, true);
    var original = btn ? btn.textContent : '';
    if (btn && !btn.querySelector('.btn-slot')) btn.textContent = COPY.aiRescanning || '';
    loadState(true).then(function () {
      setBusy(btn, false);
      if (btn && !btn.querySelector('.btn-slot')) btn.textContent = original;
    });
  }

  if (el.btnRefreshState) {
    el.btnRefreshState.addEventListener('click', function (evt) {
      evt.stopPropagation();
      rescan(el.btnRefreshState);
    });
  }

  if (el.btnAiNoneRescan) {
    el.btnAiNoneRescan.addEventListener('click', function () {
      rescan(el.btnAiNoneRescan);
    });
  }

  if (el.btnRestart) {
    el.btnRestart.addEventListener('click', function () {
      if (isBusy(el.btnRestart)) return;
      setBusy(el.btnRestart, true);
      apiPost('/api/service/restart', { autostart: getAutostart() })
        .then(function (res) {
          setBusy(el.btnRestart, false);
          if (res.settings) S.settings = res.settings;
          S.service = res.service || {};
          S.running = Boolean(S.service.running);
          S.connectedAt = Date.now();
          S.seedStartedAt = 0;
          setView(S.running ? 'running' : 'paused');
          if (!S.running) showNote(el.statusNoteWrap, el.statusNote, 'error', COPY.resumeFailed || '', true);
        })
        .catch(function () {
          setBusy(el.btnRestart, false);
          showNote(el.statusNoteWrap, el.statusNote, 'error', COPY.resumeFailed || '', true);
          shake(el.btnRestart);
        });
    });
  }

  setupArm(el.armPause, function () {
    return apiPost('/api/service/stop', {})
      .then(function (res) {
        if (res.settings) S.settings = res.settings;
        S.service = res.service || {};
        S.running = Boolean(S.service.running);
        setView(S.running ? 'running' : 'paused');
      })
      .catch(function () {
        showNote(el.dangerNoteWrap, el.dangerNote, 'error', COPY.pauseFailed || '', true);
      });
  });

  setupArm(el.armUninstall, function () {
    return apiPost('/api/service/uninstall', {})
      .then(function (res) {
        if (res.settings) S.settings = res.settings;
        S.service = res.service || {};
        S.running = false;
        S.autostartBaseline = false;
        delete S.dirty.autostart;
        if (el.inputAutostart) el.inputAutostart.checked = false;
        setView('paused');
        showNote(el.dangerNoteWrap, el.dangerNote, 'success', (res && res.message) || COPY.uninstalled || '', true);
        showNote(el.statusNoteWrap, el.statusNote, 'info', (res && res.message) || COPY.uninstalled || '', true);
      })
      .catch(function (err) {
        if (err && !err.status) {
          // 后台退出时浏览器会断开连接：这正是停好了的样子，按成功说，别吓人
          S.serverGone = true;
          S.running = false;
          if (S.stateTimer) clearTimeout(S.stateTimer);
          S.stateTimer = 0;
          setView('paused');
          showNote(el.dangerNoteWrap, el.dangerNote, 'success', COPY.uninstallOffline || '', false);
          showNote(el.statusNoteWrap, el.statusNote, 'info', COPY.uninstallOffline || '', false);
          return;
        }
        showNote(el.dangerNoteWrap, el.dangerNote, 'error', COPY.uninstallFailed || '', true);
      });
  });

  if (el.inputAutostart) {
    el.inputAutostart.addEventListener('change', function () {
      S.dirty.autostart = true;
    });
  }

  if (el.btnLocalSkillInstall) {
    el.btnLocalSkillInstall.addEventListener('click', function () {
      var btn = el.btnLocalSkillInstall;
      if (isBusy(btn)) return;
      setBusy(btn, true);
      showNote(el.localNoteWrap, el.localNote, '', '');
      apiPost('/api/doubao/local-skill', {})
        .then(function (res) {
          setBusy(btn, false);
          var info = readLocalSkill(res) || { installed: true };
          renderLocalSkill(info);
          if (!info.installed) {
            showNote(el.localNoteWrap, el.localNote, 'error', DOUBAO.localFailed || '', true);
            return;
          }
          focusSoft(el.btnLocalSkillRemove || $('btnLocalSkillRemove'));
        })
        .catch(function (err) {
          setBusy(btn, false);
          showNote(el.localNoteWrap, el.localNote, 'error', (err && err.status && err.status !== 404 && err.message) || DOUBAO.localFailed || '', true);
          shake(btn);
        });
    });
  }

  // 还没连飞书时的入口：同一个安装接口；没配飞书机器人时后台会自动只开豆包通道
  if (el.btnOnboardLocalInstall) {
    el.btnOnboardLocalInstall.addEventListener('click', function () {
      var btn = el.btnOnboardLocalInstall;
      if (isBusy(btn)) return;
      setBusy(btn, true);
      showNote(el.onboardNoteWrap, el.onboardNote, '', '');
      apiPost('/api/doubao/local-skill', {})
        .then(function (res) {
          setBusy(btn, false);
          var info = readLocalSkill(res) || { installed: true };
          renderLocalSkill(info);
          if (!info.installed) {
            showNote(el.onboardNoteWrap, el.onboardNote, 'error', DOUBAO.localFailed || '', true);
            return;
          }
          showNote(el.onboardNoteWrap, el.onboardNote, 'success', (res && res.message) || DOUBAO.localInstalled || '', true);
          focusSoft($('btnOnboardLocalRemove'));
        })
        .catch(function (err) {
          setBusy(btn, false);
          showNote(el.onboardNoteWrap, el.onboardNote, 'error', (err && err.status && err.status !== 404 && err.message) || DOUBAO.localFailed || '', true);
          shake(btn);
        });
    });
  }

  setupArm(el.armOnboardLocal, function () {
    return apiDelete('/api/doubao/local-skill')
      .then(function (res) {
        renderLocalSkill(readLocalSkill(res) || { installed: false });
        showNote(el.onboardNoteWrap, el.onboardNote, 'info', DOUBAO.localRemoved || '', true);
        focusSoft(el.btnOnboardLocalInstall);
      })
      .catch(function () {
        showNote(el.onboardNoteWrap, el.onboardNote, 'error', DOUBAO.localRemoveFailed || '', true);
      });
  });

  setupArm(el.armLocalSkill, function () {
    return apiDelete('/api/doubao/local-skill')
      .then(function (res) {
        renderLocalSkill(readLocalSkill(res) || { installed: false });
        showNote(el.localNoteWrap, el.localNote, 'info', DOUBAO.localRemoved || '', true);
        focusSoft(el.btnLocalSkillInstall);
      })
      .catch(function () {
        showNote(el.localNoteWrap, el.localNote, 'error', DOUBAO.localRemoveFailed || '', true);
      });
  });

  setupArm(el.armTunnel, function () {
    return apiPost('/api/doubao/tunnel-stop', {})
      .then(function (res) {
        renderTunnel(res.tunnel || {});
        showNote(el.doubaoNoteWrap, el.doubaoBanner, 'info', COPY.doubaoClosed || '', true);
        focusSoft(el.btnTunnelStart);
      })
      .catch(function () {
        showNote(el.doubaoNoteWrap, el.doubaoBanner, 'error', COPY.doubaoFailed || '', true);
      });
  });

  if (el.btnTunnelStart) {
    el.btnTunnelStart.addEventListener('click', function () {
      if (isBusy(el.btnTunnelStart)) return;
      showNote(el.doubaoNoteWrap, el.doubaoBanner, '', '');
      setBusy(el.btnTunnelStart, true);
      apiPost('/api/doubao/tunnel-start', {})
        .then(function (res) {
          setBusy(el.btnTunnelStart, false);
          var tunnel = res.tunnel || {};
          renderTunnel(tunnel);
          if (!tunnel.running) {
            var missing = String(tunnel.errorCode || '') === 'cloudflared_not_installed' || Boolean(tunnel.installGuide);
            showNote(el.doubaoNoteWrap, el.doubaoBanner, 'error', missing ? COPY.doubaoNoTool || '' : COPY.doubaoFailed || '', false);
          } else {
            revealInView(el.doubaoStepsWrap, el.btnDownloadZip || el.btnCopyTunnelUrl, MOTION.durLayout || 280);
          }
        })
        .catch(function () {
          setBusy(el.btnTunnelStart, false);
          showNote(el.doubaoNoteWrap, el.doubaoBanner, 'error', COPY.doubaoFailed || '', false);
        });
    });
  }

  /** 复制一段现取的内容：取的时候按钮转圈，复制成功原位打勾；浏览器不让自动复制就把内容摆出来让人手动选。 */
  function copyFrom(btn, produce, showOnFail) {
    if (!btn || isBusy(btn)) return;
    setBusy(btn, true);
    Promise.resolve()
      .then(produce)
      .then(function (text) {
        setBusy(btn, false);
        if (!text) throw new Error('empty');
        return copyToClipboard(text).then(
          function () {
            flashCopied(btn);
          },
          function () {
            showNote(el.doubaoNoteWrap, el.doubaoBanner, 'info', (COPY.copyManual || '') + (showOnFail ? text : ''), false);
          },
        );
      })
      .catch(function () {
        setBusy(btn, false);
        showNote(el.doubaoNoteWrap, el.doubaoBanner, 'error', DOUBAO.readFailed || COPY.doubaoFailed || '', true);
      });
  }

  if (el.btnCopyServerName) {
    el.btnCopyServerName.addEventListener('click', function () {
      copyFrom(el.btnCopyServerName, function () {
        return DOUBAO.nameValue || '';
      }, true);
    });
  }

  if (el.btnCopyAuthKey) {
    el.btnCopyAuthKey.addEventListener('click', function () {
      copyFrom(el.btnCopyAuthKey, function () {
        return DOUBAO.headerKeyValue || 'Authorization';
      }, true);
    });
  }

  if (el.btnCopyTunnelUrl) {
    el.btnCopyTunnelUrl.addEventListener('click', function () {
      if (!S.tunnelUrl) return;
      copyFrom(el.btnCopyTunnelUrl, readDirectUrl, false);
    });
  }

  if (el.btnCopyMcpToken) {
    el.btnCopyMcpToken.addEventListener('click', function () {
      copyFrom(el.btnCopyMcpToken, function () {
        return fetchMcpToken().then(function (token) {
          return 'Bearer ' + token;
        });
      }, false);
    });
  }

  if (el.btnRevealUrl) {
    el.btnRevealUrl.addEventListener('click', function () {
      if (isBusy(el.btnRevealUrl) || !S.tunnelUrl) return;
      if (S.urlRevealed) {
        S.urlRevealed = false;
        S.mcpToken = '';
        renderTunnelUrl();
        return;
      }
      if (S.tunnelDirect) {
        S.urlRevealed = true;
        renderTunnelUrl();
        return;
      }
      setBusy(el.btnRevealUrl, true);
      fetchMcpToken()
        .then(function (token) {
          setBusy(el.btnRevealUrl, false);
          S.mcpToken = token;
          S.urlRevealed = true;
          renderTunnelUrl();
        })
        .catch(function () {
          setBusy(el.btnRevealUrl, false);
          showNote(el.doubaoNoteWrap, el.doubaoBanner, 'error', DOUBAO.readFailed || '', true);
        });
    });
  }

  if (el.btnSaveOptional) {
    /*
     * 日常设置逐项自动保存：工作方式与开机自启一点就存，代码文件夹点「保存」或回车就存。
     * 每次只把改动的那一项发给后台，别的格子里还没写完的字不会被顺手存进去；
     * 存好原位亮一下「已保存」，失败就把开关退回原样并说清楚。
     */
    var saveTimers = {};
    var saveOptional = function (fields, row, btn) {
      var payload = {};
      if (fields.dmMode) {
        var dm = doc.querySelector('input[name="dmMode"]:checked');
        payload.defaultDmMode = dm && dm.value === 'bug' ? 'bug' : 'chat';
      }
      if (fields.repo) payload.targetRepo = el.inputTargetRepo ? el.inputTargetRepo.value.trim() : '';
      var autostart = getAutostart();
      if (fields.autostart) payload = Object.assign(payload, { autostart: autostart });
      if (btn) setBusy(btn, true);
      return apiPost('/api/settings/preferences', payload)
        .then(function (res) {
          if (res.settings) S.settings = res.settings;
          if (res.service) S.service = res.service;
          if (btn) setBusy(btn, false);
          if (fields.autostart) {
            S.autostartBaseline = autostart;
            delete S.dirty.autostart;
          }
          if (fields.repo) {
            if (el.inputTargetRepo && res && res.settings && typeof res.settings.targetRepo === 'string') {
              el.inputTargetRepo.value = res.settings.targetRepo;
            }
            delete S.dirty.targetRepo;
            delete S.touched.targetRepo;
          }
          if (fields.dmMode) delete S.dirty.dmMode;
          renderStatus();
          flashRowSaved(row);
          var deferred = res && res.deferredRestart && res.message ? String(res.message) : '';
          showNote(el.optionalNoteWrap, el.optionalBanner, 'info', deferred, true);
        })
        .catch(function (err) {
          if (btn) setBusy(btn, false);
          if (fields.autostart && el.inputAutostart) {
            el.inputAutostart.checked = Boolean(S.autostartBaseline);
            delete S.dirty.autostart;
          }
          if (fields.dmMode) {
            var back = doc.querySelector('input[name="dmMode"][value="' + (S.settings && S.settings.defaultDmMode === 'bug' ? 'bug' : 'chat') + '"]');
            if (back) back.checked = true;
            delete S.dirty.dmMode;
          }
          var msg = (err && err.status === 400 && err.message) ? String(err.message) : (COPY.moreSaveFailed || '');
          showNote(el.optionalNoteWrap, el.optionalBanner, 'error', msg, true);
          if (btn) shake(btn);
        });
    };
    // 连点开关只存最后一下
    var scheduleSave = function (name, fields, row) {
      if (saveTimers[name]) clearTimeout(saveTimers[name]);
      saveTimers[name] = setTimeout(function () {
        saveTimers[name] = 0;
        saveOptional(fields, row, null);
      }, ACCESS_SAVE_DEBOUNCE_MS);
    };

    el.btnSaveOptional.addEventListener('click', function () {
      if (isBusy(el.btnSaveOptional)) return;
      saveOptional({ repo: true }, el.repoPrefRow, el.btnSaveOptional);
    });
    if (el.inputTargetRepo) {
      el.inputTargetRepo.addEventListener('keydown', function (evt) {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          el.btnSaveOptional.click();
        }
      });
    }
    Array.prototype.slice.call(doc.querySelectorAll('input[name="dmMode"]')).forEach(function (radio) {
      radio.addEventListener('change', function () {
        if (radio.checked) scheduleSave('dmMode', { dmMode: true }, el.modePrefRow);
      });
    });
    if (el.inputAutostart) {
      el.inputAutostart.addEventListener('change', function () {
        scheduleSave('autostart', { autostart: true }, el.autostartPrefRow);
      });
    }
  }

  if (el.btnRebind) {
    el.btnRebind.addEventListener('click', function () {
      S.rebind = true;
      setQrState('idle', COPY.qrLoading || '');
      setView('qr');
      if (typeof win.scrollTo === 'function') win.scrollTo(0, 0);
    });
  }

  if (el.btnCancelRebind) {
    el.btnCancelRebind.addEventListener('click', function () {
      S.rebind = false;
      abandonQr();
      setQrState('idle', COPY.qrLoading || '');
      setView(S.running ? 'running' : 'paused');
    });
  }

  if (el.accessModes) {
    el.accessModes.addEventListener('change', function (evt) {
      var target = evt.target;
      if (!target || target.name !== 'accessMode' || !target.checked) return;
      chooseAccessMode(target.value);
    });
  }

  if (el.btnOwnerRebind) {
    el.btnOwnerRebind.addEventListener('click', function () {
      startOwnerRebind();
    });
  }

  if (el.btnPairCancel) {
    el.btnPairCancel.addEventListener('click', function () {
      cancelOwnerRebind();
    });
  }

  // 点空白处或按 Esc：收起浮层、撤销待确认
  doc.addEventListener('click', function (evt) {
    var target = evt.target;
    if (el.aiPicker && el.aiPicker.getAttribute('data-open') === 'true' && !el.aiPicker.contains(target)) {
      closePicker(false);
    }
    var insideArm = arms.some(function (a) {
      return a.el.contains(target);
    });
    if (!insideArm) disarmAll();
  });

  doc.addEventListener('keydown', function (evt) {
    if (evt.key !== 'Escape') return;
    if (el.aiPicker && el.aiPicker.getAttribute('data-open') === 'true') {
      closePicker(true);
      return;
    }
    disarmAll();
  });

  // 页面隐藏时暂停全部轮询，回到前台立即补一次
  doc.addEventListener('visibilitychange', function () {
    if (doc.hidden) {
      stopQrPoll();
      stopUptimeTicker();
      stopPairTicker();
      if (S.stateTimer) clearTimeout(S.stateTimer);
      S.stateTimer = 0;
      return;
    }
    loadState(false);
    if (S.view === 'qr') resumeQrIfNeeded(false);
    if (paneOf(S.view) === 'status') startUptimeTicker();
    if (S.owner && S.owner.pending) startPairTicker();
  });

  /* ------------------------------------------------------------------ */
  /* 启动                                                                 */
  /* ------------------------------------------------------------------ */

  setDomain(getDomain(), false);
  seedOwnerFromDom();
  bindHelpEvents();
  if (el.paneStatus) S.seedStartedAt = parseStartedAt(el.paneStatus.getAttribute('data-started-at'));
  if (S.view === 'qr') {
    S.qr.state = el.qrBox ? el.qrBox.getAttribute('data-qr') || 'idle' : 'idle';
    startQr();
  } else if (S.view === 'manual') {
    // 服务端首帧已直出粘贴面：编号预填了就直接把光标放进密钥框
    focusSoft(el.inputAppId && el.inputAppId.value.trim() ? el.inputAppSecret : el.inputAppId);
  } else if (paneOf(S.view) === 'status') {
    startUptimeTicker();
  }
  loadState(false);
}
