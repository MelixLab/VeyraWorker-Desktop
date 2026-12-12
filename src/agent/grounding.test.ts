import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./types";
import {
  GROUNDING_PREFIX,
  collectGroundingEvidence,
  hasGroundingNote,
  renderGroundingNote,
} from "./grounding";

function assistantCall(id: string, name: string, args: unknown): ChatMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}

function toolResult(id: string, name: string): ChatMessage {
  return { role: "tool", content: "ok", tool_call_id: id, name };
}

describe("grounding", () => {
  it("extracts file changes and commands from tool receipts", () => {
    const messages: ChatMessage[] = [
      assistantCall("1", "write_file", { path: "src/a.ts", content: "x" }),
      toolResult("1", "write_file"),
      assistantCall("2", "run_command", { command: "npm   test" }),
      toolResult("2", "run_command"),
      assistantCall("3", "move_file", { from: "a.ts", to: "b.ts" }),
      toolResult("3", "move_file"),
    ];
    const text = collectGroundingEvidence(messages).join("\n");
    expect(text).toContain("files changed: src/a.ts, a.ts → b.ts");
    expect(text).toContain("commands run: npm test");
  });

  it("ignores tool messages without a matching call", () => {
    expect(collectGroundingEvidence([toolResult("x", "write_file")])).toEqual([]);
  });

  it("renders rules and observed evidence", () => {
    const withEvidence = renderGroundingNote(["files changed: src/a.ts"]);
    expect(withEvidence.startsWith(GROUNDING_PREFIX)).toBe(true);
    expect(withEvidence).toContain("Observed this session");
    expect(withEvidence).toContain("Do not assert");
    expect(renderGroundingNote([])).not.toContain("Observed this session");
  });

  it("detects an existing grounding note", () => {
    expect(hasGroundingNote([{ role: "user", content: `${GROUNDING_PREFIX}\nhello` }])).toBe(true);
    expect(hasGroundingNote([{ role: "user", content: "hi" }])).toBe(false);
  });
});
