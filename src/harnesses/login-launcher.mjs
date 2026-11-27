import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 只允许这 8 个 AI 工具由本机配置页一键拉起官方登录窗口。
 * 参数写死在这里，绝不接受网页传入的命令或参数。
 */
export const HARNESS_LOGIN_SPECS = Object.freeze({
  claude: Object.freeze({ args: Object.freeze(['login']) }),
  gemini: Object.freeze({ args: Object.freeze([]) }),
  kiro: Object.freeze({ args: Object.freeze(['login']) }),
  'ark-coding-plan': Object.freeze({ args: Object.freeze(['init']) }),
  codex: Object.freeze({ args: Object.freeze(['login']) }),
  qoder: Object.freeze({ args: Object.freeze(['login']) }),
  opencode: Object.freeze({ args: Object.freeze(['auth', 'login']) }),
  omp: Object.freeze({ args: Object.freeze([]) }),
});

export const LOGIN_BUTTON_LABEL = '打开登录窗口';

export function isLoginLaunchableHarness(harnessId) {
  return Object.prototype.hasOwnProperty.call(HARNESS_LOGIN_SPECS, String(harnessId || '').trim());
}

/**
 * 已安装但未就绪时给前端的结构化动作；未就绪且不在白名单则明确告诉前端不支持一键拉起。
 * 已就绪返回 null，页面无需显示按钮。
 */
export function buildHarnessLoginAction(harnessId, ready) {
  if (ready) return null;
  const id = String(harnessId || '').trim();
  if (!id) return null;
  if (!isLoginLaunchableHarness(id)) {
    return { supported: false, harnessId: id };
  }
  return { supported: true, harnessId: id, buttonLabel: LOGIN_BUTTON_LABEL };
}

function fail(statusCode, error) {
  return { ok: false, statusCode, error };
}

/**
 * 用已探测到的绝对路径与白名单固定参数拉起官方登录。
 * Windows 下新开独立终端窗口供用户亲自完成账号登录；其他平台脱离当前进程直接启动。
 */
export function launchHarnessLogin({
  harnessId,
  binaryPath,
  platform = process.platform,
  spawnImpl = spawn,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  const id = String(harnessId || '').trim();
  if (!isLoginLaunchableHarness(id)) {
    return fail(400, '这个 AI 暂不支持一键打开登录窗口');
  }
  const resolvedBinary = String(binaryPath || '').trim();
  // 按目标系统的规则判断是不是绝对路径（Windows 路径要用 Windows 规则判断，与运行在哪台电脑无关）
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!resolvedBinary || !pathApi.isAbsolute(resolvedBinary)) {
    return fail(404, '没找到这个 AI 的安装位置，请先重新扫描电脑');
  }
  if (!existsSync(resolvedBinary)) {
    return fail(404, '这个 AI 的安装文件不见了，请重新安装后再试');
  }

  const args = HARNESS_LOGIN_SPECS[id].args.slice();
  const spawnOptions = {
    cwd,
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: platform !== 'win32',
  };

  let child;
  try {
    if (platform === 'win32') {
      // `start` 只负责开一个独立控制台窗口，命令与参数全部来自上面的白名单常量。
      child = spawnImpl(process.env.ComSpec || 'cmd.exe', ['/c', 'start', '', resolvedBinary, ...args], spawnOptions);
    } else {
      child = spawnImpl(resolvedBinary, args, spawnOptions);
    }
  } catch {
    return fail(500, '登录窗口没弹出来，请稍后再点一次');
  }
  child.unref?.();
  return { ok: true, harnessId: id, pid: child.pid || null };
}