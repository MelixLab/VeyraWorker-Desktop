import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "../agent/session-store.js";
import { deriveSessionAtCheckpoint } from "./session-derive.js";

/**
 * keepLastUser：重试只删 AI 的回答，用户那条提问必须原样留着。
 *
 * 这是用户当场发现的问题 —— 点重试，自己发的话被删掉又重新出现（时间戳都变了），
 * 看起来像「我的消息被吞了」。
 */

let sessionsDir = "";
let workspace = "";

beforeAll(async () => {
  sessionsDir = await mkdtemp(path.join(tmpdir(), "veyra-keep-sessions-"));
  workspace = await mkdtemp(path.join(tmpdir(), "veyra-keep-ws-"));
});

afterAll(async () => {
  await rm(sessionsDir, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

type RawEntry = {
  type: string;
  id?: string;
  timestamp?: string;
  message?: { role?: string; content?: unknown };
};

async function makeSession(name: string) {
  const filePath = path.join(sessionsDir, `${name}.jsonl`);
  const store = await SessionStore.create(filePath, workspace);
  await store.appendMessage({ role: "user", content: "第一轮" });
  await store.appendMessage({ role: "assistant", content: "第一答" });
  await store.appendTurnEnd({ turnId: "t1", status: "completed" });

  const checkpoint = await store.appendCheckpoint({
    auto: true,
    turnId: "t2",
    label: "第二轮",
    fileChanges: [],
  });
  await store.appendTurnStart({ turnId: "t2", text: "第二轮提问" });
  await store.appendMessage({ role: "user", content: "第二轮提问" });
  await store.appendMessage({ role: "assistant", content: "第二答（要删）" });
  await store.appendTurnEnd({ turnId: "t2", status: "completed" });
  await store.close();

  const raw = await readFile(filePath, "utf8");
  const before = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RawEntry);
  const userBefore = before.find(
    (entry) => entry.type === "message" && entry.message?.role === "user" && entry.message?.content === "第二轮提问",
  );

  return { filePath, checkpointId: checkpoint.id, userBefore };
}

async function readEntries(filePath: string): Promise<RawEntry[]> {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RawEntry);
}

describe("deriveSessionAtCheckpoint keepLastUser", () => {
  it("保留提问：AI 回答被删，用户那条消息还在", async () => {
    const { filePath, checkpointId } = await makeSession("keep-basic");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
      keepLastUser: true,
      preserveCheckpoints: true,
    });

    const entries = await readEntries(filePath);
    const messages = entries.filter((entry) => entry.type === "message");

    // 提问保留
    expect(messages.some((entry) => entry.message?.content === "第二轮提问")).toBe(true);
    // 回答清掉
    expect(messages.some((entry) => entry.message?.content === "第二答（要删）")).toBe(false);
    // 上一轮不受影响
    expect(messages.some((entry) => entry.message?.content === "第一答")).toBe(true);
  });

  it("保留提问：沿用的是原来那条消息，id 与时间戳都不变", async () => {
    const { filePath, checkpointId, userBefore } = await makeSession("keep-identity");
    expect(userBefore?.id).toBeTruthy();

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
      keepLastUser: true,
    });

    const entries = await readEntries(filePath);
    const userAfter = entries.find(
      (entry) => entry.type === "message" && entry.message?.content === "第二轮提问",
    );
    expect(userAfter?.id).toBe(userBefore?.id);
    expect(userAfter?.timestamp).toBe(userBefore?.timestamp);
  });

  it("只留一条提问：不会变成两条一模一样的用户消息", async () => {
    const { filePath, checkpointId } = await makeSession("keep-single");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
      keepLastUser: true,
    });

    const entries = await readEntries(filePath);
    const sameText = entries.filter(
      (entry) => entry.type === "message" && entry.message?.content === "第二轮提问",
    );
    expect(sameText).toHaveLength(1);
  });

  it("不传 keepLastUser：整轮（含提问）都删掉", async () => {
    const { filePath, checkpointId } = await makeSession("keep-off");

    await deriveSessionAtCheckpoint({
      sourceFilePath: filePath,
      checkpointId,
      sessionsDir,
      inPlace: true,
    });

    const entries = await readEntries(filePath);
    const messages = entries.filter((entry) => entry.type === "message");
    expect(messages.some((entry) => entry.message?.content === "第二轮提问")).toBe(false);
    expect(messages.some((entry) => entry.message?.content === "第一答")).toBe(true);
  });
});
