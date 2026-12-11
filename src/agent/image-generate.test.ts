import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateImages, sizeForAspect } from "./image-generate";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** 造一个「HTTP 200 但 body 是某个 JSON」的假响应。 */
function mockOk(body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: async () => text,
    headers: { get: (k: string) => headers[k] ?? null },
  }) as typeof fetch;
}

async function workspace() {
  return mkdtemp(path.join(tmpdir(), "veyra-imagegen-"));
}

describe("generateImages", () => {
  it("生成图片、落盘并上报进度", async () => {
    const dir = await workspace();
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    const progress: number[] = [];
    mockOk({ data: [{ b64_json: png }] }, { "x-lx-cost": "12" });

    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat", n: 1 },
      { workspace: dir, onProgress: (p) => progress.push(p) },
    );

    expect(result.ok).toBe(true);
    expect(result.images).toHaveLength(1);
    expect(result.images[0]!.mime).toBe("image/png");
    expect(result.images[0]!.b64).toBe(png);
    expect(result.images[0]!.rel).toMatch(/^\.VeyraWorker\/images\//);
    expect(result.cost?.credits).toBe("12");
    expect(progress[0]).toBe(5);
    expect(progress.at(-1)).toBe(100);
    await rm(dir, { recursive: true, force: true });
  });

  it("上游错误原样透出", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ error: { message: "积分不足" } }),
      headers: { get: () => null },
    }) as typeof fetch;
    const dir = await workspace();
    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe("积分不足");
    await rm(dir, { recursive: true, force: true });
  });

  /*
   * 下面几条是这次线上问题的回归：
   * 中转站把上游失败包成 HTTP 200（body 里是 error 或空 data），
   * 以前一律报「上游没有返回可用图片」，真实原因全被吞掉。
   */
  it("HTTP 200 但 body 是 error：透出上游原话", async () => {
    mockOk({ error: { message: "The requested model is unavailable.", code: "model_not_found" } });
    const dir = await workspace();
    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("The requested model is unavailable");
    expect(result.error).toContain("上游报错");
    await rm(dir, { recursive: true, force: true });
  });

  it("HTTP 200 但 data 是空数组：说清是空结果，不是「没有可用图片」", async () => {
    mockOk({ data: [] });
    const dir = await workspace();
    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("空结果");
    expect(result.error).not.toBe("上游没有返回可用图片");
    await rm(dir, { recursive: true, force: true });
  });

  it("HTTP 200 但缺 data 字段：报出原始片段", async () => {
    mockOk({ id: "abc", object: "image" });
    const dir = await workspace();
    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("没有 data 数组");
    await rm(dir, { recursive: true, force: true });
  });

  it("HTTP 200 但不是 JSON：把内容摘要带出来", async () => {
    mockOk("<html>502 Bad Gateway</html>");
    const dir = await workspace();
    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("不是 JSON");
    await rm(dir, { recursive: true, force: true });
  });

  it("data 有内容但全是空条目：说明哪一条都落不成图", async () => {
    mockOk({ data: [{}, {}] });
    const dir = await workspace();
    const result = await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("没有一条能落成图片");
    await rm(dir, { recursive: true, force: true });
  });
});

describe("sizeForAspect", () => {
  it("常见比例换算成像素档位", () => {
    expect(sizeForAspect("1:1")).toBe("1024x1024");
    expect(sizeForAspect("16:9")).toBe("1536x864");
    expect(sizeForAspect("9:16")).toBe("864x1536");
  });

  it("不认识的比例 / 空值：不带 size，交上游默认", () => {
    expect(sizeForAspect(undefined)).toBeUndefined();
    expect(sizeForAspect("")).toBeUndefined();
    expect(sizeForAspect("7:3")).toBeUndefined();
  });

  it("请求体里带上了 size", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    const spy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ b64_json: png }] }),
      headers: { get: () => null },
    });
    globalThis.fetch = spy as unknown as typeof fetch;
    const dir = await workspace();

    await generateImages(
      "https://example.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat", aspect: "16:9" },
      { workspace: dir },
    );

    const body = JSON.parse(String((spy.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.size).toBe("1536x864");
    await rm(dir, { recursive: true, force: true });
  });
});
