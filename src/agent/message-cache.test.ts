import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "./session-store.js";

/**
 * `session.messages` 是个 getter：每次读都会 filter + map 出全新数组。
 *
 * 线上事故：多任务跑一会儿后端内存涨到 3GB、请求开始 408 超时、
 * 界面「动画还在动但点什么都没反应」。而磁盘上最大的会话文件才 4.6MB ——
 * 差了两个数量级，说明是内存里被反复重建出来的垃圾。
 *
 * 具体的放大器在 runtime.ts 的 lastUserMessage：
 *   for (…; index = session.messages.length - 1; …) { session.messages[index] }
 * 循环条件里每轮都调一次 getter，N 条消息就是 N 次全量重建 —— O(n²)。
 *
 * 这里锁住两点：
 *  1. 连续多次读 messages 拿到的是同一个数组（有缓存）；
 *  2. 写入新消息后缓存失效，能读到新内容。
 */

let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "veyra-msgcache-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("messages getter 缓存", () => {
  it("连续读取返回同一个数组引用（不再每次重建）", async () => {
    const filePath = path.join(dir, "cache.jsonl");
    const store = await SessionStore.create(filePath, dir);
    await store.appendMessage({ role: "user", content: "你好" });
    await store.flush();

    const first = store.messages;
    const second = store.messages;
    const third = store.messages;

    // 关键：三次读必须是同一个数组对象，否则热路径里就是 O(n) × N 次分配
    expect(second).toBe(first);
    expect(third).toBe(first);
    await store.close();
  });

  it("追加消息后缓存失效，能读到新内容", async () => {
    const filePath = path.join(dir, "invalidate.jsonl");
    const store = await SessionStore.create(filePath, dir);
    await store.appendMessage({ role: "user", content: "第一条" });
    await store.flush();

    const before = store.messages;
    expect(before).toHaveLength(1);

    await store.appendMessage({ role: "assistant", content: "第二条" });
    await store.flush();

    const after = store.messages;
    // 必须是新数组，且包含新消息
    expect(after).not.toBe(before);
    expect(after).toHaveLength(2);
    expect(after[1]?.content).toBe("第二条");
    await store.close();
  });

  it("循环里 N 次读取不会产生 N 个数组（这是 O(n²) 的判据）", async () => {
    const filePath = path.join(dir, "loop.jsonl");
    const store = await SessionStore.create(filePath, dir);
    for (let i = 0; i < 50; i += 1) {
      await store.appendMessage({ role: "user", content: `消息 ${i}` });
    }
    await store.flush();

    // 模拟 lastUserMessage 的写法：循环条件里反复调 getter
    const seen = new Set<unknown>();
    for (let index = store.messages.length - 1; index >= 0; index -= 1) {
      seen.add(store.messages);
    }

    // 全部是同一个数组 → 只分配了一次
    expect(seen.size).toBe(1);
    await store.close();
  });

  it("带图片的消息也能正确缓存（stripMessageAssets 会新建对象）", async () => {
    const filePath = path.join(dir, "withimage.jsonl");
    const store = await SessionStore.create(filePath, dir);
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    await store.appendMessage({ role: "user", content: "看图" });
    await store.appendMessage({
      role: "tool",
      content: "结果",
      tool_call_id: "c1",
      name: "generate_image",
      images: [{ data: png, mimeType: "image/png" }],
    });
    await store.flush();

    const a = store.messages;
    const b = store.messages;
    expect(b).toBe(a);
    // 缓存的是剥掉 base64 后的轻量版
    expect(JSON.stringify(a)).not.toContain(png);
    await store.close();
  });
});
