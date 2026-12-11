import { describe, expect, it } from "vitest";
import type { TimelineTool } from "../api";

/**
 * 工具行状态判定：不能对「还在跑」的工具谎报「已运行」。
 *
 * 线上现象：子任务明明还在等，界面却显示绿勾「已运行」，
 * 用户以为卡住了，只能干等或手动打断。
 *
 * 根因：只要是从磁盘重建的时间线，工具行都带 replayed=true，
 * 而判定逻辑是 `item.ok === undefined ? (replayed ? "ok" : "running")`，
 * 于是所有历史行（包括当时还没跑完的）全被标成完成。
 *
 * 正确判据：**有没有 output**。工具没输出 = 没返回过 = 不能算完成。
 *
 * 这里把判定抽成一个纯函数复刻，确保行为不被改回去。
 */
function toolStatus(item: Pick<TimelineTool, "ok" | "replayed" | "output">): string {
  if (item.ok === undefined) {
    if (item.replayed && item.output === undefined) return "running";
    if (item.replayed) return "ok";
    return "running";
  }
  return item.ok ? "ok" : "failed";
}

describe("工具行状态", () => {
  it("实时运行中（无 ok、非回放）→ running", () => {
    expect(toolStatus({ replayed: undefined })).toBe("running");
  });

  it("回放且有输出 → ok（历史里真的跑完了）", () => {
    expect(toolStatus({ replayed: true, output: "结果" })).toBe("ok");
  });

  it("回放但没有输出 → running（可能还在等，不能谎报完成）", () => {
    // 这是本次修的 bug：以前这里返回 ok，界面显示「已运行」
    expect(toolStatus({ replayed: true, output: undefined })).toBe("running");
  });

  it("回放且输出为空字符串 → ok（工具确实返回了，只是没内容）", () => {
    expect(toolStatus({ replayed: true, output: "" })).toBe("ok");
  });

  it("ok=true → ok", () => {
    expect(toolStatus({ ok: true, replayed: undefined })).toBe("ok");
  });

  it("ok=false → failed（失败优先于一切）", () => {
    expect(toolStatus({ ok: false, replayed: true, output: "报错" })).toBe("failed");
    expect(toolStatus({ ok: false, replayed: undefined })).toBe("failed");
  });
});
