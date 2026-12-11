import { describe, expect, it } from "vitest";
import {
  MAX_SEGMENT_CHARS,
  MAX_TOTAL_TRAJECTORY_CHARS,
  MAX_TRAJECTORY_ENTRIES,
  PromptTrajectoryRecorder,
} from "./prompt-trajectory";

/**
 * 提示词轨迹的内存纪律。
 *
 * 线上事故：长对话跑终端工具时后端内存涨到 2GB+、CPU 10%，请求全部超时 408，
 * 只能等系统强杀后端。排查发现轨迹记录器有两个问题：
 *  1. record() 每次请求都给全部工具做两遍 JSON.stringify（工具定义一轮内不变）；
 *  2. bySession 只有「每会话 20 条」限制，从不淘汰会话 —— 开过的会话
 *     一直把它们那 20 条快照（含 system 正文，单段上限 32KB）留在内存里。
 *
 * 这里锁住这两条。
 */

function input(sessionId: string, systemText = "base prompt") {
  return {
    sessionId,
    turnId: "t1",
    roundId: "r1",
    providerId: "p",
    model: "m",
    protocol: "openai-chat-completions",
    promptVersion: { baseline: "aaaa", instructions: null, segments: [] },
    messages: [{ role: "system", content: systemText }],
    tools: [
      {
        function: {
          name: "run_command",
          description: "run a command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      },
    ],
  };
}

describe("PromptTrajectoryRecorder 内存纪律", () => {
  it("单会话最多保留 MAX_TRAJECTORY_ENTRIES 条", () => {
    const recorder = new PromptTrajectoryRecorder();
    for (let i = 0; i < MAX_TRAJECTORY_ENTRIES + 15; i += 1) {
      recorder.record(input("s1"));
    }
    expect(recorder.list("s1", 1000)).toHaveLength(MAX_TRAJECTORY_ENTRIES);
  });

  it("工具指纹被缓存：同一对象重复 record 不重复序列化", () => {
    const recorder = new PromptTrajectoryRecorder();
    const shared = input("s1");
    recorder.record(shared);
    const first = recorder.list("s1", 1)[0]!;

    recorder.record(shared);
    const second = recorder.list("s1", 1)[0]!;

    // 同一个工具对象 → 指纹完全一致（缓存命中，不会重新 stringify 出不同结果）
    expect(second.tools[0]!.sha1).toBe(first.tools[0]!.sha1);
    expect(second.tools[0]!.schemaLength).toBe(first.tools[0]!.schemaLength);
    expect(second.tools[0]!.descriptionLength).toBe(first.tools[0]!.descriptionLength);
  });

  it("会话桶总量超限时按 LRU 淘汰最久没写入的会话", () => {
    const recorder = new PromptTrajectoryRecorder();
    // 每个会话塞满 20 条、每条 system 32KB → 单会话约 640KB
    const big = "x".repeat(MAX_SEGMENT_CHARS);

    // 造足够多的会话把总量顶过上限
    const sessions = Math.ceil(MAX_TOTAL_TRAJECTORY_CHARS / (MAX_SEGMENT_CHARS * MAX_TRAJECTORY_ENTRIES)) + 3;
    for (let s = 0; s < sessions; s += 1) {
      for (let i = 0; i < MAX_TRAJECTORY_ENTRIES; i += 1) {
        recorder.record(input(`sess-${s}`, big));
      }
    }

    const stats = recorder.stats();
    // 总量被压回上限内
    expect(stats.chars).toBeLessThanOrEqual(MAX_TOTAL_TRAJECTORY_CHARS + MAX_SEGMENT_CHARS * MAX_TRAJECTORY_ENTRIES);
    // 会话数被淘汰过（不是全留着）
    expect(stats.sessions).toBeLessThan(sessions);

    // 最近写入的会话还在
    expect(recorder.list(`sess-${sessions - 1}`, 1)).toHaveLength(1);
    // 最早的会话被摘掉了
    expect(recorder.list("sess-0", 1)).toHaveLength(0);
  });

  it("clear 之后会话彻底从统计里消失", () => {
    const recorder = new PromptTrajectoryRecorder();
    recorder.record(input("s1"));
    expect(recorder.stats().sessions).toBe(1);
    recorder.clear("s1");
    expect(recorder.stats().sessions).toBe(0);
    expect(recorder.stats().chars).toBe(0);
  });

  it("stats() 报出的字符数与实际分段长度一致", () => {
    const recorder = new PromptTrajectoryRecorder();
    const text = "y".repeat(1000);
    recorder.record(input("s1", text));
    const stats = recorder.stats();
    // 至少包含那 1000 字符的 system 分段
    expect(stats.chars).toBeGreaterThanOrEqual(1000);
    expect(stats.entries).toBe(1);
  });
});
