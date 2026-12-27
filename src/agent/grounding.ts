import type { ChatMessage } from "./types.js";

/**
 * 事实接地注记：把「本会话真实观测到的文件改动 / 命令」作为权威证据列出，
 * 并要求所有事实性陈述以此为准；未观测到的一律说不知道，不猜不编。
 *
 * 抽成独立模块是为了可单测（runtime 只负责注入时机）；每个会话只注入一次，
 * 后续的工具回执本身就是证据。
 */

export const GROUNDING_PREFIX = "Runtime context: [grounding]";

/** 历史里是否已有接地注记（只注入一次；被压缩挤掉则重挂）。 */
export function hasGroundingNote(messages: ChatMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0 && index >= messages.length - 40; index -= 1) {
    const message = messages[index];
    if (message.role === "user" && typeof message.content === "string") {
      if (message.content.startsWith(GROUNDING_PREFIX)) return true;
    }
  }
  return false;
}

/** 从 tool 回执 + 对应 assistant tool_calls 提取可引用的证据（文件改动 / 命令）。 */
export function collectGroundingEvidence(messages: ChatMessage[]): string[] {
  const calls = new Map<string, { name: string; args: string }>();
  const files: string[] = [];
  const commands: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        calls.set(call.id, { name: call.function?.name ?? "", args: call.function?.arguments ?? "" });
      }
      continue;
    }
    if (message.role !== "tool") continue;
    const call = calls.get(message.tool_call_id);
    if (!call) continue;
    let args: Record<string, unknown> | null = null;
    try {
      args = call.args ? (JSON.parse(call.args) as Record<string, unknown>) : null;
    } catch {
      args = null;
    }
    const asString = (value: unknown) => (typeof value === "string" ? value : "");
    if (
      call.name === "write_file" ||
      call.name === "edit_file" ||
      call.name === "multi_edit" ||
      call.name === "delete_file"
    ) {
      const file = asString(args?.path);
      if (file) files.push(file);
    } else if (call.name === "move_file") {
      const from = asString(args?.from);
      const to = asString(args?.to);
      if (from || to) files.push(`${from || "?"} → ${to || "?"}`);
    } else if (call.name === "run_command") {
      const command = asString(args?.command);
      if (command) commands.push(command.replace(/\s+/g, " ").slice(0, 120));
    }
  }
  const latest = (list: string[], limit: number) => Array.from(new Set(list)).slice(-limit);
  const evidence: string[] = [];
  const changed = latest(files, 8);
  const ran = latest(commands, 6);
  if (changed.length) evidence.push(`files changed: ${changed.join(", ")}`);
  if (ran.length) evidence.push(`commands run: ${ran.join(" | ")}`);
  return evidence;
}

export function renderGroundingNote(evidence: string[]): string {
  const header = `${GROUNDING_PREFIX}\nGround every factual claim in what was actually observed: the user's own messages or real tool results in this conversation.`;
  const observed = evidence.length
    ? `\n\nObserved this session (authoritative):\n- ${evidence.join("\n- ")}`
    : "";
  const rules =
    "\n\nRules:\n- Do not assert a file, path, symbol, command, result, or the user's identity/device/environment unless the user stated it or a tool produced it.\n- If you were not told or did not observe it, say you don't know; never invent names, hardware, locations, or \"memories\" to fill gaps.\n- The [identity] note is the only source for self/user names; anything else must be observed.";
  return `${header}${observed}${rules}`;
}
