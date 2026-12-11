import { describe, expect, it } from "vitest";
import { formatStallFrame } from "./stall-monitor.js";

const moduleUrl = new URL("../agent/sse.js", import.meta.url).href;
const frame = { functionName: "private conversation", url: moduleUrl, lineNumber: 11 };

describe("stall report frame privacy", () => {
  it("prints only the packaged relative module and one-based line", () => {
    expect(formatStallFrame(frame)).toBe("agent/sse.js:12");
  });

  it.each([
    "", "node:internal/private", "data:text/javascript,secret", "https://example.org/agent/sse.js",
    "file:///private/workspace/agent/sse.js", "agent/sse.js",
    new URL("./private-project.js", moduleUrl).href,
    moduleUrl.replace("/sse.js", "/private/../sse.js"), `${moduleUrl}?token=secret`, `${moduleUrl}#secret`,
  ])("redacts unverified URL %s entirely", url => {
    expect(formatStallFrame({ ...frame, url })).toBe("[unknown]");
  });

  it.each([
    ["RegExp: private pattern", "[regexp]"], ["(garbage collector)", "[gc]"],
    ["(idle)", "[idle]"], ["(program)", "[program]"], ["(root)", "[root]"],
  ])("uses a constant label for %s", (functionName, label) => {
    expect(formatStallFrame({ ...frame, url: "", functionName })).toBe(label);
  });

  it.each([-1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER])("redacts invalid line %s", lineNumber => {
    expect(formatStallFrame({ ...frame, lineNumber })).toBe("[unknown]");
  });
});
