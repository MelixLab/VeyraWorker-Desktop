import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "../agent/session-store.js";
import { deriveSessionAtCheckpoint } from "./session-derive.js";

/**
 * 端到端回归：走 server 的 restore 处理逻辑（不是只调 derive）。
 *
 * 之前的坑：server.ts 里有一段**前置校验**，拿 checkpointId 去 entries 里找
 * 同 id 的 checkpoint，找不到就 404 "Checkpoint not found in this session."。
 * 而 "last-turn" 是个指令、不是 id，于是重试/删除本轮一律被这道校验挡死，
 * derive 里新写的 last-turn 逻辑一次都没跑过 —— 只测 derive 是测不出来的。
 *
 * 这里复刻 server 的校验顺序，确保两边一致。
 */

let sessionsDir = "";
let workspace = "";

beforeAll(async () => {
  sessionsDir = await mkdtemp(path.join(tmpdir(), "veyra-e2e-"));
  workspace = await mkdtemp(path.join(tmpdir(), "veyra-e2e-ws-"));
});

afterAll(async () => {
  await rm(sessionsDir, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

type RawEntry = { type: string; message?: { role?: string; content?: unknown } };

async function readEntries(filePath: string): Promise<RawEntry[]> {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RawEntry);
}

function texts(entries: RawEntry[]): string[] {
  return entries
    .filter((entry) => entry.type === "message")
    .map((entry) => String(entry.message?.content ?? ""));
}

/**
 * 复刻 server.ts restore 端点的判定顺序。
 * 返回 { status, body } 便于断言。
 */
async function callRestore(input: {
  filePath: string;
  checkpointId: string;
  inPlace?: boolean;
  keepLastUser?: boolean;
  preserveCheckpoints?: boolean;
}) {
  const source = await SessionStore.load(input.filePath);

  // ---- 这段必须与 server.ts 保持一致 ----
  if (input.checkpointId !== "last-turn") {
    const exists = source.entries.some(
      (entry) => entry.type === "checkpoint" && entry.id === input.checkpointId,
    );
    if (!exists) {
      return { status: 404, body: "Checkpoint not found in this session." };
    }
  }

  const derived = await deriveSessionAtCheckpoint({
    sourceFilePath: input.filePath,
    source,
    checkpointId: input.checkpointId,
    sessionsDir,
    ...(input.preserveCheckpoints ? { preserveCheckpoints: true } : {}),
    ...(input.inPlace ? { inPlace: true } : {}),
    ...(input.keepLastUser ? { keepLastUser: true } : {}),
  });
  return { status: 200, body: derived };
}

async function makeTwoTurns(name: string) {
  const filePath = path.join(sessionsDir, `${name}.jsonl`);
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
  return { filePath };
}

describe("restore 端点：last-turn 不被前置校验挡住", () => {
  it("last-turn 能通过校验并成功截断（删除本轮）", async () => {
    const { filePath } = await makeTwoTurns("e2e-delete");

    const result = await callRestore({
      filePath,
      checkpointId: "last-turn",
      inPlace: true,
      preserveCheckpoints: true,
    });

    expect(result.status).toBe(200);
    expect(texts(await readEntries(filePath))).toEqual(["问一", "答一"]);
  });

  it("last-turn + keepLastUser：保留本轮提问，只删回答", async () => {
    const { filePath } = await makeTwoTurns("e2e-retry");

    const result = await callRestore({
      filePath,
      checkpointId: "last-turn",
      inPlace: true,
      keepLastUser: true,
      preserveCheckpoints: true,
    });

    expect(result.status).toBe(200);
    expect(texts(await readEntries(filePath))).toEqual(["问一", "答一", "问二"]);
  });

  it("真实 id 但不存在：仍然报 404（不能把校验整个删掉）", async () => {
    const { filePath } = await makeTwoTurns("e2e-badid");

    const result = await callRestore({
      filePath,
      checkpointId: "00000000-0000-0000-0000-000000000000",
      inPlace: true,
    });

    expect(result.status).toBe(404);
  });

  it("真实 id 且存在：正常截断到那个点", async () => {
    const { filePath } = await makeTwoTurns("e2e-realcp");
    const source = await SessionStore.load(filePath);
    const firstCp = source.entries.find(
      (entry) => entry.type === "checkpoint" && entry.turnId === "t1",
    );
    await source.close();
    expect(firstCp?.type).toBe("checkpoint");
    const id = firstCp?.type === "checkpoint" ? firstCp.id : "";

    const result = await callRestore({
      filePath,
      checkpointId: id,
      inPlace: true,
    });

    expect(result.status).toBe(200);
    // 截断到第一轮之前 → 两条消息都没了
    expect(texts(await readEntries(filePath))).toEqual([]);
  });
});
