/**
 * 提示词轨迹：每次真正发往 provider 的请求留一份快照（system 分段 + 工具目录 + 版本指纹）。
 *
 * 与 `trace.ts` 的分工：trace 记「耗时与成败」（span），这里记「发出去的字节长什么样」。
 * 与 `cache-diagnostics.ts` 的分工：那边只留指纹用于缓存归因，这里要能给人看，
 * 所以保留文本（有单段上限），并按会话留最近 N 次以支持「与上一版对比」。
 *
 * 只驻留内存：重启即失。这够用于「这一轮到底发了什么」的排查，同时避免把
 * 工作区规则、可能的密钥片段意外持久化到磁盘。
 */
import { createHash, randomUUID } from "node:crypto";

/** 每个会话保留的请求数：够覆盖「上一轮 diff」与最近几次翻看。 */
export const MAX_TRAJECTORY_ENTRIES = 20;
/** 单段文本上限：超长 AGENTS.md 不该把内存与响应撑爆。 */
export const MAX_SEGMENT_CHARS = 32_000;
/**
 * 所有会话快照的总字符上限（约 8MB 文本）。
 * 超过就按 LRU 淘汰最久没写入的会话 —— 见 PromptTrajectoryRecorder.trimSessions。
 */
export const MAX_TOTAL_TRAJECTORY_CHARS = 8_000_000;

/** 一条快照占多少字符：分段正文 + 工具名，够用于配额估算 */
function entryChars(entry: PromptTrajectoryEntry): number {
  let total = 0;
  for (const segment of entry.segments) total += segment.text.length;
  for (const tool of entry.tools) total += tool.name.length + 32;
  return total;
}

export type PromptSegmentRecord = {
  index: number;
  /** baseline / instructions / segment[i]；段本身没有名字，只能按装配顺序推断 */
  label: string;
  length: number;
  sha1: string;
  text: string;
  truncated?: boolean;
};

export type PromptToolRecord = {
  index: number;
  name: string;
  descriptionLength: number;
  schemaLength: number;
  sha1: string;
};

export type PromptTrajectoryDiff = {
  /** 内容变化的 system 下标（只在两次条数一致时逐条比对） */
  system: number[];
  tools: boolean;
  countChanged: boolean;
  toolChanges?: Array<{ index: number; name: string }>;
  addedTools: string[];
  removedTools: string[];
};

export type PromptTrajectoryEntry = {
  id: string;
  sessionId: string;
  turnId: string | null;
  roundId: string;
  providerId: string;
  model: string;
  protocol: string;
  createdAt: number;
  promptVersion: { baseline: string; instructions: string | null; segments: string[] };
  segments: PromptSegmentRecord[];
  tools: PromptToolRecord[];
  /** 与同一会话的上一条请求比较；第一条为 null */
  diff: PromptTrajectoryDiff | null;
};

export type PromptTrajectoryInput = {
  sessionId: string;
  turnId: string | null;
  roundId: string;
  providerId: string;
  model: string;
  protocol: string;
  promptVersion: { baseline: string; instructions: string | null; segments: string[] };
  messages: ReadonlyArray<{ role: string; content: unknown }>;
  tools: ReadonlyArray<{
    function: { name: string; description?: string; parameters?: unknown };
  }>;
};

const sha = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);

