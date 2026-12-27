import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "./types";

/**
 * golden 评测（确定性，不消耗真实 token）：用脚本化 provider 驱动真实 runtime，
 * 断言「事实接地 / repo map」两类上下文注记每个会话只注入一次，且内容来自真实观测。
 */

const { streamMock } = vi.hoisted(() => ({ streamMock: vi.fn() }));
vi.mock("./provider.js", () => ({
  completionUrl: vi.fn(),
  streamChatCompletion: streamMock,
  utilityProvider: (provider: Record<string, unknown>, maxTokens: number) => ({
    ...provider,
    maxTokens,
    reasoningEffort: undefined,
  }),
}));
vi.mock("./title-generator.js", () => ({
  generateSessionTitle: vi.fn().mockResolvedValue("Test title"),
}));

const { AgentRuntime } = await import("./runtime.js");

const GROUNDING_PREFIX = "Runtime context: [grounding]";
const REPO_MAP_PREFIX = "Runtime context: [repo-map]";

function notesWithPrefix(messages: ChatMessage[], prefix: string): ChatMessage[] {
  return messages.filter(
    (message) =>
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith(prefix),
  );
}

beforeEach(() => {
  streamMock.mockReset();
});

describe("golden: 上下文注记注入", () => {
  it("grounding 与 repo-map 每会话只注入一次，且 repo-map 含真实符号", async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), "meow-eval-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "meow-eval-ws-"));
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await writeFile(path.join(workspace, "src", "app.ts"), "export function hello() {}\n");

    const runtime = new AgentRuntime({
      providers: [{ id: "p", name: "P", baseUrl: "http://localhost", model: "m" }],
      sessionsDir,
      homeDir: sessionsDir,
      injectInstructions: false,
    });
    await runtime.newSession(workspace);
    streamMock.mockResolvedValue({ message: { role: "assistant", content: "ok" } });

    await runtime.prompt("look at the project structure");
    const first = runtime.current!;
    const repoNotes = notesWithPrefix(first.effectiveMessages, REPO_MAP_PREFIX);
    expect(repoNotes).toHaveLength(1);
    expect(notesWithPrefix(first.effectiveMessages, GROUNDING_PREFIX)).toHaveLength(1);
    expect(String(repoNotes[0].content)).toContain("app.ts");
    expect(String(repoNotes[0].content)).toContain("hello");

    await runtime.prompt("again");
    const second = runtime.current!;
    expect(notesWithPrefix(second.effectiveMessages, REPO_MAP_PREFIX)).toHaveLength(1);
    expect(notesWithPrefix(second.effectiveMessages, GROUNDING_PREFIX)).toHaveLength(1);
  });
});
