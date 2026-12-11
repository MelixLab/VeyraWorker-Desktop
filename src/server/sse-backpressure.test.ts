import { describe, expect, it } from "vitest";

/**
 * SSE 背压：`response.write()` 返回 false 表示内核缓冲已满。
 *
 * 线上事故：多任务并行时整个界面卡死、F12 都唤不出来，过一会儿闪一下然后断开。
 * 根因是 broadcast 忽略了 write 的返回值 —— 未发出的数据在 node 进程内存里
 * 无限堆积，内存暴涨 → GC 风暴 → 事件循环卡死 → 后端失去响应。
 *
 * 这里把投递逻辑抽出来复刻，锁住三条纪律：
 *  1. write 返回 false 之后必须停止直接写，改为排队；
 *  2. 队列有上限，超了丢最旧的（丢几帧增量文本好过整个后端卡死）；
 *  3. drain 之后把积压的帧续写出去。
 */
type FakeClient = {
  queue: string[];
  queuedChars: number;
  draining: boolean;
  written: string[];
  /** 模拟内核缓冲：返回 false 表示这次写不进去 */
  accept: (frame: string) => boolean;
};

const MAX_CHARS = 1000;
const MAX_FRAMES = 50;

function enqueue(client: FakeClient, frame: string) {
  if (client.draining) {
    client.queue.push(frame);
    client.queuedChars += frame.length;
    while (
      client.queue.length > 1 &&
      (client.queuedChars > MAX_CHARS || client.queue.length > MAX_FRAMES)
    ) {
      const dropped = client.queue.shift();
      if (!dropped) break;
      client.queuedChars -= dropped.length;
    }
    return;
  }
  const ok = client.accept(frame);
  client.written.push(frame);
  if (!ok) client.draining = true;
}

function flush(client: FakeClient) {
  client.draining = false;
  while (client.queue.length) {
    const frame = client.queue[0];
    if (frame === undefined) break;
    const ok = client.accept(frame);
    client.written.push(frame);
    client.queue.shift();
    client.queuedChars -= frame.length;
    if (!ok) {
      client.draining = true;
      return;
    }
  }
}

function makeClient(accept: (frame: string) => boolean): FakeClient {
  return { queue: [], queuedChars: 0, draining: false, written: [], accept };
}

describe("SSE 背压", () => {
  it("缓冲有余量时直接写，不进队列", () => {
    const client = makeClient(() => true);
    enqueue(client, "a");
    enqueue(client, "b");
    expect(client.written).toEqual(["a", "b"]);
    expect(client.queue).toHaveLength(0);
    expect(client.draining).toBe(false);
  });

  it("write 返回 false 后停止直接写，改为排队", () => {
    let budget = 1; // 只接受第一帧
    const client = makeClient(() => {
      if (budget > 0) {
        budget -= 1;
        return true;
      }
      return false;
    });

    enqueue(client, "first");
    expect(client.draining).toBe(false);

    enqueue(client, "second"); // 内核满 → 返回 false
    expect(client.draining).toBe(true);

    enqueue(client, "third"); // 应该进队列，不再直接写
    enqueue(client, "fourth");
    expect(client.queue).toEqual(["third", "fourth"]);
    // 关键：只写过 first 和 second，后两帧没往内核里塞
    expect(client.written).toEqual(["first", "second"]);
  });

  it("drain 之后把积压的帧续写出去", () => {
    let budget = 1;
    const client = makeClient(() => {
      if (budget > 0) {
        budget -= 1;
        return true;
      }
      return false;
    });

    enqueue(client, "a");
    enqueue(client, "b"); // 满
    enqueue(client, "c");
    enqueue(client, "d");
    expect(client.queue).toEqual(["c", "d"]);

    // 内核腾空
    budget = 100;
    flush(client);

    expect(client.queue).toHaveLength(0);
    expect(client.draining).toBe(false);
    expect(client.written).toContain("c");
    expect(client.written).toContain("d");
  });

  it("队列超上限时丢最旧的帧，不会无限增长", () => {
    const client = makeClient(() => false); // 永远写不进去
    enqueue(client, "x"); // 触发 draining

    for (let i = 0; i < 500; i += 1) {
      enqueue(client, `frame-${i}-`.padEnd(50, "z"));
    }

    // 队列被压回上限内，内存不会无限涨
    expect(client.queuedChars).toBeLessThanOrEqual(MAX_CHARS + 60);
    expect(client.queue.length).toBeLessThanOrEqual(MAX_FRAMES);
    // 最新的一定还在（丢的是最旧的）
    expect(client.queue[client.queue.length - 1]).toContain("frame-499");
  });

  it("持续写入但一直 draining 时，内存不随事件数增长", () => {
    const client = makeClient(() => false);
    enqueue(client, "trigger");

    const sizes: number[] = [];
    for (let round = 0; round < 10; round += 1) {
      for (let i = 0; i < 100; i += 1) enqueue(client, "y".repeat(100));
      sizes.push(client.queuedChars);
    }

    // 稳定在上限附近，不随总事件数线性增长
    const first = sizes[1];
    const last = sizes[sizes.length - 1];
    expect(last).toBeLessThanOrEqual(MAX_CHARS + 200);
    expect(Math.abs(last - first)).toBeLessThan(MAX_CHARS);
  });
});
