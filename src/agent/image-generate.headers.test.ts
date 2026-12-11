import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateImages } from "./image-generate";

/**
 * 线上事故的回归测试：
 *
 * 现象：点生图，**几十毫秒**就失败，报「上游没有返回可用图片」，但云端后台
 * 一条调用记录都查不到 —— 请求压根没到云端。
 *
 * 真因链：
 *  1. 走凌汐节点时，网关要求 `x-client-ip` 声明访问来源；
 *  2. 生图链路没带这个头（对话链路一直带着），于是节点**本地直接拒**；
 *  3. 拒绝的响应是 `HTTP 200 + {code:40301, message:"无法识别访问来源", data:{...}}`
 *     —— data 是个对象，不是图片数组；
 *  4. 代码只判断 data 是不是数组，得到「200 但没图」，就报「没有可用图片」，
 *     把真正的原因（本地被拒）完全盖掉。
 *
 * 所以这里锁两件事：头必须带上、业务错误必须透出原话。
 */

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockJson(body: unknown, status = 200) {
  const spy = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
  });
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

async function workspace() {
  return mkdtemp(path.join(tmpdir(), "veyra-img-headers-"));
}

describe("生图链路必须带上 provider 的额外请求头", () => {
  it("extraHeaders 会合并进请求头（x-client-ip 就靠它）", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    const spy = mockJson({ data: [{ b64_json: png }] });
    const dir = await workspace();

    await generateImages(
      "http://node.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      {
        workspace: dir,
        extraHeaders: { "x-client-ip": "1.2.3.4", "x-trace": "abc" },
      },
    );

    const init = spy.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["x-client-ip"]).toBe("1.2.3.4");
    expect(headers["x-trace"]).toBe("abc");
    // 原有头不能被覆盖掉
    expect(headers["content-type"]).toBe("application/json");
    expect(String(headers["authorization"])).toContain("key");
    await rm(dir, { recursive: true, force: true });
  });

  it("没传 extraHeaders 时不额外加头（不影响别的供应商）", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    const spy = mockJson({ data: [{ b64_json: png }] });
    const dir = await workspace();

    await generateImages(
      "https://api.openai.com/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );

    const headers = (spy.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers["x-client-ip"]).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("网关业务错误必须透出原话，不能报成「没有可用图片」", () => {
  it("40301 无法识别访问来源：报出 code 和原因", async () => {
    mockJson({
      code: 40301,
      message: "无法识别访问来源，请改用主站访问",
      data: { reason: "unknown-source", used: 0, quota: 5368709120, ip: "", home: "https://lingxi.xiguastudio.top" },
    });
    const dir = await workspace();

    const result = await generateImages(
      "http://node.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("40301");
    expect(result.error).toContain("无法识别访问来源");
    expect(result.error).toContain("unknown-source");
    // 必须能指导用户去查 x-client-ip，而不是一句没信息量的「没有可用图片」
    expect(result.error).toContain("x-client-ip");
    expect(result.error).not.toBe("上游没有返回可用图片");
    await rm(dir, { recursive: true, force: true });
  });

  it("其他业务码也透出（不限于 40301）", async () => {
    mockJson({ code: 429, message: "额度已用完", data: {} });
    const dir = await workspace();

    const result = await generateImages(
      "http://node.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("429");
    expect(result.error).toContain("额度已用完");
    await rm(dir, { recursive: true, force: true });
  });

  it("code=0 不算错误，正常按 data 处理", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    mockJson({ code: 0, message: "ok", data: [{ b64_json: png }] });
    const dir = await workspace();

    const result = await generateImages(
      "http://node.test/v1",
      "key",
      { model: "gpt-image-2.5", prompt: "a cat" },
      { workspace: dir },
    );

    expect(result.ok).toBe(true);
    expect(result.images).toHaveLength(1);
    await rm(dir, { recursive: true, force: true });
  });
});
