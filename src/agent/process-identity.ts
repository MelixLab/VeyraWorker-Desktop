/**
 * 进程身份：用来区分「同一个进程留下的未闭合回合」和「上一个进程留下的」。
 *
 * 为什么需要它：recoverSession 会在每次切换会话时跑，看到 turn_start 没有
 * turn_end 就一律标成 interrupted，并显示「上次生成被应用退出中断」。
 * 但同进程内回合刚结束、收尾还没落盘时切回来，也会命中这个判断 —— 用户明明
 * 一直开着界面，却被告知「应用退出中断」，而且那条记录会一直留在会话里。
 *
 * 判定依据：pid + 进程启动时间。只比较 pid 不够（系统会复用 pid），
 * 加上启动时刻就基本不会撞。
 */
import process from "node:process";

let cached: string | null = null;

/** 当前进程的稳定标识；同一进程内永远返回同一个值。 */
export function currentProcessId(): string {
  if (cached) return cached;
  const pid = process.pid;
  // 进程启动时刻：用运行时长倒推，避免依赖平台 API
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);
  cached = `${pid}@${startedAt}`;
  return cached;
}

/** 某个 turn_start 是否由当前进程发起（老数据没有该字段时返回 false）。 */
export function isCurrentProcess(processId: string | undefined): boolean {
  if (!processId) return false;
  return processId === currentProcessId();
}
