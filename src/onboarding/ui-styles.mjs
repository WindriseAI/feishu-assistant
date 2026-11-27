/**
 * 本地接入页的唯一样式表（蓝图 3.2 与 3.3 节）。
 *
 * 只通过 <style nonce> 注入，页面里不出现任何行内样式属性。
 * 动效只动 transform / opacity / 轻量 filter / clip-path 与 Grid 0fr 到 1fr，
 * 从不写 transition: all；所有状态由 class 或 data-* 属性驱动。
 */

/** 统一动效 Token（JS 侧 WAAPI 也从这里取值，保证节奏一致）。 */
export const MOTION = Object.freeze({
  easeOutQuart: 'cubic-bezier(0.23, 1, 0.32, 1)',
  easeInOutQuart: 'cubic-bezier(0.77, 0, 0.175, 1)',
  easeAppleSheet: 'cubic-bezier(0.32, 0.72, 0, 1)',
  easeSpringPop: 'cubic-bezier(0.34, 1.42, 0.64, 1)',
  springPopLinear: 'linear(0, 0.45 14%, 0.88 32%, 1.05 52%, 0.99 75%, 1)',
  durPress: 100,
  durQuick: 160,
  durNormal: 220,
  durLayout: 280,
  durMorph: 420,
  durPulse: 2400,
  morphDelay: 140,
  armMs: 3500,
  copyHoldMs: 1800,
});

