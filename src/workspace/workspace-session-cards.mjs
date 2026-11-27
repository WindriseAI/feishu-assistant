/**
 * 兼容导出入口：
 * - 纯 Card 2.0 视图构建已抽离至 src/workspace/workspace-cards-view.mjs（DP6）；
 * - 工作目录/撤回/历史会话控制器插件已抽离至 src/workspace/workspace-plugin.mjs（DP7）。
 */
export {
  buildCompactHintElements,
  buildCompactResultCard,
  buildDiffAndUndoCard,
  buildRepoSelectorCard,
  buildSessionResumeCard,
} from './workspace-cards-view.mjs';
export { createWorkspaceSessionPlugin } from './workspace-plugin.mjs';
