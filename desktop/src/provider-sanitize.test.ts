import { describe, expect, it } from "vitest";
import { sanitizeProviders } from "./provider-sanitize";

describe("sanitizeProviders", () => {
  it("缺 model 的记录补成空串，不会让下游 model.trim() 崩", () => {
    const out = sanitizeProviders([{ id: "a", name: "A", baseUrl: "u" }]);
    expect(out[0].model).toBe("");
    expect(out[0].id).toBe("a");
  });

  it("model 为 undefined / null / 数字 都兜成字符串", () => {
    const out = sanitizeProviders([
      { id: "a", model: undefined },
      { id: "b", model: null },
      { id: "c", model: 42 },
    ]);
    expect(out.map((p) => p.model)).toEqual(["", "", ""]);
  });

  it("正常记录原样保留，不丢字段", () => {
    const out = sanitizeProviders([
      { id: "x", name: "N", baseUrl: "/v1", model: "deepseek-chat", enabled: false },
    ]);
    expect(out[0]).toEqual({
      id: "x",
      name: "N",
      baseUrl: "/v1",
      model: "deepseek-chat",
      enabled: false,
    });
  });

  it("displayName 非字符串时转成字符串", () => {
    const out = sanitizeProviders([{ id: "a", model: "m", displayName: 123 }]);
    expect(out[0].displayName).toBe("123");
  });

  it("null / 非对象条目退化成空壳而不是抛异常", () => {
    const out = sanitizeProviders([null as unknown as Record<string, unknown>]);
    expect(out[0]).toEqual({ id: "", name: "", baseUrl: "", model: "" });
  });

  it("空数组返回空数组", () => {
    expect(sanitizeProviders([])).toEqual([]);
  });
});
