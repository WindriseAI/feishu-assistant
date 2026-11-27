/**
 * 兼容导出入口：
 * - AI 目录真源已下沉至 src/harnesses/catalog.mjs（DP3）；
 * - 纯 Card 2.0 视图构建已抽离至 src/harness-cards-view.mjs（DP6）；
 * - 卡片回调控制器已抽离至 src/harnesses/model-action-controller.mjs（DP7）。
 */
export { HARNESS_CATALOG, getHarnessMeta } from './harnesses/catalog.mjs';
export {
  DIAGNOSE_BUTTON_LABEL,
  DIAGNOSE_HINT,
  buildHarnessSelectorCard,
  buildQuotaFallbackCard,
  describeSelection,
  getDiscoveredModelsForHarness,
  normalizeHarnessEntry,
} from './harness-cards-view.mjs';
export { handleModelCardAction } from './harnesses/model-action-controller.mjs';
