import { describe, expect, it } from "vitest";
import { decodeCommandOutput } from "./encoding";

/**
 * 性能回归：解码大块终端输出不能把事件循环占死。
 *
 * 线上事故：一跑终端命令整个后端卡死 —— 界面「动画还在动但点什么都没反应」、
 * CPU 99%、请求全部超时 408，只能等系统强杀。
 *
 * 根因：decodeCommandOutput 按行分段解码，而 decodeOutputSegment 里
 * 每段都 `new TextDecoder("utf-8", { fatal: true })`。1MB 输出、几万行
 * 就是几万个 TextDecoder 构造，每个几百微秒 → 几十秒纯同步 CPU。
 *
 * 这里用「非 ASCII + 大量换行」的真实形态（中文日志、带颜色的构建输出）
 * 来测：修好后应该快一到两个数量级。
 */

/** 造一段接近真实的命令输出：大量行、每行有中文和 ASCII 混合 */
function makeOutput(lines: number): Buffer {
  const parts: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    // 每行都有非 ASCII → 每行都会走 TextDecoder 分支（最坏情况）
    parts.push(`[${i}] 编译中 src/module-${i}.ts → 输出完成 ✓`);
  }
  return Buffer.from(parts.join("\n"), "utf8");
}

describe("decodeCommandOutput 性能", () => {
  it("3 万行中文输出能在 1 秒内解完", () => {
    const buffer = makeOutput(30_000);
    const started = Date.now();
    const text = decodeCommandOutput(buffer, "gb18030");
    const elapsed = Date.now() - started;

    // 内容正确
    expect(text).toContain("编译中");
    expect(text.split("\n").length).toBe(30_000);

    // 关键：以前这里是几十秒，现在必须毫秒级
    expect(elapsed).toBeLessThan(1000);
  });

  it("1MB 纯 ASCII 输出（最快路径）同样要快", () => {
    const buffer = Buffer.from("x".repeat(1024 * 1024), "utf8");
    const started = Date.now();
    decodeCommandOutput(buffer);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("重复解码不累积开销（解码器被复用，不会越跑越慢）", () => {
    const buffer = makeOutput(5_000);

    const t1 = Date.now();
    decodeCommandOutput(buffer, "gb18030");
    const first = Date.now() - t1;

    const t2 = Date.now();
    for (let i = 0; i < 5; i += 1) decodeCommandOutput(buffer, "gb18030");
    const fiveMore = Date.now() - t2;

    // 5 次的总耗时不该超过单次的 10 倍（复用后是线性，不会退化）
    expect(fiveMore).toBeLessThan(Math.max(first * 10, 2000));
  });

  it("非法 UTF-8 走旧码页回退仍然正确且不慢", () => {
    // GBK 编码的中文（UTF-8 解会失败）
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0xd6, 0xd0, 0xce, 0xc4]);
    const started = Date.now();
    const text = decodeCommandOutput(gbk, "gb18030");
    expect(Date.now() - started).toBeLessThan(500);
    expect(text).toContain("中文");
  });
});
