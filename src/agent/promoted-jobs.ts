import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { createAnsiStripper, type AnsiStripper } from "./exec/ansi.js";
import { killProcessTree } from "./exec/process-tree.js";
import type { JobChunk, JobInfo, JobManager } from "./jobs.js";

/**
 * 超时被「提升」为后台任务的前台命令。
 *
 * 前台命令超时后不杀进程：capture 把还活着的子进程连同已采集的输出交出来，
 * 这里接着读它的 stdout/stderr，对外表现得和普通 job 一样（offset 增量读、wait、kill），
 * 这样模型可以用 job 工具继续等它，而不是白等两分钟拿一个失败。
 *
 * 只存在于 agent 进程内：这些进程不是 PTY，用户看不到终端页签，也没有 stdin。
 */

const BUFFER_MAX_CHARS = 256 * 1024;
/** 超过上限后一次裁到 75%：避免「每来一块都裁一次」的抖动 */
const TRIM_TARGET_RATIO = 0.75;
const JOB_RETENTION_MS = 10 * 60 * 1000;
const MAX_PROMOTED_JOBS = 8;

type PromotedJob = {
  id: string;
  command: string;
  cwd: string;
  startedAt: string;
  child: ChildProcess;
  /**
   * 输出分块累积。
   *
   * 不能用 `buffer += text`：大字符串上的 `+=` 是「重新分配 + 整段复制」，
   * 持续输出的命令（日志 / 进度条 / 编译输出）每来一块就复制一次当前全部内容，
   * 累计 O(n²)。一条输出几百 MB 的命令足以把事件循环占死几十秒 ——
   * 这正是「一跑终端命令就整个卡死、CPU 99%、界面点什么都没反应」的成因。
   */
  chunks: string[];
  /** chunks 里当前的字符总数 */
  chars: number;
  /** 已被裁掉的字符数（对外 offset 的基准） */
  droppedChars: number;
  exited: boolean;
  code: number | null;
  exitedAt?: number;
  /** 有新输出 / 退出时唤醒所有等待者 */
  waiters: Set<() => void>;
  stdout: StringDecoder;
  stderr: StringDecoder;
  stdoutAnsi: AnsiStripper;
  stderrAnsi: AnsiStripper;
};

export type PromotedJobStore = JobManager & {
  /** 接管一个超时的前台进程，返回它的 job id */
  adopt(input: {
    command: string;
    cwd: string;
    child: ChildProcess;
    stdout: Buffer;
    stderr: Buffer;
  }): string;
};

/** 把分块拼成字符串（只有真正需要读内容时才调用） */
function joinChunks(job: PromotedJob): string {
  return job.chunks.length === 1 ? job.chunks[0]! : job.chunks.join("");
}

/** 裁掉最旧的内容，一次裁到目标水位（不是每块都裁） */
function trimJob(job: PromotedJob): void {
  const target = Math.floor(BUFFER_MAX_CHARS * TRIM_TARGET_RATIO);
  while (job.chars > target && job.chunks.length > 1) {
    const dropped = job.chunks.shift();
    if (dropped === undefined) break;
    job.chars -= dropped.length;
    job.droppedChars += dropped.length;
  }
  // 只剩一块但还超长：从头部截断这一块
  if (job.chars > BUFFER_MAX_CHARS && job.chunks.length === 1) {
    const only = job.chunks[0]!;
    const cut = job.chars - target;
    job.chunks[0] = only.slice(cut);
    job.chars -= cut;
    job.droppedChars += cut;
  }
}

