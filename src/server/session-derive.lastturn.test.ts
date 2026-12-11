import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "../agent/session-store.js";
import { deriveSessionAtCheckpoint } from "./session-derive.js";

/**
 * 回归：`checkpointId: "last-turn"` 必须只影响最后一轮。
 *
 * 线上事故：用户在连续两轮（间隔 < 2s）之后点重试，结果**前面几轮全没了**。
 * 原因链：
 *  1. writeTurnCheckpoint 有 2 秒去重 —— 第二轮不建新检查点，复用第一轮那个
 *     （turnId 也是第一轮的）；
 *  2. 前端把「最后一条用户消息的 checkpointId」传上来，指向的其实是第一轮；
 *  3. 截断按那个点切，两轮一起没。
 *
 * 所以 last-turn 模式必须：本轮有自己检查点就用它；没有就从 turn_start 切，
 * 绝不能退回到「最近的那个检查点」。
 */

let sessionsDir = "";
let workspace = "";

beforeAll(async () => {
  sessionsDir = await mkdtemp(path.join(tmpdir(), "veyra-lastturn-"));
  workspace = await mkdtemp(path.join(tmpdir(), "veyra-lastturn-ws-"));
});

afterAll(async () => {
  await rm(sessionsDir, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

type RawEntry = {
  type: string;
  id?: string;
  timestamp?: string;
  turnId?: string;
  message?: { role?: string; content?: unknown };
};

async function readEntries(filePath: string): Promise<RawEntry[]> {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RawEntry);
}

function messageTexts(entries: RawEntry[]): string[] {
  return entries
    .filter((entry) => entry.type === "message")
    .map((entry) => String(entry.message?.content ?? ""));
}

/** 两轮，第二轮**没有自己的检查点**（模拟 2 秒去重复用上一轮的点）。 */
async function makeSharedCheckpointSession(name: string) {
  const filePath = path.join(sessionsDir, `${name}.jsonl`);
  const store = await SessionStore.create(filePath, workspace);

  // 第一轮：有检查点
  await store.appendCheckpoint({ auto: true, turnId: "t1", label: "第一轮", fileChanges: [] });
  await store.appendTurnStart({ turnId: "t1", text: "第一轮提问" });
  await store.appendMessage({ role: "user", content: "第一轮提问" });
  await store.appendMessage({ role: "assistant", content: "第一轮回答" });
  await store.appendTurnEnd({ turnId: "t1", status: "completed" });

  // 第二轮：故意不打新检查点（去重复用 t1 的）
  await store.appendTurnStart({ turnId: "t2", text: "第二轮提问" });
  await store.appendMessage({ role: "user", content: "第二轮提问" });
  await store.appendMessage({ role: "assistant", content: "第二轮回答" });
  await store.appendTurnEnd({ turnId: "t2", status: "completed" });
  await store.close();

  return { filePath };
}

describe('deriveSessionAtCheckpoint "last-turn"', () => {
  it("第二轮没有自己的检查点时，只删第二轮，第一轮完整保留", async () => {
    const { filePath } = await makeSharedCheckpointSession("shared-delete");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId: "last-turn",
      sessionsDir,
      inPlace: true,
    });

    const texts = messageTexts(await readEntries(filePath));
    // 第一轮必须还在
    expect(texts).toContain("第一轮提问");
    expect(texts).toContain("第一轮回答");
    // 第二轮删干净
    expect(texts).not.toContain("第二轮提问");
    expect(texts).not.toContain("第二轮回答");
  });

  it("keepLastUser：保留第二轮的提问，只删它的回答，第一轮不动", async () => {
    const { filePath } = await makeSharedCheckpointSession("shared-keep");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId: "last-turn",
      sessionsDir,
      inPlace: true,
      keepLastUser: true,
    });

    const texts = messageTexts(await readEntries(filePath));
    expect(texts).toContain("第一轮回答");
    // 本轮的提问留下、回答清掉
    expect(texts).toContain("第二轮提问");
    expect(texts).not.toContain("第二轮回答");
  });

  it("keepLastUser：保留的是第二轮的提问，不是第一轮的", async () => {
    const { filePath } = await makeSharedCheckpointSession("shared-which");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId: "last-turn",
      sessionsDir,
      inPlace: true,
      keepLastUser: true,
    });

    const texts = messageTexts(await readEntries(filePath));
    // 第二轮提问只出现一次（不能被误取成第一轮的、也不能重复）
    expect(texts.filter((text) => text === "第二轮提问")).toHaveLength(1);
    expect(texts.filter((text) => text === "第一轮提问")).toHaveLength(1);
  });

  it("本轮有自己的检查点时，优先用它（保留上一轮的检查点条目）", async () => {
    const filePath = path.join(sessionsDir, "own-checkpoint.jsonl");
    const store = await SessionStore.create(filePath, workspace);
    await store.appendCheckpoint({ auto: true, turnId: "t1", label: "一", fileChanges: [] });
    await store.appendTurnStart({ turnId: "t1", text: "问一" });
    await store.appendMessage({ role: "user", content: "问一" });
    await store.appendMessage({ role: "assistant", content: "答一" });
    await store.appendTurnEnd({ turnId: "t1", status: "completed" });
    await store.appendCheckpoint({ auto: true, turnId: "t2", label: "二", fileChanges: [] });
    await store.appendTurnStart({ turnId: "t2", text: "问二" });
    await store.appendMessage({ role: "user", content: "问二" });
    await store.appendMessage({ role: "assistant", content: "答二" });
    await store.appendTurnEnd({ turnId: "t2", status: "completed" });
    await store.close();

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId: "last-turn",
      sessionsDir,
      inPlace: true,
      preserveCheckpoints: true,
    });

    const entries = await readEntries(filePath);
    const texts = messageTexts(entries);
    expect(texts).toEqual(["问一", "答一"]);
    // 第一轮的检查点被保留（preserveCheckpoints），第二轮的随截断消失
    const checkpoints = entries.filter((entry) => entry.type === "checkpoint");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].turnId).toBe("t1");
  });
});
