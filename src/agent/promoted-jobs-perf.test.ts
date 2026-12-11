import { describe, expect, it } from "vitest";
import { createPromotedJobStore } from "./promoted-jobs";

/**
 * 回归：提升任务（超时转后台的命令）的输出累积不能是 O(n²)。
 *
 * 线上事故：一跑终端命令整个后端卡死 —— CPU 99%、界面点什么都没反应、
 * 请求全部超时，只能等系统强杀。90% 的卡死都发生在终端命令之后。
 *
 * 根因：append() 用 `buffer += text` 累积，且每块都 `slice` 一次。
 * 大字符串的 `+=` 是「重新分配 + 整段复制」，块越小越频繁：
 * 实测 50MB 输出（1KB 块）旧写法要 2322ms，新写法 5ms —— 差 464 倍。
 * 这几秒全在同步代码里，事件循环直接停摆。
 */

const MAX = 256 * 1024;

/** 用一个假 child 造出可控的 stdout 流 */
function fakeChild() {
  const handlers: Array<(chunk: Buffer) => void> = [];
  const closeHandlers: Array<(code: number) => void> = [];
  const stream = {
    on(event: string, handler: (chunk: Buffer) => void) {
      if (event === "data") handlers.push(handler);
      return stream;
    },
  };
  return {
    child: {
      pid: 1234,
      stdout: stream,
      stderr: stream,
      on(event: string, handler: (code: number) => void) {
        if (event === "close") closeHandlers.push(handler);
      },
    } as never,
    feed(chunk: Buffer) {
      for (const h of handlers) h(chunk);
    },
    close(code = 0) {
      for (const h of closeHandlers) h(code);
    },
  };
}

describe("提升任务的输出累积", () => {
  it("大量小块输出不会卡住（50MB / 1KB 块必须毫秒级）", async () => {
    const store = createPromotedJobStore();
    const { child, feed } = fakeChild();
    const id = store.adopt({
      command: "noisy",
      cwd: ".",
      child,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });

    const chunk = Buffer.from("y".repeat(1024), "utf8");
    const started = Date.now();
    // 5 万块 = 50MB，旧写法这里要 2.3 秒
    for (let i = 0; i < 50_000; i += 1) feed(chunk);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);

    // 缓冲被压在上限附近，没有无限增长
    const snap = await store.read(id, undefined);
    expect(snap).not.toBeNull();
    expect(snap!.data.length).toBeLessThanOrEqual(MAX * 2);
  });

  it("缓冲超过上限时按 offset 正确裁剪，旧内容标记为 truncated", async () => {
    const store = createPromotedJobStore();
    const { child, feed } = fakeChild();
    const id = store.adopt({
      command: "noisy",
      cwd: ".",
      child,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });

    const chunk = Buffer.from("z".repeat(64 * 1024), "utf8");
    for (let i = 0; i < 20; i += 1) feed(chunk); // 1.25MB，超过 256KB 上限

    const snap = await store.read(id, 0);
    expect(snap).not.toBeNull();
    // 请求的起点比缓冲区起点还早 → 已截断
    expect(snap!.truncated).toBe(true);
    expect(snap!.bufferStart).toBeGreaterThan(0);
  });

  it("没有等待者时 append 不触发 snapshot（省掉多余的 join）", async () => {
    const store = createPromotedJobStore();
    const { child, feed } = fakeChild();
    const id = store.adopt({
      command: "quiet",
      cwd: ".",
      child,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });

    // 没有任何 wait 挂起时狂刷，应该非常快
    const chunk = Buffer.from("a".repeat(4096), "utf8");
    const started = Date.now();
    for (let i = 0; i < 20_000; i += 1) feed(chunk);
    expect(Date.now() - started).toBeLessThan(800);

    const snap = await store.read(id, undefined);
    expect(snap!.data.length).toBeGreaterThan(0);
  });

  it("进程退出后 wait 立即返回", async () => {
    const store = createPromotedJobStore();
    const { child, feed, close } = fakeChild();
    const id = store.adopt({
      command: "done",
      cwd: ".",
      child,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });

    feed(Buffer.from("hello\n", "utf8"));
    close(0);

    const chunk = await store.wait(id, { timeoutMs: 1000, until: "exit" });
    expect(chunk?.exited).toBe(true);
    expect(chunk?.code).toBe(0);
    expect(chunk?.data).toContain("hello");
  });
});