export function createPromotedJobStore(): PromotedJobStore {
  const jobs = new Map<string, PromotedJob>();

  const reap = (): void => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.exited && job.exitedAt !== undefined && now - job.exitedAt >= JOB_RETENTION_MS) {
        jobs.delete(id);
      }
    }
  };

  // 不清空 waiters：until=exit 的等待要活到进程退出，check 自己在 finish 时摘掉
  const wake = (job: PromotedJob): void => {
    for (const check of [...job.waiters]) check();
  };

  /**
   * 追加输出。
   *
   * 三条纪律（都是踩过坑才加上的）：
   *  1. 只往数组里 push，不做大字符串拼接（避免 O(n²) 复制）；
   *  2. 超限时一次裁掉一大块，而不是每块都裁；
   *  3. 没有等待者就不唤醒 —— 否则每个 chunk 都要跑一遍 snapshot()，
   *     而 snapshot 本身要 join 整个缓冲，等于把上面的优化又抵消掉。
   */
  const append = (job: PromotedJob, text: string): void => {
    if (!text) return;
    job.chunks.push(text);
    job.chars += text.length;
    if (job.chars > BUFFER_MAX_CHARS * 1.5) trimJob(job);
    if (job.waiters.size) wake(job);
  };

  const snapshot = (job: PromotedJob, offset: number | undefined): JobChunk => {
    const requested = offset === undefined ? job.droppedChars : Math.max(0, Math.floor(offset));
    const from = Math.max(requested, job.droppedChars);
    const full = joinChunks(job);
    return {
      data: full.slice(from - job.droppedChars),
      offset: job.droppedChars + job.chars,
      bufferStart: job.droppedChars,
      truncated: requested < job.droppedChars,
      exited: job.exited,
      code: job.code,
    };
  };

  /** 等到有新输出、进程退出或到点；返回时的 chunk 覆盖 from 之后的全部内容 */
  const waitFor = (job: PromotedJob, from: number, timeoutMs: number, until: "exit" | "output") =>
    new Promise<JobChunk>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        job.waiters.delete(check);
        resolve(snapshot(job, from));
      };
      const check = (): void => {
        // 先判退出：不必每次都 join 整个缓冲
        if (job.exited) {
          finish();
          return;
        }
        // from 是绝对 offset；当前末尾也是绝对 offset，直接比
        const end = job.droppedChars + job.chars;
        if (until === "output" && end > from) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      job.waiters.add(check);
      check();
    });

  return {
    async start() {
      throw new Error("Promoted jobs cannot be started directly; use run_command.");
    },
    adopt({ command, cwd, child, stdout, stderr }) {
      reap();
      if (jobs.size >= MAX_PROMOTED_JOBS) {
        const oldest = [...jobs.values()].find((job) => job.exited) ?? [...jobs.values()][0];
        if (oldest) jobs.delete(oldest.id);
      }
      const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
      const job: PromotedJob = {
        id,
        command,
        cwd,
        startedAt: new Date().toISOString(),
        child,
        chunks: [],
        chars: 0,
        droppedChars: 0,
        exited: false,
        code: null,
        waiters: new Set(),
        stdout: new StringDecoder("utf8"),
        stderr: new StringDecoder("utf8"),
        stdoutAnsi: createAnsiStripper(),
        stderrAnsi: createAnsiStripper(),
      };
      jobs.set(id, job);
      append(job, stdout.toString("utf8"));
      if (stderr.length) append(job, `\n--- stderr ---\n${stderr.toString("utf8")}`);

      child.stdout?.on("data", (chunk: Buffer) => {
        append(job, job.stdout.write(job.stdoutAnsi.push(chunk)));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        append(job, job.stderr.write(job.stderrAnsi.push(chunk)));
      });
      child.on("close", (code) => {
        append(job, job.stdout.end() + job.stderr.end());
        job.exited = true;
        job.code = code;
        job.exitedAt = Date.now();
        wake(job);
      });
      child.on("error", (error) => {
        append(job, `\n[spawn error] ${error.message}\n`);
        job.exited = true;
        job.exitedAt = Date.now();
        wake(job);
      });
      return id;
    },
    async read(id, offset) {
      const job = jobs.get(id);
      return job ? snapshot(job, offset) : null;
    },
    async wait(id, options) {
      const job = jobs.get(id);
      if (!job) return null;
      /*
       * 不带 offset = 「从现在起等新内容」。
       * until=exit 时要拿**全部**已积累的输出，所以起点得是缓冲区起点而不是末尾 ——
       * 否则进程一退出，wait 返回的 data 是空的，调用方拿不到任何输出。
       */
      const from =
        options.offset !== undefined
          ? Math.max(0, options.offset)
          : options.until === "exit"
            ? job.droppedChars
            : job.droppedChars + job.chars;
      return await waitFor(job, from, options.timeoutMs, options.until);
    },
    async write() {
      // 前台命令没有 stdin：提升出来的任务也不接受输入
    },
    async kill(id) {
      const job = jobs.get(id);
      if (!job) return;
      if (!job.exited) killProcessTree(job.child);
      jobs.delete(id);
    },
    async list() {
      reap();
      return [...jobs.values()].map(
        (job): JobInfo => ({
          id: job.id,
          command: job.command,
          cwd: job.cwd,
          startedAt: job.startedAt,
          exited: job.exited,
          code: job.code,
        }),
      );
    },
  };
}