/** system 消息可能是纯字符串，也可能是 `[{ type: "text", text }]` 块数组。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (part && typeof part === "object") {
      const value = (part as { text?: unknown }).text;
      if (typeof value === "string") text += value;
    }
  }
  return text;
}

export class PromptTrajectoryRecorder {
  private readonly bySession = new Map<string, PromptTrajectoryEntry[]>();
  /**
   * 工具目录指纹缓存。
   *
   * record() 每次请求都要给全部工具算 sha1，而原实现是
   *   JSON.stringify(tool.function.parameters)  +  JSON.stringify(tool.function)
   * —— 每个工具序列化两次。工具目录有近 30 个、schema 动辄几百行，
   * 长对话里每轮都重算一遍，纯属浪费（工具定义在一轮内根本不变）。
   *
   * 这里按工具对象引用缓存：目录重建时对象引用会变，缓存自然失效。
   */
  private readonly toolDigests = new WeakMap<
    object,
    { descriptionLength: number; schemaLength: number; sha1: string }
  >();
  /** 会话桶的总字符数，用于把长时间不用的会话彻底摘掉 */
  private readonly sessionChars = new Map<string, number>();

  /** 记录一次实际请求；返回落库条目（含与上一条的 diff）。 */
  record(input: PromptTrajectoryInput): PromptTrajectoryEntry {
    const systemTexts = input.messages
      .filter((message) => message.role === "system")
      .map((message) => textOf(message.content));

    const hasInstructions = input.promptVersion.instructions !== null;
    const segments: PromptSegmentRecord[] = systemTexts.map((text, index) => {
      const label =
        index === 0
          ? "baseline"
          : hasInstructions && index === 1
            ? "instructions"
            : `segment[${index - (hasInstructions ? 2 : 1)}]`;
      const clipped = text.length > MAX_SEGMENT_CHARS;
      return {
        index,
        label,
        length: text.length,
        sha1: sha(text),
        text: clipped ? text.slice(0, MAX_SEGMENT_CHARS) : text,
        ...(clipped ? { truncated: true } : {}),
      };
    });

    const tools: PromptToolRecord[] = input.tools.map((tool, index) => {
      const fn = tool.function as object;
      let cached = this.toolDigests.get(fn);
      if (!cached) {
        const description = tool.function.description ?? "";
        const schema = JSON.stringify(tool.function.parameters ?? {});
        cached = {
          descriptionLength: description.length,
          schemaLength: schema.length,
          sha1: sha(JSON.stringify(tool.function)),
        };
        this.toolDigests.set(fn, cached);
      }
      return {
        index,
        name: tool.function.name,
        descriptionLength: cached.descriptionLength,
        schemaLength: cached.schemaLength,
        sha1: cached.sha1,
      };
    });

    const previous = this.list(input.sessionId, 1).at(-1);
    const entry: PromptTrajectoryEntry = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      roundId: input.roundId,
      providerId: input.providerId,
      model: input.model,
      protocol: input.protocol,
      createdAt: Date.now(),
      promptVersion: input.promptVersion,
      segments,
      tools,
      diff: previous ? diffOf(previous, segments, tools) : null,
    };

    const bucket = this.bySession.get(input.sessionId) ?? [];
    bucket.push(entry);
    // 单会话上限：超了丢最旧的，并同步扣掉它的字符数
    while (bucket.length > MAX_TRAJECTORY_ENTRIES) {
      const dropped = bucket.shift();
      if (!dropped) break;
      this.sessionChars.set(
        input.sessionId,
        Math.max(0, (this.sessionChars.get(input.sessionId) ?? 0) - entryChars(dropped)),
      );
    }
    this.sessionChars.set(
      input.sessionId,
      (this.sessionChars.get(input.sessionId) ?? 0) + entryChars(entry),
    );
    this.bySession.set(input.sessionId, bucket);

    /*
     * 会话桶总量也要有上限。
     *
     * 原实现只有「每会话 20 条」这一个限制，但 bySession 从不删除会话 ——
     * 切走的会话（包括后台跑完的）会一直把它们的 20 条快照留在内存里。
     * 每条快照含 system 分段正文（单段上限 32KB），开过的会话一多就是几百 MB。
     * 长对话更容易命中，因为它自己那条桶也一直是满的。
     *
     * 这里按「最久没写入的会话先淘汰」压总字符数，把长期不用的彻底摘掉。
     */
    this.trimSessions(input.sessionId);
    return entry;
  }

  /** 把会话桶的总字符数压到上限内（保留刚写入的那个） */
  private trimSessions(keepSessionId: string): void {
    let total = 0;
    for (const chars of this.sessionChars.values()) total += chars;
    if (total <= MAX_TOTAL_TRAJECTORY_CHARS) return;

    // Map 的迭代顺序 = 插入顺序；先写入的在前，正好当 LRU 用
    for (const sessionId of [...this.bySession.keys()]) {
      if (total <= MAX_TOTAL_TRAJECTORY_CHARS) break;
      if (sessionId === keepSessionId) continue;
      const chars = this.sessionChars.get(sessionId) ?? 0;
      this.bySession.delete(sessionId);
      this.sessionChars.delete(sessionId);
      total -= chars;
    }
  }

  /** 旧 → 新；limit 截的是尾部（最近 N 条）。 */
  list(sessionId: string, limit = MAX_TRAJECTORY_ENTRIES): PromptTrajectoryEntry[] {
    const bucket = this.bySession.get(sessionId) ?? [];
    return bucket.slice(Math.max(0, bucket.length - Math.max(1, limit)));
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.sessionChars.delete(sessionId);
  }

  /** 诊断用：当前驻留了多少会话、多少条快照、多少字符 */
  stats(): { sessions: number; entries: number; chars: number } {
    let entries = 0;
    let chars = 0;
    for (const bucket of this.bySession.values()) entries += bucket.length;
    for (const value of this.sessionChars.values()) chars += value;
    return { sessions: this.bySession.size, entries, chars };
  }
}

function diffOf(
  previous: PromptTrajectoryEntry,
  segments: PromptSegmentRecord[],
  tools: PromptToolRecord[],
): PromptTrajectoryDiff {
  const system: number[] = [];
  const shared = Math.min(previous.segments.length, segments.length);
  for (let index = 0; index < shared; index += 1) {
    if (previous.segments[index].sha1 !== segments[index].sha1) system.push(index);
  }

  const previousNames = new Set(previous.tools.map((tool) => tool.name));
  const nextNames = new Set(tools.map((tool) => tool.name));
  const addedTools = [...nextNames].filter((name) => !previousNames.has(name));
  const removedTools = [...previousNames].filter((name) => !nextNames.has(name));

  const toolChanges: Array<{ index: number; name: string }> = [];
  const sharedTools = Math.min(previous.tools.length, tools.length);
  for (let index = 0; index < sharedTools; index += 1) {
    if (previous.tools[index].sha1 !== tools[index].sha1) {
      toolChanges.push({ index, name: tools[index].name });
    }
  }

  return {
    system,
    tools: toolChanges.length > 0 || addedTools.length > 0 || removedTools.length > 0,
    countChanged: previous.segments.length !== segments.length,
    ...(toolChanges.length ? { toolChanges } : {}),
    addedTools,
    removedTools,
  };
}
