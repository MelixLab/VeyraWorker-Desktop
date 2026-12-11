import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "../agent/session-store.js";

/**
 * 回归：工具消息里的图片必须落盘成 assets + imageRefs。
 *
 * 线上现象：生图成功，工具行和会话结尾都能看到图；但**刷新或切换会话后
 * 图全没了，只剩一句「工具调用」**。
 *
 * 真因：runtime.pushToolMessage 落盘前主动把 message.images 置空，
 * 理由是"base64 会让会话文件膨胀"。担心是对的，但解法错了 ——
 * appendMessage 本来就会把 base64 写进 sessions/assets/、
 * JSONL 里只留 imageRefs（stripMessageAssets + persistAssets）。
 * 提前剥掉等于把整套资产管线绕过去。
 *
 * 这里从存储层锁住正确行为：带图的工具消息落盘后，
 * JSONL 里不能有 base64、必须有 imageRefs、必须能在 assets 目录找到文件。
 */

let dir = "";
let workspace = "";

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "veyra-toolimg-"));
  workspace = await mkdtemp(path.join(tmpdir(), "veyra-toolimg-ws-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005fe02fe0def4a3d0000000049454e44ae426082",
  "hex",
);

describe("工具消息的图片必须落盘（刷新后还能看到）", () => {
  it("36KB 的图：JSONL 只留 imageRefs，assets 里有真文件", async () => {
    const filePath = path.join(dir, "tool-image.jsonl");
    const store = await SessionStore.create(filePath, workspace);
    const b64 = PNG.toString("base64");

    await store.appendMessage({ role: "user", content: "画只猫" });
    await store.appendMessage({
      role: "tool",
      content: "已生成 1 张图片",
      tool_call_id: "call_1",
      name: "generate_image",
      images: [{ data: b64, mimeType: "image/png" }],
    });
    await store.flush();
    const sessionId = store.id;
    await store.close();

    const raw = await readFile(filePath, "utf8");
    // 1) JSONL 里绝不能出现 base64 大块（否则会话文件会膨胀几个数量级）
    expect(raw.includes(b64)).toBe(false);
    // 2) 必须留下落盘引用
    expect(raw).toContain("imageRefs");
    expect(raw).toContain("image/png");

    // 3) assets 目录里真的有文件，且内容一致
    const assetsDir = path.join(dir, "assets", sessionId);
    const files = await readdir(assetsDir);
    expect(files.length).toBe(1);
    const bytes = await readFile(path.join(assetsDir, files[0]));
    expect(bytes.equals(PNG)).toBe(true);
  });

  it("重新加载会话后，工具消息能还原出图片（这就是刷新后还看得见的原因）", async () => {
    const filePath = path.join(dir, "tool-image-reload.jsonl");
    const store = await SessionStore.create(filePath, workspace);
    const b64 = PNG.toString("base64");

    await store.appendMessage({ role: "user", content: "画只猫" });
    await store.appendMessage({
      role: "tool",
      content: "已生成 1 张图片",
      tool_call_id: "call_2",
      name: "generate_image",
      images: [{ data: b64, mimeType: "image/png" }],
    });
    await store.flush();
    await store.close();

    /*
     * 模拟"刷新/切会话"：从磁盘重新读。
     *
     * 注意两个不同的视图：
     *  - entries 里的 message.images —— 内存/模型用的，hydrateImages 会把图读回来；
     *  - messages getter —— 故意剥掉 base64 的轻量版（给 API 回放），本来就不带图。
     * 所以这条断言必须查 entries，查 messages 永远为空。
     */
    const reloaded = await SessionStore.load(filePath);
    const toolEntry = reloaded.entries.find(
      (entry) =>
        entry.type === "message" &&
        (entry.message as { role?: string }).role === "tool",
    );
    expect(toolEntry).toBeTruthy();
    const images = (toolEntry as unknown as { message: { images?: Array<{ mimeType?: string }> } })
      .message.images;
    expect(images?.length).toBe(1);
    expect(images?.[0]?.mimeType).toBe("image/png");

    // 给前端回放的版本要带 imageRefs（前端靠它拼 assetUrl 显示历史图）
    const client = reloaded.messagesForClient.find((m) => m.role === "tool");
    const refs = (client as { imageRefs?: Array<{ file: string }> } | undefined)?.imageRefs;
    expect(refs?.length).toBe(1);
    expect(refs?.[0]?.file).toMatch(/\//);
    await reloaded.close();
  });

  it("没有图片的工具消息照常落盘，不产生 assets 目录", async () => {
    const filePath = path.join(dir, "tool-plain.jsonl");
    const store = await SessionStore.create(filePath, workspace);
    const sessionId = store.id;

    await store.appendMessage({
      role: "tool",
      content: "3 行输出",
      tool_call_id: "call_3",
      name: "read_file",
    });
    await store.flush();
    await store.close();

    const raw = await readFile(filePath, "utf8");
    expect(raw).not.toContain("imageRefs");
    const assetsDir = path.join(dir, "assets", sessionId);
    await expect(readdir(assetsDir)).rejects.toThrow();
  });
});
