import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function realPath(p) {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/**
 * 当前模块是不是被 `node 这个文件` 直接运行的。
 * 两边都先解开软链接再比：macOS 的 /tmp、/var 都指向 /private，文件夹路径里有软链接时，
 * 字面比较会误判成「不是直接运行」，脚本就什么都不做、静默成功退出。
 */
export function isDirectRun(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const a = realPath(argv1);
  const b = realPath(fileURLToPath(importMetaUrl));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
