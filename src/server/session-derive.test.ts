import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "../agent/session-store.js";
import { deriveSessionAtCheckpoint } from "./session-derive.js";

/**
 * 重试 = 原地截断这一轮，不是派生新会话。
 *
 * 关键回归点：以前重试走的是「派生新会话」语义，于是点一下重试，侧栏里凭空多出
 * 一个对话、旧回答原封不动 —— 用户看到的是「我点重试，结果啥也没变，还多了条」。
 * inPlace 必须做到：同一个会话（id / filePath / 标题不变），这轮问答整段消失。
 */

let sessionsDir = "";
let workspace = "";

beforeAll(async () => {
  sessionsDir = await mkdtemp(path.join(tmpdir(), "veyra-derive-sessions-"));
  workspace = await mkdtemp(path.join(tmpdir(), "veyra-derive-ws-"));
});

afterAll(async () => {
  await rm(sessionsDir, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

/** 造一个「一轮问答 + 第二个回合还没开始」的会话；checkpoint 打在这轮提问之前。 */
async function makeSession(name: string) {
  const filePath = path.join(sessionsDir, `${name}.jsonl`);
  const store = await SessionStore.create(filePath, workspace);
  await store.appendMessage({ role: "user", content: "第一轮" });
  await store.appendMessage({ role: "assistant", content: "第一答" });
  await store.appendTurnEnd({ turnId: "t1", status: "completed" });

  // 与 runtime 一致：checkpoint 打在 turn_start / user 消息之前
  const checkpoint = await store.appendCheckpoint({
    auto: true,
    turnId: "t2",
    label: "第二轮",
    fileChanges: [],
  });
  await store.appendTurnStart({ turnId: "t2", text: "第二轮" });
  await store.appendMessage({ role: "user", content: "第二轮" });
  await store.appendMessage({ role: "assistant", content: "第二答（要被清掉）" });
  await store.appendTurnEnd({ turnId: "t2", status: "completed" });
  await store.appendTitle("原会话标题");
  await store.close();
  return { filePath, checkpointId: checkpoint.id, sessionId: store.id };
}

type RawEntry = {
  type: string;
  turnId?: string;
  /** message 条目的正文在嵌套的 message 对象里（不是顶层的 content） */
  message?: { role?: string; content?: unknown };
};

function entryTypes(filePath: string) {
  return readFile(filePath, "utf8").then((raw) =>
    raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RawEntry),
  );
}

describe("deriveSessionAtCheckpoint inPlace", () => {
  it("原地截断：会话 id 与文件路径不变，标题保留", async () => {
    const { filePath, checkpointId, sessionId } = await makeSession("inplace-id");

    const derived = await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
      preserveCheckpoints: true,
    });

    expect(derived.id).toBe(sessionId);
    expect(derived.filePath).toBe(filePath);
    expect(derived.title).toBe("原会话标题");
  });

  it("原地截断：这轮问答整段消失，上一轮还在", async () => {
    const { filePath, checkpointId } = await makeSession("inplace-content");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
    });

    const entries = await entryTypes(filePath);
    const contents = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message?.content);

    // 上一轮保留
    expect(contents).toContain("第一轮");
    expect(contents).toContain("第一答");
    // 被重试的那一轮清空
    expect(contents).not.toContain("第二轮");
    expect(contents).not.toContain("第二答（要被清掉）");
  });

  it("原地截断：孤立的 turn_start 一并剔除（否则会被当成「上次生成被中断」）", async () => {
    const { filePath, checkpointId } = await makeSession("inplace-turnstart");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
    });

    const entries = await entryTypes(filePath);
    const turnStarts = entries.filter((entry) => entry.type === "turn_start");
    const turnEnds = new Set(
      entries.filter((entry) => entry.type === "turn_end").map((entry) => entry.turnId),
    );
    for (const start of turnStarts) {
      expect(turnEnds.has(start.turnId)).toBe(true);
    }
  });

  it("原地截断：覆盖前把原文件备份到 .recovery/", async () => {
    const { filePath, checkpointId } = await makeSession("inplace-backup");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
    });

    const recoveryDir = path.join(path.dirname(filePath), ".recovery");
    const files = await readdir(recoveryDir);
    const backup = files.find((name) => name.startsWith(path.basename(filePath)));
    expect(backup).toBeTruthy();

    // 备份里必须是截断前的内容
    const backupText = await readFile(path.join(recoveryDir, backup as string), "utf8");
    expect(backupText).toContain("第二答（要被清掉）");
  });

  it("不传 inPlace 时仍然是派生：新 id、新文件，源文件不动", async () => {
    const { filePath, checkpointId, sessionId } = await makeSession("derive-classic");

    const derived = await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
    });

    expect(derived.id).not.toBe(sessionId);
    expect(derived.filePath).not.toBe(filePath);

    // 源文件没被改：第二答还在
    const sourceText = await readFile(filePath, "utf8");
    expect(sourceText).toContain("第二答（要被清掉）");
  });
});