export const ONBOARDING_CSS = `
/* Hallmark · audit · shape: app screen · existing system, blueprint 3.2 tokens kept · floor: tokens only, no transition all, instant focus-visible, reduced motion, overflow-x clip */
:root {
  --ease-out-quart: cubic-bezier(0.23, 1, 0.32, 1);
  --ease-in-out-quart: cubic-bezier(0.77, 0, 0.175, 1);
  --ease-apple-sheet: cubic-bezier(0.32, 0.72, 0, 1);
  --ease-spring-pop: cubic-bezier(0.34, 1.42, 0.64, 1);

  --dur-press: 100ms;
  --dur-quick: 160ms;
  --dur-normal: 220ms;
  --dur-layout: 280ms;
  --dur-morph: 420ms;
  --dur-pulse: 2400ms;

  --bg: #F5F6F8;
  --surface: #FFFFFF;
  --surface-subtle: #F8F9FB;
  --surface-translucent: rgba(255, 255, 255, 0.82);
  --qr-pad: #FFFFFF;
  --skeleton: #ECEFF3;
  --border: rgba(15, 23, 42, 0.08);
  --border-strong: rgba(15, 23, 42, 0.16);
  --text: #16181D;
  --text-secondary: #5A606B;
  --text-muted: #646B78;

  --primary: #2B65F6;
  --primary-hover: #1E54DC;
  --primary-soft: rgba(43, 101, 246, 0.09);
  --on-primary: #FFFFFF;
  --primary-solid: #2B65F6;
  --primary-solid-hover: #1E54DC;
  --success-solid: #067A43;
  --success-solid-hover: #056B3B;
  --success: #07A35A;
  --success-strong: #067A43;
  --success-soft: rgba(7, 163, 90, 0.10);
  --warning: #B45309;
  --warning-dot: #D97706;
  --warning-soft: rgba(217, 119, 6, 0.11);
  --danger: #DC2626;
  --danger-strong: #B91C1C;
  --danger-soft: rgba(220, 38, 38, 0.10);

  /* 二维码瓷片：深浅色下都是浅底，所以这组颜色不随主题翻转 */
  --qr-skeleton: #E6E9EE;
  --qr-sheen: rgba(255, 255, 255, 0.7);
  --qr-ink: #16181D;
  --qr-veil: rgba(248, 250, 252, 0.66);
  --qr-edge: rgba(15, 23, 42, 0.08);
  --qr-accent: #067A43;
  --qr-accent-ink: #FFFFFF;

  --radius-card: 18px;
  --radius-inner: 12px;
  --radius-control: 10px;
  --radius-pill: 999px;
  --shadow-card:
    0 1px 2px rgba(15, 23, 42, 0.04),
    0 12px 32px -8px rgba(15, 23, 42, 0.07);
  --shadow-pop: 0 16px 40px -12px rgba(15, 23, 42, 0.22), 0 2px 6px rgba(15, 23, 42, 0.06);

  color-scheme: light dark;
}

@supports (transition-timing-function: linear(0, 1)) {
  :root {
    --ease-spring-pop: linear(0, 0.45 14%, 0.88 32%, 1.05 52%, 0.99 75%, 1);
  }
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0E1014;
    --surface: #171A20;
    --surface-subtle: #1E222A;
    --surface-translucent: rgba(23, 26, 32, 0.84);
    --qr-pad: #F8FAFC;
    --skeleton: #262B34;
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.16);
    --text: #F1F3F7;
    --text-secondary: #9BA3B0;
    --text-muted: #828A98;
    --primary: #4C82FF;
    --primary-hover: #6997FF;
    --primary-soft: rgba(76, 130, 255, 0.15);
    --on-primary: #FFFFFF;
    --primary-solid: #2F62E6;
    --primary-solid-hover: #3A6EF2;
    --success-solid: #15803D;
    --success-solid-hover: #168A43;
    --success: #18B96B;
    --success-strong: #18B96B;
    --success-soft: rgba(24, 185, 107, 0.14);
    --warning: #F59E0B;
    --warning-dot: #F59E0B;
    --warning-soft: rgba(245, 158, 11, 0.15);
    --danger: #EF4444;
    --danger-strong: #F87171;
    --danger-soft: rgba(239, 68, 68, 0.15);
    --qr-edge: rgba(15, 23, 42, 0.14);
    --shadow-card:
      inset 0 1px 0 rgba(255, 255, 255, 0.06),
      0 18px 42px -10px rgba(0, 0, 0, 0.55);
    --shadow-pop: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 22px 48px -12px rgba(0, 0, 0, 0.6);
  }
}

@media (prefers-reduced-transparency: reduce) {
  :root {
    --surface-translucent: var(--surface);
  }
}

*, *::before, *::after { box-sizing: border-box; }

html {
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  overflow-x: clip;
}

body {
  margin: 0;
  min-height: 100vh;
  min-height: 100dvh;
  background-color: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
  font-size: 0.9375rem;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
  -webkit-tap-highlight-color: transparent;
  overflow-x: clip;
  transition: background-color 220ms ease, color 220ms ease;
}

button, input, select, textarea { font: inherit; color: inherit; }
a { color: inherit; }
[hidden] { display: none !important; }

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

.sr-copy-helper {
  position: fixed;
  left: 0;
  top: 0;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.num, .uptime-pill { font-variant-numeric: tabular-nums; }

/* T14 页面骨架：内容少时上下居中，内容多时自然顶对齐滚动，绝不裁顶 */
.page {
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  padding: clamp(1rem, 4vh, 2.5rem) clamp(0.75rem, 3vw, 2.5rem);
}

/* 桌面工作台：连上之后铺到 82rem，接入页 60rem 的舒展双栏卡；窄窗口自然回落单列 */
.stage {
  margin: auto;
  width: 100%;
  max-width: 82rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.stage[data-pane="onboard"],
.stage[data-pane="boot"] { max-width: 60rem; }

/* T01 首次入场显影 */
.stage-card {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  background-color: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  box-shadow: var(--shadow-card);
  transform-origin: center top;
  transition:
    opacity 240ms var(--ease-out-quart),
    transform 240ms var(--ease-out-quart),
    background-color 220ms ease,
    border-color 220ms ease,
    box-shadow 220ms ease;
}

@starting-style {
  .stage-card {
    opacity: 0;
    transform: translateY(8px) scale(0.985);
  }
}

html.js-enter .stage-card {
  opacity: 0;
  transform: translateY(8px) scale(0.985);
}

.stage-card.is-morphing { overflow: clip; }

.footer-note {
  margin: 0;
  text-align: center;
  font-size: 0.8125rem;
  color: var(--text-muted);
  transition: opacity 240ms var(--ease-out-quart) 40ms;
}

@starting-style {
  .footer-note { opacity: 0; }
}

html.js-enter .footer-note { opacity: 0; }

/* 视图面板：同一张卡片上叠放，只有当前面板占位，离场面板浮起淡出 */
.pane {
  grid-area: 1 / 1;
  min-width: 0;
  padding: 1.625rem 1.625rem 1.375rem;
  position: absolute;
  inset: 0 0 auto 0;
  opacity: 0;
  transform: scale(0.97);
  filter: blur(2px);
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 180ms var(--ease-out-quart),
    transform 180ms var(--ease-out-quart),
    filter 180ms var(--ease-out-quart),
    visibility 0s linear 180ms;
}

.pane.is-active {
  position: relative;
  inset: auto;
  opacity: 1;
  transform: none;
  filter: none;
  visibility: visible;
  pointer-events: auto;
  transition:
    opacity 260ms var(--ease-out-quart) 80ms,
    transform 260ms var(--ease-out-quart) 80ms,
    filter 260ms var(--ease-out-quart) 80ms,
    visibility 0s linear 0s;
}

.pane-status:not(.is-active) { transform: translateY(6px); filter: none; }

/* T04 接入卡收拢变形：第 3 拍内容在 240ms 后浮现 */
.stage-card[data-morph="connect"] .pane.is-active {
  transition-delay: 240ms, 240ms, 240ms, 0s;
}

/* 启动骨架 */
.pane-boot { display: grid; gap: 0.75rem; }
.skel {
  display: block;
  border-radius: 8px;
  background-color: var(--skeleton);
  transition: opacity 200ms var(--ease-out-quart) 360ms;
}

/* 本地状态通常几十毫秒就回来：骨架晚 360ms 才露面，读得快就根本看不到它，首屏零闪 */
@starting-style {
  .skel { opacity: 0; }
}

/* 首屏落位（is-instant）：骨架还没露面时直接换成目标卡片，不做任何过渡 */
.stage-card.is-instant .pane,
.stage-card.is-instant .face,
.stage-card.is-instant .back-link,
.stage-card.is-instant .reveal,
.stage-card.is-instant .reveal-inner > *,
.stage-card.is-settling .reveal,
.stage-card.is-settling .reveal-inner > * { transition: none; }
.skel-title { height: 1.5rem; width: 62%; }
.skel-line { height: 0.875rem; width: 84%; }
.skel-block { height: 11rem; width: 100%; border-radius: var(--radius-inner); margin-top: 0.5rem; }

/* 文字层级 */
.title {
  margin: 0;
  font-size: 1.3125rem;
  line-height: 1.3;
  font-weight: 650;
  letter-spacing: -0.01em;
  text-wrap: balance;
}

.subtitle {
  margin: 0.375rem 0 0;
  color: var(--text-secondary);
  font-size: 0.9375rem;
  text-wrap: pretty;
}

/* 接入面板顶栏 */
.onboard-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  min-height: 1.75rem;
  margin: -0.375rem 0 0.625rem;
}

.back-link {
  transition: opacity 160ms var(--ease-out-quart), transform 160ms var(--ease-out-quart), visibility 0s linear 160ms;
}

.pane-onboard[data-face="qr"] .back-link {
  opacity: 0;
  transform: translateX(6px);
  visibility: hidden;
  pointer-events: none;
}

.pane-onboard[data-face="manual"] .back-link {
  transition-delay: 0s;
}

.domain-toggle { margin-left: auto; }
.onboard-bar .link-btn { min-width: 0; text-align: start; }

/* 双面翻转：扫码面住在左边，粘贴面住在右边，方向天然一致 */
.onboard-faces {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  position: relative;
}

.face {
  grid-area: 1 / 1;
  min-width: 0;
  position: absolute;
  inset: 0 0 auto 0;
  opacity: 0;
  filter: blur(2px);
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 160ms var(--ease-out-quart),
    transform 160ms var(--ease-out-quart),
    filter 160ms var(--ease-out-quart),
    visibility 0s linear 160ms;
}

.face-qr { transform: translateX(-10px); }
.face-manual { transform: translateX(10px); }

.face.is-active {
  position: relative;
  inset: auto;
  opacity: 1;
  transform: none;
  filter: none;
  visibility: visible;
  pointer-events: auto;
  transition:
    opacity 220ms var(--ease-out-quart),
    transform 220ms var(--ease-out-quart),
    filter 220ms var(--ease-out-quart),
    visibility 0s linear 0s;
}

/* 二维码区 */
.qr-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 1.25rem;
  margin-top: 1.25rem;
}

.qr-box {
  position: relative;
  flex: 0 0 auto;
  width: 176px;
  height: 176px;
  max-width: 100%;
  padding: 12px;
  border-radius: var(--radius-inner);
  background-color: var(--qr-pad);
  box-shadow: inset 0 0 0 1px var(--qr-edge);
  overflow: hidden;
  isolation: isolate;
}

.qr-skel {
  position: absolute;
  inset: 12px;
  border-radius: 8px;
  background-color: var(--qr-skeleton);
  overflow: hidden;
  opacity: 0;
  transition: opacity 200ms var(--ease-out-quart);
}

.qr-skel::after {
  content: "";
  position: absolute;
  inset: 0;
  background-image: linear-gradient(100deg, transparent 20%, var(--qr-sheen) 50%, transparent 80%);
  transform: translateX(-100%);
  animation: qr-sheen 1400ms linear infinite;
  animation-play-state: paused;
}

.qr-box[data-qr="loading"] .qr-skel,
.qr-box[data-qr="idle"] .qr-skel { opacity: 1; }
.qr-box[data-qr="loading"] .qr-skel::after { animation-play-state: running; }

@keyframes qr-sheen {
  from { transform: translateX(-100%); }
  to { transform: translateX(100%); }
}

.qr-art {
  position: relative;
  width: 100%;
  height: 100%;
}

.qr-svg {
  width: 100%;
  height: 100%;
  transition:
    opacity 220ms var(--ease-out-quart),
    transform 220ms var(--ease-out-quart),
    filter 220ms var(--ease-out-quart);
}

@starting-style {
  .qr-svg {
    opacity: 0;
    transform: scale(0.96);
    filter: blur(3px);
  }
}

.qr-svg svg { display: block; width: 100%; height: 100%; }

.qr-box[data-qr="loading"] .qr-svg { opacity: 0; }

.qr-box[data-qr="scanned"] .qr-svg,
.qr-box[data-qr="confirmed"] .qr-svg {
  opacity: 0.16;
  filter: blur(2px);
  transform: scale(0.98);
  transition-duration: 200ms;
}

.qr-overlay {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  align-content: center;
  gap: 0.625rem;
  padding: 0.75rem;
  text-align: center;
  color: var(--qr-ink);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 180ms var(--ease-out-quart), visibility 0s linear 180ms;
}

.qr-overlay-expired {
  background-color: var(--qr-veil);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
}

@media (prefers-reduced-transparency: reduce) {
  .qr-overlay-expired {
    background-color: var(--qr-pad);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}

.qr-box[data-qr="scanned"] .qr-overlay-scanned,
.qr-box[data-qr="confirmed"] .qr-overlay-scanned,
.qr-box[data-qr="expired"] .qr-overlay-expired,
.qr-box[data-qr="error"] .qr-overlay-expired {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transition-delay: 0s;
}

.qr-overlay-text {
  margin: 0;
  font-size: 0.875rem;
  font-weight: 600;
}

.qr-overlay-expired .btn {
  transform: scale(0.95);
  transition:
    transform 180ms var(--ease-out-quart),
    background-color 150ms ease,
    border-color 150ms ease;
}

.qr-box[data-qr="expired"] .qr-overlay-expired .btn,
.qr-box[data-qr="error"] .qr-overlay-expired .btn { transform: none; }

/* T03 扫码后的柔和呼吸环 */
.scan-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.375rem 0.75rem;
  border-radius: var(--radius-pill);
  background-color: var(--qr-accent);
  color: var(--qr-accent-ink);
  font-size: 0.8125rem;
  font-weight: 600;
  white-space: nowrap;
}

.scan-pill::after {
  content: "";
  position: absolute;
  inset: -4px;
  border-radius: inherit;
  border: 2px solid var(--qr-accent);
  opacity: 0;
  animation: scan-ring var(--dur-pulse) var(--ease-out-quart) infinite;
  animation-play-state: paused;
}

.qr-box[data-qr="scanned"] .scan-pill::after { animation-play-state: running; }

@keyframes scan-ring {
  0% { transform: scale(1); opacity: 0.45; }
  70%, 100% { transform: scale(1.14); opacity: 0; }
}

.qr-info {
  flex: 1 1 12.5rem;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.625rem;
}

.qr-status {
  margin: 0;
  font-weight: 600;
  font-size: 0.9375rem;
  min-height: 1.5em;
}

.qr-steps {
  margin: 0;
  padding-left: 1.25rem;
  color: var(--text-secondary);
  font-size: 0.875rem;
}

.qr-steps li + li { margin-top: 0.125rem; }

/* 底部轻提示行 */
.onboard-foot {
  margin-top: 1.25rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
  display: grid;
  gap: 0.5rem;
  font-size: 0.875rem;
  color: var(--text-secondary);
}

.foot-line {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 0.375rem;
  row-gap: 0.25rem;
}

.pane-onboard[data-face="manual"] .foot-qr-only { display: none; }
/* 没连飞书也能只装进豆包工作：没装时是一行提示加链接，装好后原地换成绿点和「移除」 */
.onboard-local:not([data-local="on"]) .onboard-local-on,
.onboard-local[data-local="on"] .onboard-local-off { display: none; }
.onboard-local .local-status { display: inline-flex; align-items: center; gap: 0.375rem; margin: 0; color: var(--text); }
.pane-onboard[data-face="qr"] .foot-manual-only { display: none; }
.stage-card:not([data-rebind="true"]) .foot-rebind { display: none; }

.ai-line {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 0.5rem;
  row-gap: 0.25rem;
}

.ai-name { color: var(--text); font-weight: 600; }

.dot {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background-color: var(--success);
}

.ai-none-pill {
  display: none;
  align-items: center;
  gap: 0.375rem;
  padding: 0.125rem 0.625rem;
  border-radius: var(--radius-pill);
  background-color: var(--warning-soft);
  color: var(--warning);
  font-weight: 600;
  font-size: 0.8125rem;
}

.stage[data-ai-ready="0"] .ai-none-pill { display: inline-flex; }
.stage[data-ai-ready="0"] .ai-has { display: none; }
.stage[data-ai-ready="0"] [data-picker-trigger] { display: none; }

/* 按钮与文字按钮（T06） */
.btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 2.5rem;
  padding: 0.5625rem 1rem;
  border-radius: var(--radius-control);
  border: 1px solid transparent;
  background-color: var(--surface-subtle);
  color: var(--text);
  font-weight: 600;
  font-size: 0.9375rem;
  line-height: 1.3;
  text-align: center;
  text-decoration: none;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation;
  transition:
    transform 160ms var(--ease-out-quart),
    background-color 150ms ease,
    border-color 150ms ease,
    color 150ms ease,
    opacity 150ms ease;
}

.btn:active:not(:disabled):not([aria-disabled="true"]):not([aria-busy="true"]) {
  transform: scale(0.98);
  transition-duration: var(--dur-press), 150ms, 150ms, 150ms, 150ms;
}

.btn:focus-visible,
.link-btn:focus-visible,
.pill-btn:focus-visible,
.chip:focus-visible,
.fold-trigger:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.btn-primary { background-color: var(--primary-solid); color: var(--on-primary); }
.btn-success { background-color: var(--success-solid); color: var(--on-primary); }
.btn-secondary { background-color: var(--surface); border-color: var(--border-strong); color: var(--text); }
.btn-block { display: flex; width: 100%; }
.btn-lg { min-height: 2.875rem; font-size: 1rem; }
.btn-small { min-height: 2.125rem; padding: 0.375rem 0.75rem; font-size: 0.8125rem; }

.btn[aria-disabled="true"], .btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn[aria-busy="true"] { cursor: progress; }

@media (hover: hover) and (pointer: fine) {
  .btn-primary:hover:not([aria-disabled="true"]):not(:disabled) { background-color: var(--primary-solid-hover); }
  .btn-success:hover:not(:disabled) { background-color: var(--success-solid-hover); }
  .btn-secondary:hover:not(:disabled) { border-color: var(--text-muted); }
  .link-btn:hover { color: var(--primary-hover); }
  .chip:hover:not([aria-checked="true"]) { border-color: var(--border-strong); }
  .fold-trigger:hover { color: var(--text); }
  .access-card:hover:not(:has(.access-input:checked)) { border-color: var(--text-muted); }
  .pill-btn:hover { border-color: var(--text-muted); color: var(--text); }
  .help-tab:hover:not([aria-selected="true"]) { color: var(--text); }
  .preset:hover:not(:has(.preset-input:checked)) { border-color: var(--text-muted); }
  .check-row .switch-input:hover:not(:disabled):not(:checked) { background-color: var(--text-muted); }
}

.btn-slot { display: inline-grid; }

.btn-slot > * {
  grid-area: 1 / 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  transition:
    opacity 180ms var(--ease-out-quart),
    transform 180ms var(--ease-out-quart),
    filter 180ms var(--ease-out-quart);
}

.btn-busy { opacity: 0; transform: translateY(5px); }

.btn[aria-busy="true"] .btn-label,
.link-btn[aria-busy="true"] .btn-label,
.btn[aria-busy="true"] .copy-idle,
.btn[aria-busy="true"] .copy-done,
.btn[aria-busy="true"] .arm-label-idle,
.btn[aria-busy="true"] .arm-label-armed {
  opacity: 0;
  transform: translateY(-5px) scale(0.95);
  filter: blur(1.5px);
}

.btn[aria-busy="true"] .btn-busy,
.link-btn[aria-busy="true"] .btn-busy { opacity: 1; transform: none; }

.spinner {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-right-color: transparent;
  animation: spin 650ms linear infinite;
  animation-play-state: paused;
}

.btn[aria-busy="true"] .spinner { animation-play-state: running; }

@keyframes spin {
  to { transform: rotate(360deg); }
}

.link-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem 0.125rem;
  margin: -0.25rem -0.125rem;
  border: 0;
  background: none;
  color: var(--primary);
  font-weight: 600;
  font-size: inherit;
  text-decoration: none;
  cursor: pointer;
  border-radius: 6px;
  transition: color 150ms ease, opacity 150ms ease;
}

.link-btn-muted { color: var(--text-secondary); font-weight: 500; }

.icon { width: 1rem; height: 1rem; flex: none; }

.chevron {
  width: 0.875rem;
  height: 0.875rem;
  flex: none;
}

/* 粘贴面 */
.template-line {
  margin: 0.375rem 0 0;
  color: var(--text-secondary);
  font-size: 0.875rem;
}

.form { display: grid; gap: 1rem; margin-top: 1.25rem; }

.field { display: grid; gap: 0.375rem; min-width: 0; }

.field-label {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--text);
}

.input-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.input-row .input { flex: 1 1 12rem; }
.input-row .btn { flex: 0 0 auto; white-space: nowrap; }

.input {
  width: 100%;
  min-width: 0;
  min-height: 2.75rem;
  padding: 0.5625rem 0.75rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  color: var(--text);
  font-size: 1rem;
  /* 光环（box-shadow）不过渡：获焦瞬间亮起；纠错消退只让边框色柔和回落 */
  transition:
    border-color 150ms var(--ease-out-quart),
    background-color 220ms ease;
}

.input::placeholder { color: var(--text-muted); }

.input:focus-visible {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-soft);
  transition-duration: 0ms, 220ms;
}

.input-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9375rem; }

.field[data-invalid="true"] .input {
  border-color: var(--danger);
  box-shadow: 0 0 0 3px var(--danger-soft);
}

.field-error {
  margin: 0;
  padding-top: 0.125rem;
  color: var(--danger);
  font-size: 0.8125rem;
}

.form-note {
  margin: 0;
  font-size: 0.875rem;
  color: var(--text-secondary);
}

.form-note[data-tone="error"] { color: var(--danger); }
.form-note[data-tone="success"] { color: var(--success-strong); }

/* 通用 0fr 到 1fr 平滑展开（T08 / T11） */
.reveal {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 160ms var(--ease-out-quart);
}

.reveal.is-shown {
  grid-template-rows: 1fr;
  transition-duration: 180ms;
}

.reveal-inner {
  overflow: hidden;
  min-height: 0;
}

.reveal-inner > * {
  opacity: 0;
  transition: opacity 150ms var(--ease-out-quart);
}

.reveal.is-shown .reveal-inner > * { opacity: 1; }

.callout {
  margin: 0;
  padding: 0.75rem 0.875rem;
  border-radius: var(--radius-inner);
  background-color: var(--primary-soft);
  color: var(--text);
  font-size: 0.875rem;
}

.callout-warn { background-color: var(--warning-soft); }

.callout-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
}

.callout-row > p { margin: 0; flex: 1 1 14rem; min-width: 0; }

.spaced-top { margin-top: 0.875rem; }

/* 状态卡（B1 / B2） */
.status-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
}

.status-title-row {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  min-width: 0;
}

.live-dot {
  position: relative;
  flex: none;
  width: 0.75rem;
  height: 0.75rem;
  border-radius: 50%;
  background-color: var(--success);
  box-shadow: 0 0 0 4px var(--success-soft);
  transition: background-color 220ms ease, box-shadow 220ms ease;
}

.pane-status[data-state="paused"] .live-dot {
  background-color: var(--warning-dot);
  box-shadow: 0 0 0 4px var(--warning-soft);
}

.uptime-pill {
  flex: none;
  padding: 0.1875rem 0.625rem;
  border-radius: var(--radius-pill);
  background-color: var(--success-soft);
  color: var(--success-strong);
  font-size: 0.8125rem;
  font-weight: 600;
  white-space: nowrap;
  transition: opacity 160ms var(--ease-out-quart), background-color 220ms ease;
}

.pane-status[data-state="paused"] .uptime-pill,
.pane-status[data-uptime="none"] .uptime-pill { opacity: 0; visibility: hidden; }

.inner-panel {
  margin-top: 1.125rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-inner);
  background-color: var(--surface-subtle);
  transition: background-color 220ms ease, border-color 220ms ease;
}

.inner-row {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.75rem;
  padding: 0.75rem 0.875rem;
  font-size: 0.875rem;
}

.inner-row + .inner-row,
.repo-row { border-top: 1px solid var(--border); }

.inner-label { flex: 0 0 6.5rem; color: var(--text-secondary); }

.inner-value {
  flex: 1 1 8rem;
  min-width: 0;
  color: var(--text);
  font-weight: 600;
  overflow-wrap: anywhere;
}

/* 代码目录只占一行：前端按真实宽度做中间省略，完整路径在 title 里 */
.repo-value {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  overflow-wrap: normal;
}

.inner-row .link-btn { margin-left: auto; }

/* 折叠抽屉（T08）：展开 260ms，收起 180ms，非对称 */
.fold { margin-top: 0.875rem; }
.fold + .fold { margin-top: 0.25rem; }

.fold-trigger {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  min-height: 2.5rem;
  padding: 0.5rem 0.25rem;
  border: 0;
  background: none;
  color: var(--text-secondary);
  font-weight: 600;
  font-size: 0.9375rem;
  text-align: left;
  cursor: pointer;
  border-radius: 8px;
  transition: color 150ms ease;
}

.fold-chevron {
  transform: rotate(0deg);
  transition: transform 180ms var(--ease-out-quart);
}

.fold.is-open > .fold-trigger .fold-chevron {
  transform: rotate(180deg);
  transition: transform 260ms var(--ease-apple-sheet);
}

.fold-grid {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 180ms var(--ease-out-quart);
}

.fold.is-open > .fold-grid {
  grid-template-rows: 1fr;
  transition: grid-template-rows 260ms var(--ease-apple-sheet);
}

.fold-inner {
  overflow: hidden;
  min-height: 0;
}

.fold-content {
  display: grid;
  gap: 0.875rem;
  padding: 0.375rem 0.25rem 0.75rem;
  opacity: 0;
  transform: translateY(-4px);
  transition:
    opacity 140ms var(--ease-out-quart),
    transform 180ms var(--ease-out-quart);
}

.fold.is-open > .fold-grid > .fold-inner > .fold-content {
  opacity: 1;
  transform: none;
  transition:
    opacity 220ms var(--ease-out-quart) 40ms,
    transform 260ms var(--ease-apple-sheet) 40ms;
}

.fold-intro { margin: 0; color: var(--text-secondary); font-size: 0.875rem; }

/* 豆包三步 */
.steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.75rem; }
.step { display: grid; gap: 0.375rem; min-width: 0; }
.step-label { font-size: 0.8125rem; font-weight: 600; color: var(--text-secondary); }

.copy-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.mono {
  flex: 1 1 12rem;
  min-width: 0;
  padding: 0.5rem 0.625rem;
  border-radius: 8px;
  background-color: var(--surface-subtle);
  border: 1px solid var(--border);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

.copy-row .btn { flex-shrink: 0; white-space: nowrap; }

.mono-mask { white-space: nowrap; overflow: hidden; letter-spacing: 0.04em; }


/* T07 复制成功：勾号弹出，1800ms 后自动复原 */
.copy-btn .icon { width: 0.875rem; height: 0.875rem; flex: none; }

.copy-done { opacity: 0; color: var(--success-strong); }
.copy-done .icon { transform: scale(0.75) rotate(-8deg); transition: transform 160ms var(--ease-out-quart); }

.copy-btn[data-copied="true"] {
  border-color: var(--success);
  background-color: var(--success-soft);
}

.copy-btn[data-copied="true"] .copy-idle {
  opacity: 0;
  transform: scale(0.8);
  filter: blur(1px);
  transition-duration: 140ms;
}

.copy-btn[data-copied="true"] .copy-done {
  opacity: 1;
  transition-duration: 220ms;
}

.copy-btn[data-copied="true"] .copy-done .icon {
  transform: none;
  transition: transform 220ms var(--ease-spring-pop);
}

/* T09 原位二次确认 */
.arm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.arm-btn { overflow: hidden; }

/* 靠右放的确认按钮：「算了」从左侧滑出，按钮本身贴右不动 */
.arm-end { flex-direction: row-reverse; margin-left: auto; }
.arm-end .arm-cancel { transform: translateX(4px); }

.arm-label-armed { opacity: 0; transform: translateY(5px); filter: blur(1.5px); }

.arm[data-armed="true"] .arm-btn {
  background-color: var(--danger-soft);
  border-color: var(--danger);
  color: var(--danger-strong);
  transition-duration: 160ms, 180ms, 180ms, 180ms, 150ms;
}

.arm[data-armed="true"] .arm-label-idle { opacity: 0; transform: translateY(-5px); filter: blur(1.5px); }
.arm[data-armed="true"] .arm-label-armed { opacity: 1; transform: none; filter: none; }

/* 倒计时细条：由前端 WAAPI 按 3500ms 线性 scaleX(1 到 0) 驱动，和自动收回计时器同一个时钟；
   每次重新进入待确认都从满格起步，收回时冻结在当前帧再淡出 */
.arm-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background-color: var(--danger);
  transform-origin: left center;
  opacity: 0;
  transition: opacity 160ms var(--ease-out-quart);
}

.arm[data-armed="true"] .arm-progress {
  opacity: 0.75;
  transition: opacity 120ms ease;
}

.arm-cancel {
  opacity: 0;
  transform: translateX(-4px);
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 160ms var(--ease-out-quart),
    transform 160ms var(--ease-out-quart),
    visibility 0s linear 160ms;
}

.arm[data-armed="true"] .arm-cancel {
  opacity: 1;
  transform: none;
  visibility: visible;
  pointer-events: auto;
  transition-delay: 0s;
}

.pill-btn {
  min-height: 2.125rem;
  padding: 0.25rem 0.875rem;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  color: var(--text-secondary);
  font-weight: 600;
  font-size: 0.8125rem;
  cursor: pointer;
}

.danger-zone {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding-top: 0.875rem;
  border-top: 1px solid var(--border);
}

.pane-status[data-state="paused"] .pause-only { display: none; }

/* 单选分段与勾选 */
.seg {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
}

.seg legend { padding: 0; margin-bottom: 0.375rem; }

.seg-opt {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-height: 2.5rem;
  padding: 0.5rem 0.875rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  font-size: 0.875rem;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease, transform 160ms var(--ease-out-quart);
}

.seg-opt input { position: absolute; opacity: 0; pointer-events: none; }
.seg-opt:has(input:checked) { border-color: var(--primary); background-color: var(--primary-soft); }
.seg-opt:has(input:focus-visible) { outline: 2px solid var(--primary); outline-offset: 2px; }
.seg-opt:active { transform: scale(0.98); transition-duration: var(--dur-press); }

.check-row {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  font-size: 0.875rem;
  cursor: pointer;
}


/* 切换 AI 轻浮层（T08） */
.picker-host { position: relative; }

.ai-picker {
  position: absolute;
  z-index: 20;
  left: 0;
  right: 0;
  top: calc(100% + 0.375rem);
  padding: 0.875rem;
  border-radius: var(--radius-inner);
  border: 1px solid var(--border);
  background-color: var(--surface-translucent);
  -webkit-backdrop-filter: blur(20px) saturate(160%);
  backdrop-filter: blur(20px) saturate(160%);
  box-shadow: var(--shadow-pop);
  transform-origin: top left;
  opacity: 0;
  transform: scale(0.95);
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 120ms var(--ease-out-quart),
    transform 120ms var(--ease-out-quart),
    visibility 0s linear 120ms;
}

.ai-picker[data-side="top"] { top: auto; bottom: calc(100% + 0.375rem); transform-origin: bottom left; }
.ai-picker[data-align="end"] { transform-origin: top right; }
.ai-picker[data-side="top"][data-align="end"] { transform-origin: bottom right; }

.ai-picker[data-open="true"] {
  opacity: 1;
  transform: none;
  visibility: visible;
  pointer-events: auto;
  transition:
    opacity 160ms var(--ease-out-quart),
    transform 160ms var(--ease-out-quart),
    visibility 0s linear 0s;
}

@media (prefers-reduced-transparency: reduce) {
  .ai-picker {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}

.picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.625rem;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.chip-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(9.375rem, 1fr));
  gap: 0.5rem;
}

.chip {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  min-height: 2.5rem;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border);
  background-color: var(--surface);
  color: var(--text);
  font-weight: 600;
  font-size: 0.875rem;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 150ms ease,
    background-color 150ms ease,
    transform 160ms var(--ease-out-quart);
}

.chip:active { transform: scale(0.98); transition-duration: 150ms, 150ms, var(--dur-press); }

.chip[aria-checked="true"] { border-color: var(--primary); background-color: var(--primary-soft); }

.chip-dot {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background-color: var(--success);
}

.chip-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.chip-tag {
  margin-left: auto;
  flex: none;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--primary-hover);
  opacity: 0;
  transition: opacity 150ms ease;
}

.chip[aria-checked="true"] .chip-tag { opacity: 1; }

.picker-note,
.picker-foot {
  margin: 0.625rem 0 0;
  font-size: 0.8125rem;
  color: var(--text-muted);
}

.picker-note:empty { display: none; }

.foot-note { color: var(--text-muted); font-size: 0.8125rem; }

/* 「更多设置」抽屉顶部：谁可以在飞书里用它 + 负责人飞书账号 */
.pref-block { display: grid; gap: 0.625rem; min-width: 0; }

.pref-block + .pref-block,
.pref-divider {
  padding-top: 0.875rem;
  border-top: 1px solid var(--border);
}

.pref-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 0.75rem;
  min-height: 1.5rem;
}

.pref-title {
  margin: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--text-secondary);
}

/* 改完原位亮一下「已保存」，1.6 秒后自己退场，不弹横幅 */
.saved-tick {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--success-strong);
  opacity: 0;
  transform: translateY(2px) scale(0.96);
  transition:
    opacity 160ms var(--ease-out-quart),
    transform 160ms var(--ease-out-quart);
}

.saved-tick .icon { width: 0.875rem; height: 0.875rem; flex: none; }

.access-block[data-saved="true"] .saved-tick {
  opacity: 1;
  transform: none;
  transition:
    opacity 180ms var(--ease-out-quart),
    transform 220ms var(--ease-spring-pop);
}

.access-cards {
  display: grid;
  gap: 0.5rem;
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
}

.access-card {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  min-width: 0;
  padding: 0.75rem 0.875rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition:
    border-color 150ms ease,
    background-color 150ms ease,
    transform 160ms var(--ease-out-quart);
}

.access-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.access-card:has(.access-input:checked) { border-color: var(--primary); background-color: var(--primary-soft); }
.access-card:has(.access-input:focus-visible) { outline: 2px solid var(--primary); outline-offset: 2px; }
.access-card:active { transform: scale(0.99); transition-duration: 150ms, 150ms, var(--dur-press); }

.access-mark {
  flex: none;
  display: grid;
  place-items: center;
  width: 1.125rem;
  height: 1.125rem;
  margin-top: 0.125rem;
  border-radius: 50%;
  border: 1.5px solid var(--border-strong);
  background-color: var(--surface);
  color: var(--on-primary);
  transition: background-color 150ms ease, border-color 150ms ease;
}

.access-mark .icon {
  width: 0.75rem;
  height: 0.75rem;
  opacity: 0;
  transform: scale(0.6);
  transition:
    opacity 140ms var(--ease-out-quart),
    transform 140ms var(--ease-out-quart);
}

.access-card:has(.access-input:checked) .access-mark {
  background-color: var(--primary-solid);
  border-color: var(--primary-solid);
}

.access-card:has(.access-input:checked) .access-mark .icon {
  opacity: 1;
  transform: none;
  transition:
    opacity 160ms var(--ease-out-quart),
    transform 220ms var(--ease-spring-pop);
}

.access-text { display: grid; gap: 0.125rem; min-width: 0; }

.access-name {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.375rem;
  color: var(--text);
  font-weight: 600;
  font-size: 0.9375rem;
}

.access-tag {
  padding: 0.0625rem 0.4375rem;
  border-radius: var(--radius-pill);
  background-color: var(--primary-soft);
  color: var(--primary-hover);
  font-size: 0.75rem;
  font-weight: 600;
}

.access-desc {
  color: var(--text-secondary);
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

/* 负责人飞书账号：状态行 */
.owner-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
  min-width: 0;
}

.owner-dot {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background-color: var(--success);
  box-shadow: 0 0 0 3px var(--success-soft);
  transition: background-color 220ms ease, box-shadow 220ms ease;
}

.owner-block[data-owner="pending"] .owner-dot {
  background-color: var(--warning-dot);
  box-shadow: 0 0 0 3px var(--warning-soft);
}

.owner-text { flex: 1 1 10rem; display: grid; gap: 0.125rem; min-width: 0; }
.owner-state { margin: 0; color: var(--text); font-size: 0.9375rem; font-weight: 600; overflow-wrap: anywhere; }
.owner-sub { margin: 0; color: var(--text-secondary); font-size: 0.8125rem; overflow-wrap: anywhere; }
.owner-sub:empty { display: none; }

.owner-action {
  flex: none;
  transition:
    transform 160ms var(--ease-out-quart),
    background-color 150ms ease,
    border-color 150ms ease,
    color 150ms ease,
    opacity 150ms ease,
    visibility 0s linear 0s;
}

/* 配对码展开时，入口按钮让位给卡里的「取消换绑」，同一时刻只有一个出口 */
.owner-block[data-pairing="on"] .owner-action {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    transform 160ms var(--ease-out-quart),
    background-color 150ms ease,
    border-color 150ms ease,
    color 150ms ease,
    opacity 150ms ease,
    visibility 0s linear 150ms;
}

/* 4 位配对码卡：Grid 0fr 到 1fr 原位撑开，展开走抽屉弹簧，收起更快 */
.pair-reveal { transition: grid-template-rows 180ms var(--ease-out-quart); }
.pair-reveal.is-shown { transition: grid-template-rows 280ms var(--ease-apple-sheet); }

.pair-card {
  display: grid;
  justify-items: center;
  gap: 0.625rem;
  margin-top: 0.25rem;
  padding: 1rem 0.875rem 0.875rem;
  border-radius: var(--radius-inner);
  border: 1px solid var(--border);
  background-color: var(--surface-subtle);
  text-align: center;
  transform: translateY(-4px) scale(0.985);
  transform-origin: top center;
  transition:
    opacity 140ms var(--ease-out-quart),
    transform 180ms var(--ease-out-quart);
}

.pair-reveal.is-shown .pair-card {
  transform: none;
  transition:
    opacity 220ms var(--ease-out-quart) 40ms,
    transform 280ms var(--ease-apple-sheet) 40ms;
}

.pair-label {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.8125rem;
  font-weight: 600;
}

.pair-code {
  display: flex;
  justify-content: center;
  gap: 0.5rem;
  margin: 0;
}

.pair-digit {
  display: grid;
  place-items: center;
  min-width: 2.75rem;
  min-height: 3.25rem;
  padding: 0 0.25rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 1.75rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  opacity: 0;
  transform: translateY(6px);
  transition:
    opacity 140ms var(--ease-out-quart),
    transform 140ms var(--ease-out-quart);
}

/* 四个数字依次落位，一眼看出是「按顺序念」的 */
.pair-reveal.is-shown .pair-digit {
  opacity: 1;
  transform: none;
  transition:
    opacity 200ms var(--ease-out-quart) 90ms,
    transform 260ms var(--ease-apple-sheet) 90ms;
}

.pair-reveal.is-shown .pair-digit:nth-child(2) { transition-delay: 130ms; }
.pair-reveal.is-shown .pair-digit:nth-child(3) { transition-delay: 170ms; }
.pair-reveal.is-shown .pair-digit:nth-child(4) { transition-delay: 210ms; }

.pair-hint {
  margin: 0;
  max-width: 22rem;
  color: var(--text-secondary);
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

.pair-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 0.5rem 0.75rem;
}

.pair-expire { color: var(--text-muted); font-size: 0.8125rem; }
.pair-expire:empty { display: none; }

.owner-hint { font-size: 0.8125rem; }


/* 本机 AI 清单：常用的直接摊开，手动添加做成分段页签 */
.ai-help { min-width: 0; transition: background-color 220ms ease, border-color 220ms ease; }

.picker-help { margin-top: 0.375rem; font-size: 0.8125rem; }

/* 三个小页签：分段控件，指示块按页签横滑（只动 transform） */
.help-tabs {
  position: relative;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  padding: 0.1875rem;
  border-radius: var(--radius-control);
  background-color: var(--surface-subtle);
  border: 1px solid var(--border);
}

.help-tab-ind {
  position: absolute;
  top: 0.1875rem;
  bottom: 0.1875rem;
  left: 0.1875rem;
  width: calc((100% - 0.375rem) / 3);
  border-radius: 8px;
  background-color: var(--surface);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08), 0 0 0 1px var(--border);
  transform: translateX(0);
  transition: transform 280ms var(--ease-apple-sheet);
}

.help-tabs[data-tab="path"] .help-tab-ind { transform: translateX(100%); }
.help-tabs[data-tab="key"] .help-tab-ind { transform: translateX(200%); }

.help-tab {
  position: relative;
  min-height: 2.25rem;
  padding: 0.375rem 0.25rem;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--text-secondary);
  font-weight: 600;
  font-size: 0.8125rem;
  line-height: 1.25;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: color 150ms ease, transform 160ms var(--ease-out-quart);
}

.help-tab[aria-selected="true"] { color: var(--text); }
.help-tab:active { transform: scale(0.97); transition-duration: 150ms, var(--dur-press); }
.help-tab:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }

/* 页签内容：同一位置换内容，按页签先后左右进场，方向一致 */
.help-pane {
  display: grid;
  gap: 0.875rem;
  min-width: 0;
  opacity: 1;
  transform: none;
  transition:
    opacity 200ms var(--ease-out-quart),
    transform 260ms var(--ease-apple-sheet);
}

.help-pane[hidden] { display: none; }

@starting-style {
  .help-pane { opacity: 0; transform: translateX(10px); }
  .help-tabs[data-dir="back"] ~ .help-pane { opacity: 0; transform: translateX(-10px); }
}

.help-group { display: grid; gap: 0.5rem; min-width: 0; }

.help-sub {
  margin: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.help-intro,
.help-muted {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.help-muted:empty { display: none; }

.help-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }

.help-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background-color: var(--surface-subtle);
}

.help-list:empty { display: none; }

.help-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem 0.75rem;
  min-width: 0;
  padding: 0.625rem 0.75rem;
  font-size: 0.875rem;
}

.help-item + .help-item { border-top: 1px solid var(--border); }

@starting-style {
  .help-item { opacity: 0; transform: translateY(-4px); }
}

.help-item {
  transition:
    opacity 200ms var(--ease-out-quart),
    transform 240ms var(--ease-apple-sheet);
}

.help-item-text { flex: 1 1 12rem; display: grid; gap: 0.125rem; min-width: 0; }
.help-item-name { color: var(--text); font-weight: 600; overflow-wrap: anywhere; }
.help-item-desc { color: var(--text-secondary); font-size: 0.8125rem; overflow-wrap: anywhere; }
.help-item-path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.75rem; color: var(--text-muted); overflow-wrap: anywhere; }
.help-item .btn { flex: none; white-space: nowrap; }

.help-dot {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background-color: var(--warning-dot);
}

.help-item[data-state="ready"] .help-dot { background-color: var(--success); }

/* 删除二次确认：第一下变红提示，3.5 秒不点自动收回 */
.help-remove[data-armed="true"] {
  background-color: var(--danger-soft);
  border-color: var(--danger);
  color: var(--danger-strong);
}

.ask-answer {
  margin: 0;
  padding: 0.75rem 0.875rem;
  border-radius: var(--radius-control);
  background-color: var(--primary-soft);
  color: var(--text);
  font-size: 0.875rem;
  white-space: pre-line;
  overflow-wrap: anywhere;
}

.ask-answer[data-tone="error"] { background-color: var(--danger-soft); }

/* 接口预设：3 列小方块，窄屏 2 列 */
.preset-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.5rem;
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
}

.preset-grid legend { padding: 0; margin-bottom: 0.375rem; }

.preset {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: 2.5rem;
  padding: 0.375rem 0.5rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  font-size: 0.8125rem;
  font-weight: 600;
  text-align: center;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition:
    border-color 150ms ease,
    background-color 150ms ease,
    transform 160ms var(--ease-out-quart);
}

.preset-input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.preset-label { min-width: 0; overflow-wrap: anywhere; }
.preset:has(.preset-input:checked) { border-color: var(--primary); background-color: var(--primary-soft); color: var(--text); }
.preset:has(.preset-input:focus-visible) { outline: 2px solid var(--primary); outline-offset: 2px; }
.preset:active { transform: scale(0.97); transition-duration: 150ms, 150ms, var(--dur-press); }

.endpoint-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.5rem;
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.endpoint-summary { min-width: 0; overflow-wrap: anywhere; }
.api-form[data-endpoint="manual"] .endpoint-line { display: none; }
.endpoint-fields { display: grid; gap: 0.75rem; padding-bottom: 0.25rem; }

/* 桌面工作台：顶部品牌条 */
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem 0.625rem;
  min-height: 2rem;
  padding: 0 0.25rem;
  transition: opacity 240ms var(--ease-out-quart);
}
.topbar-link { margin-left: auto; font-size: 0.8125rem; }
.copy-link-url { display: inline-block; margin-top: 0.25rem; word-break: break-all; user-select: all; font-size: 0.75rem; }

@starting-style {
  .topbar { opacity: 0; }
}

html.js-enter .topbar { opacity: 0; }

.brand-mark {
  display: grid;
  place-items: center;
  width: 1.875rem;
  height: 1.875rem;
  border-radius: 9px;
  background-color: var(--primary-solid);
  color: var(--on-primary);
  flex: none;
}

.brand-mark svg { width: 1.125rem; height: 1.125rem; }
.brand-name { font-weight: 650; font-size: 0.9375rem; color: var(--text); }
.brand-sub {
  padding: 0.0625rem 0.5rem;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
}

/* 连上之后外框退成透明底，里面每块各自成卡，铺成桌面工作台 */
.stage-card[data-view="running"],
.stage-card[data-view="paused"] {
  background-color: transparent;
  border-color: transparent;
  box-shadow: none;
}

.pane.pane-status { padding: 0; }

.dash {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1rem;
  min-width: 0;
}

.panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 1rem;
  min-width: 0;
  padding: 1.375rem 1.5rem 1.5rem;
  border-radius: var(--radius-card);
  border: 1px solid var(--border);
  background-color: var(--surface);
  box-shadow: var(--shadow-card);
  transition: background-color 220ms ease, border-color 220ms ease;
}

.panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem 1rem;
}

.panel-head-text { display: grid; gap: 0.25rem; min-width: 0; flex: 1 1 14rem; }

.panel-title {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.5rem;
  font-size: 1.0625rem;
  line-height: 1.35;
  font-weight: 650;
  color: var(--text);
  text-wrap: balance;
}

.panel-sub {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.875rem;
  text-wrap: pretty;
}

.optional-tag {
  padding: 0.0625rem 0.5rem;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-strong);
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
}

/* 顶部运行状态：左边一句话说清现在怎样，右边是一眼能看全的关键事实 */
.dash-hero { gap: 1.125rem; }
.hero-main { display: grid; align-content: start; min-width: 0; }
.hero-facts { margin-top: 0; align-self: start; }
.dash-hero .title { font-size: 1.375rem; }
.resume-row { display: flex; flex-wrap: wrap; gap: 0.75rem; }
.ai-jump { flex: none; }

.manual-check { display: grid; gap: 0.25rem; }
.manual-check > p { margin: 0; }
.callout-title { font-weight: 600; }

.dash-cols { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; min-width: 0; }
.dash-col { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; align-content: start; min-width: 0; }

/* 回答你的 AI：常用的直接摊开 */
.chip-grid-main { grid-template-columns: repeat(auto-fill, minmax(10.5rem, 1fr)); gap: 0.625rem; }
.chip-grid-main:focus-visible { outline: 2px solid var(--primary); outline-offset: 4px; border-radius: var(--radius-control); }
.chip-grid-main .chip { min-height: 3rem; padding: 0.625rem 0.875rem; font-size: 0.9375rem; }
.chip-grid-main:empty { display: none; }

.ai-empty {
  display: none;
  margin: 0;
  padding: 0.875rem 1rem;
  border-radius: var(--radius-inner);
  background-color: var(--warning-soft);
  color: var(--text);
  font-size: 0.875rem;
}

.stage[data-ai-ready="0"] .ai-empty { display: block; }

.ai-help-slot { min-width: 0; }
.ai-help-slot:empty { display: none; }

.help-scan { display: grid; gap: 0.875rem; min-width: 0; }

.help-manual {
  display: grid;
  gap: 0.75rem;
  min-width: 0;
  padding-top: 1.125rem;
  border-top: 1px solid var(--border);
}

.help-missing-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
  min-width: 0;
}

.help-missing-row .help-muted { flex: 1 1 14rem; min-width: 0; }
.help-rescan { margin-left: auto; }

.missing-toggle .chevron { transition: transform 180ms var(--ease-out-quart); }
.missing-toggle[aria-expanded="true"] .chevron { transform: rotate(180deg); transition: transform 260ms var(--ease-apple-sheet); }

.missing-all {
  margin: 0;
  padding: 0.75rem 0.875rem;
  border-radius: var(--radius-control);
  background-color: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 0.8125rem;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

/* 日常设置：全部摊开，每一项改完原位亮一下「已保存」 */
.dash-settings .pref-title { font-size: 0.875rem; color: var(--text); }
.pref-row { display: grid; gap: 0.5rem; min-width: 0; }

.pref-row[data-saved="true"] .saved-tick {
  opacity: 1;
  transform: none;
  transition:
    opacity 180ms var(--ease-out-quart),
    transform 220ms var(--ease-spring-pop);
}

.check-row {
  justify-content: space-between;
  gap: 0.75rem 1rem;
  min-width: 0;
}

.check-text { display: grid; gap: 0.125rem; flex: 1 1 auto; min-width: 0; }
.check-label { font-size: 0.875rem; font-weight: 600; color: var(--text); }
.check-hint { font-size: 0.8125rem; color: var(--text-secondary); }

/* 开机自启：苹果式开关，滑块只动 transform */
.check-row .switch-input {
  -webkit-appearance: none;
  appearance: none;
  position: relative;
  flex: none;
  width: 2.75rem;
  height: 1.625rem;
  margin: 0;
  border-radius: var(--radius-pill);
  background-color: var(--border-strong);
  cursor: pointer;
  transition: background-color 200ms var(--ease-out-quart);
}

.check-row .switch-input::before {
  content: "";
  position: absolute;
  top: 0.1875rem;
  left: 0.1875rem;
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 50%;
  background-color: var(--surface);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.22);
  transform: translateX(0);
  transition: transform 220ms var(--ease-spring-pop);
}

.check-row .switch-input:checked { background-color: var(--success-solid); }
.check-row .switch-input:checked::before { transform: translateX(1.125rem); }
.check-row .switch-input:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.check-row .switch-input:disabled { opacity: 0.5; cursor: not-allowed; }

/* 后台运行与机器人：低频、会打断的操作集中在这里，全部原位二次确认 */
.danger-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }

.rebind-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
  padding-top: 0.875rem;
  border-top: 1px solid var(--border);
}

.rebind-hint { color: var(--text-muted); font-size: 0.8125rem; }

/* 连进飞书豆包工作：左边讲清要不要开，右边准备按钮或三步指引 */
.doubao-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem; min-width: 0; }
.doubao-compare { display: grid; gap: 0.75rem; align-content: start; min-width: 0; }

.compare-card {
  display: grid;
  gap: 0.625rem;
  min-width: 0;
  padding: 1rem 1.125rem;
  border-radius: var(--radius-inner);
  border: 1px solid var(--border);
  background-color: var(--surface-subtle);
}

.compare-default { background-color: var(--success-soft); border-color: transparent; }

.compare-kicker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem 0.5rem;
  margin: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--success-strong);
}

.compare-badge {
  padding: 0.0625rem 0.5rem;
  border-radius: var(--radius-pill);
  background-color: var(--success-solid);
  color: var(--on-primary);
  font-size: 0.75rem;
}

.compare-title { margin: 0; font-size: 0.9375rem; font-weight: 650; color: var(--text); }
.compare-title-cons { margin-top: 0.25rem; }

.point-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.375rem; }

.point-list li {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  font-size: 0.875rem;
  color: var(--text);
  overflow-wrap: anywhere;
}

.point-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 1.125rem;
  height: 1.125rem;
  margin-top: 0.1875rem;
  border-radius: 50%;
}

.point-icon .icon { width: 0.75rem; height: 0.75rem; }
.point-ok .point-icon { background-color: var(--success-solid); color: var(--on-primary); }
.point-pros .point-icon { background-color: var(--primary-solid); color: var(--on-primary); }
.point-cons .point-icon { background-color: var(--warning-soft); color: var(--warning); }

.doubao-action { display: grid; gap: 1rem; align-content: start; min-width: 0; }

.doubao-cta {
  display: grid;
  gap: 0.625rem;
  padding: 1.125rem;
  border-radius: var(--radius-inner);
  border: 1px dashed var(--border-strong);
}

.dash-doubao[data-tunnel="on"] .doubao-cta { display: none; }

.doubao-guide { display: grid; gap: 1rem; min-width: 0; }

.guide-ready {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0;
  color: var(--success-strong);
  font-size: 0.875rem;
  font-weight: 600;
}

.guide-ready .icon { width: 1rem; height: 1rem; flex: none; }

.guide-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 1.375rem; min-width: 0; }

.guide-step {
  position: relative;
  display: grid;
  gap: 0.625rem;
  min-width: 0;
  padding-left: 2.5rem;
}

.guide-step:not(:last-child)::after {
  content: "";
  position: absolute;
  left: 0.875rem;
  top: 2.125rem;
  bottom: -1.125rem;
  border-left: 1px dashed var(--border-strong);
}

.guide-head { display: flex; align-items: center; min-height: 1.75rem; margin: 0; }
.guide-title { font-size: 0.9375rem; font-weight: 650; color: var(--text); }

.guide-no {
  position: absolute;
  left: 0;
  top: 0;
  display: grid;
  place-items: center;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 50%;
  background-color: var(--primary-solid);
  color: var(--on-primary);
  font-size: 0.8125rem;
  font-weight: 700;
}

.guide-text { margin: 0; color: var(--text-secondary); font-size: 0.875rem; overflow-wrap: anywhere; }
.guide-action { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.guide-foot { margin: 0; color: var(--text-muted); font-size: 0.8125rem; overflow-wrap: anywhere; }

/* 飞书真按钮：按钮样式的小标签，用户照着点 */
.crumbs {
  list-style: none;
  margin: 0;
  padding: 0.75rem 0.875rem;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 0.5rem 0.25rem;
  border-radius: var(--radius-control);
  border: 1px solid var(--border);
  background-color: var(--surface-subtle);
}

.crumb { display: inline-flex; align-items: flex-start; gap: 0.25rem; min-width: 0; }
.crumb-body { display: inline-grid; justify-items: start; gap: 0.1875rem; min-width: 0; }
.crumb-sep { flex: none; width: 0.875rem; height: 0.875rem; margin-top: 0.375rem; color: var(--text-muted); }
.crumb-note { font-size: 0.75rem; color: var(--text-secondary); overflow-wrap: anywhere; }

.ui-key {
  display: inline-flex;
  align-items: center;
  padding: 0.125rem 0.5rem;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  box-shadow: 0 1px 0 var(--border-strong);
  color: var(--text);
  font-size: 0.8125rem;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}

.ui-key-sm { padding: 0 0.375rem; font-size: 0.75rem; box-shadow: none; }

/* 照着填的表单：和飞书弹窗一格对一格 */
.form-mirror {
  margin: 0;
  display: grid;
  min-width: 0;
  border-radius: var(--radius-inner);
  border: 1px solid var(--border);
  overflow: hidden;
}

.mirror-row {
  display: grid;
  grid-template-columns: 6.5rem minmax(0, 1fr);
  gap: 0.375rem 1rem;
  padding: 0.75rem 0.875rem;
  min-width: 0;
}

.mirror-row + .mirror-row { border-top: 1px solid var(--border); }
.mirror-row-key { background-color: var(--primary-soft); }

.mirror-label { padding-top: 0.5rem; font-size: 0.8125rem; font-weight: 600; color: var(--text-secondary); }
.mirror-value { margin: 0; display: grid; gap: 0.375rem; min-width: 0; }
.mirror-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; padding-top: 0.25rem; }
.mirror-tip { margin: 0; font-size: 0.75rem; color: var(--text-secondary); overflow-wrap: anywhere; }
.mirror-tip-strong { font-size: 0.8125rem; font-weight: 600; color: var(--text); }
.form-mirror-tight .mirror-row { padding: 0.625rem 0.75rem; }

.mirror-row .mono { background-color: var(--surface); }
.copy-pair { display: inline-flex; flex-wrap: wrap; gap: 0.5rem; flex-shrink: 0; }
.url-mono[data-revealed="false"] { color: var(--text-secondary); }

.headers-fold { margin-top: 0; }
.headers-fold .fold-trigger { font-size: 0.875rem; min-height: 2.25rem; }
.headers-fold .fold-trigger > span { min-width: 0; overflow-wrap: anywhere; }

.say-bubble {
  justify-self: start;
  margin: 0;
  padding: 0.5rem 0.875rem;
  border-radius: 14px 14px 14px 4px;
  background-color: var(--primary-soft);
  color: var(--text);
  font-size: 0.9375rem;
  font-weight: 600;
}

/* 接入页右栏：连好以后会怎样 */
.onboard-perks { display: grid; gap: 0.5rem; }
.perks-title { margin: 0; font-size: 0.8125rem; font-weight: 600; color: var(--text-secondary); }
.onboard-perks .point-list li { color: var(--text-secondary); }

/* 一个能用的 AI 都没有时，清单住在接入卡下方，自成一张卡 */
.ai-help-wrap .ai-help {
  display: grid;
  gap: 1.25rem;
  padding: 1.25rem 1.375rem;
  border-radius: var(--radius-card);
  border: 1px solid var(--border);
  background-color: var(--surface);
}

.ai-help-slot .ai-help { display: grid; gap: 1.25rem; }

/* 豆包工作主入口：一键装进本机豆包工作；装好后原地换成绿点与低调的「移除」 */
.local-box {
  display: grid;
  gap: 0.75rem;
  min-width: 0;
  padding: 1.125rem 1.25rem 1.25rem;
  border-radius: var(--radius-inner);
  border: 1px solid var(--border);
  background-color: var(--surface-subtle);
}

.local-done-only { display: none; }
.dash-doubao[data-local="on"] .local-install-only { display: none; }
.dash-doubao[data-local="on"] .local-done-only { display: flex; }

.local-done {
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
  padding: 0.75rem 0.875rem;
  border-radius: var(--radius-control);
  background-color: var(--success-soft);
}

.local-status {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  margin: 0;
  color: var(--success-strong);
  font-size: 0.9375rem;
  font-weight: 650;
}

.local-nofuss { margin: 0; color: var(--text); font-size: 0.875rem; font-weight: 600; }

.local-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.5rem; }
.local-step { position: relative; min-height: 1.75rem; padding-left: 2.375rem; }
.local-step-text { display: flex; flex-wrap: wrap; align-items: center; gap: 0.375rem; min-height: 1.75rem; font-size: 0.875rem; color: var(--text); }
.say-inline { padding: 0.25rem 0.75rem; font-size: 0.875rem; }

.partner-note { display: grid; gap: 0.5rem; min-width: 0; }
.partner-note .crumbs { padding: 0.5rem 0.75rem; }

/* 高级折叠项：低调地放在卡片最底部 */
.advanced-fold { margin-top: 0; padding-top: 0.5rem; border-top: 1px solid var(--border); }
.advanced-fold > .fold-trigger { font-size: 0.875rem; color: var(--text-muted); }
.advanced-fold > .fold-trigger > span { min-width: 0; overflow-wrap: anywhere; }
.advanced-content { gap: 1rem; }
.advanced-content .doubao-cta { justify-items: start; }

/* 绑定负责人之前「同事私聊也可用」先锁住，并说清怎么解锁 */
.access-lock { display: none; margin-top: 0.25rem; color: var(--warning); font-size: 0.8125rem; font-weight: 600; }
.access-card[data-locked="true"] { cursor: not-allowed; background-color: var(--surface-subtle); }
.access-card[data-locked="true"] .access-name,
.access-card[data-locked="true"] .access-desc { opacity: 0.6; }
.access-card[data-locked="true"] .access-lock { display: block; }

/* 设置卡里收起的提示行不占位，展开时自己带上间距 */
.pref-block > .reveal { margin-top: -0.625rem; }
.pref-block > .reveal > .reveal-inner > * { margin-top: 0.625rem; }

/* AI 很多时（几十款）列表自己滚动，不把页面撑出屏幕 */
.chip-grid {
  max-height: min(46dvh, 17.5rem);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px;
  margin: -2px;
}

.chip-grid-main { max-height: min(52dvh, 21rem); }

/* 单列网格一律 minmax(0, 1fr)：超长路径、地址只会折行，绝不把整页撑出横向滚动 */
.hero-main,
.help-scan,
.help-manual,
.help-group,
.help-pane,
.pref-block,
.doubao-compare,
.compare-card,
.doubao-action,
.doubao-guide,
.guide-step,
.local-box,
.ai-help-wrap .ai-help,
.ai-help-slot .ai-help { grid-template-columns: minmax(0, 1fr); }

/* 宽屏：接入卡双栏，工作台主次两栏，豆包卡左右分区 */
@media (min-width: 880px) {
  .pane-onboard {
    display: grid;
    grid-template-columns: minmax(0, 1.55fr) minmax(15rem, 1fr);
    column-gap: 2.5rem;
    align-items: start;
  }

  .onboard-bar { grid-column: 1 / -1; }
  .onboard-faces { grid-column: 1; }

  .onboard-foot {
    grid-column: 2;
    align-content: start;
    gap: 0.875rem;
    margin-top: 0;
    padding: 0.25rem 0 0 2rem;
    border-top: 0;
    border-left: 1px solid var(--border);
  }

  .stage[data-pane="onboard"] .pane,
  .stage[data-pane="boot"] .pane { padding: 2rem 2.25rem 1.875rem; }
  .stage[data-pane="onboard"] .title { font-size: 1.5rem; }
  .qr-row { justify-content: flex-start; gap: 1.75rem; margin-top: 1.5rem; }
  .qr-box { width: 208px; height: 208px; }

  .dash-hero { grid-template-columns: minmax(0, 1.15fr) minmax(19rem, 1fr); align-items: center; }
  .dash-cols { grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); align-items: start; }
}

@media (min-width: 1024px) {
  .doubao-layout { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); align-items: start; column-gap: 1.75rem; }
  .panel { padding: 1.5rem 1.75rem 1.75rem; }
}

/* T14 窄窗：二维码与说明上下堆叠，辅助按钮换成全宽次级行 */
@media (max-width: 520px) {
  .pane { padding: 1.375rem 1.125rem 1.125rem; }
  .qr-info { flex-basis: 100%; text-align: center; align-items: stretch; }
  .qr-steps { text-align: left; justify-self: center; margin: 0 auto; }
  .input-row .btn { flex-basis: 100%; }
  .inner-label { flex-basis: 100%; }
  .inner-row .link-btn { margin-left: 0; }
  .title { font-size: 1.1875rem; }
  .owner-action { flex-basis: 100%; }
  .pair-code { gap: 0.375rem; }
  .pair-digit { min-width: 2.5rem; min-height: 3rem; font-size: 1.5rem; }
  .preset-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pane.pane-status { padding: 0; }
  .panel { padding: 1.125rem 1rem 1.25rem; }
  .ai-help-wrap .ai-help { padding: 1rem; }
  .dash-hero .title { font-size: 1.1875rem; }
  .chip-grid-main { grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr)); }
  .help-rescan { margin-left: 0; }
  .mirror-row { grid-template-columns: minmax(0, 1fr); gap: 0.25rem; }
  .mirror-label { padding-top: 0; }
  .guide-step { padding-left: 2.25rem; }
  .crumbs { padding: 0.625rem 0.75rem; }
}

/* T13 深浅色切换：减少动态效果时仍保留柔和的明暗过渡 */
/* 减少动态效果：保留透明度与颜色反馈，去掉位移、缩放、模糊、旋转与高度插值 */
@media (prefers-reduced-motion: reduce) {
  .stage-card {
    transition: opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
  }

  @starting-style {
    .stage-card { opacity: 0; transform: none; }
  }

  html.js-enter .stage-card { transform: none; }

  body { transition-duration: 150ms; }

  .pane,
  .pane.is-active,
  .pane-status:not(.is-active),
  .face,
  .face-qr,
  .face-manual,
  .face.is-active {
    transform: none;
    filter: none;
  }

  .pane,
  .face {
    transition: opacity 150ms ease, visibility 0s linear 150ms;
  }

  .pane.is-active,
  .face.is-active,
  .stage-card[data-morph="connect"] .pane.is-active {
    transition: opacity 150ms ease, visibility 0s linear 0s;
  }

  .back-link,
  .pane-onboard[data-face="qr"] .back-link { transform: none; }

  .qr-skel::after { animation: none; }

  .qr-svg,
  .qr-box[data-qr="scanned"] .qr-svg,
  .qr-box[data-qr="confirmed"] .qr-svg {
    transform: none;
    filter: none;
    transition: opacity 140ms ease;
  }

  @starting-style {
    .qr-svg { opacity: 0; transform: none; filter: none; }
  }

  .scan-pill::after { animation: none; display: none; }
  .qr-overlay-expired .btn { transform: none; }

  .btn:active:not(:disabled):not([aria-disabled="true"]):not([aria-busy="true"]),
  .chip:active,
  .seg-opt:active { transform: none; }

  .btn-slot > *,
  .btn-busy,
  .arm-label-armed,
  .arm[data-armed="true"] .arm-label-idle,
  .btn[aria-busy="true"] .btn-label,
  .btn[aria-busy="true"] .copy-idle,
  .btn[aria-busy="true"] .copy-done,
  .btn[aria-busy="true"] .arm-label-idle,
  .btn[aria-busy="true"] .arm-label-armed {
    transform: none;
    filter: none;
  }

  .btn-slot > * { transition: opacity 120ms ease; }
  .spinner { animation: none; border-right-color: currentColor; opacity: 0.6; }

  .copy-done .icon,
  .copy-btn[data-copied="true"] .copy-done .icon,
  .copy-btn[data-copied="true"] .copy-idle {
    transform: none;
    filter: none;
    transition: opacity 120ms ease;
  }

  .arm-progress { display: none; }
  .arm-cancel { transform: none; transition: opacity 120ms ease, visibility 0s linear 120ms; }
  .arm-end .arm-cancel { transform: none; }
  .arm[data-armed="true"] .arm-btn { transition-duration: 120ms; }

  .fold-grid,
  .fold.is-open > .fold-grid,
  .reveal,
  .reveal.is-shown { transition-duration: 0ms; }

  .fold-chevron,
  .fold.is-open > .fold-trigger .fold-chevron { transition: none; }

  .fold-content,
  .fold.is-open > .fold-grid > .fold-inner > .fold-content {
    transform: none;
    transition: opacity 140ms ease;
  }

  .ai-picker,
  .ai-picker[data-open="true"] {
    transform: none;
    transition: opacity 120ms ease, visibility 0s linear 120ms;
  }

  .ai-picker[data-open="true"] { transition-delay: 0s; }

  .inner-panel, .input, .live-dot { transition-duration: 150ms; }

  .access-card:active { transform: none; }

  .saved-tick,
  .access-block[data-saved="true"] .saved-tick,
  .access-mark .icon,
  .access-card:has(.access-input:checked) .access-mark .icon,
  .pair-card,
  .pair-reveal.is-shown .pair-card,
  .pair-digit,
  .pair-reveal.is-shown .pair-digit {
    transform: none;
    transition: opacity 140ms ease;
  }

  .pair-reveal,
  .pair-reveal.is-shown { transition-duration: 0ms; }

  .help-tab-ind { transition: none; }
  .help-tab:active,
  .preset:active { transform: none; }

  .help-pane,
  .help-item { transform: none; transition: opacity 140ms ease; }

  .topbar { transition: opacity 150ms ease; }

  .pref-row[data-saved="true"] .saved-tick {
    transform: none;
    transition: opacity 140ms ease;
  }

  .check-row .switch-input,
  .check-row .switch-input::before { transition: background-color 150ms ease; }

  .missing-toggle .chevron,
  .missing-toggle[aria-expanded="true"] .chevron { transition: none; }

  @starting-style {
    .help-pane,
    .help-tabs[data-dir="back"] ~ .help-pane,
    .help-item { opacity: 0; transform: none; }
  }
}
`;

/** 返回可直接放进 <style nonce> 的样式文本。 */
export function renderOnboardingStyles() {
  return ONBOARDING_CSS;
}
