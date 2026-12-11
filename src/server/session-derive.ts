import { promises as fs } from "node:fs";
import { cp } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SessionStore, sessionFileName, newEntryId } from "../agent/session-store.js";
import type { SessionEntry } from "../agent/types.js";

/** 派生/恢复出的新会话摘要（切换 runtime 由调用方负责）。 */
export type DerivedSession = {
  id: string;
  filePath: string;
  cwd: string;
  createdAt: string;
  title: string | null;
};

export type DeriveSessionOptions = {
  /** 源会话文件（resolveSessionFile 校验过的路径） */
  sourceFilePath: string;
  /** 已加载的源会话；不传则按 sourceFilePath 读盘 */
  source?: SessionStore;
  /** 截断位置。传 "last-turn" 表示由后端自己定位最后一轮（重试 / 删除本轮用） */
  checkpointId: string;
  sessionsDir: string;
  /** 新会话标题后缀，如 "（检查点：xxx）" / "（回滚）"；空串 = 不加后缀 */
  titleSuffix?: string;
  /**
   * 保留截断点之前的检查点条目。默认不带入（恢复/回滚出来的是纯对话状态）；
   * 「编辑并重跑」需要它为 true —— 否则编辑一次之后，前面每条消息的
   * 回滚/再编辑入口都会消失，看起来就像另起了一个会话。
   * 这些检查点的 messageIndex 仍然有效：截断只删掉了 cutIndex 之后的条目。
   */
  preserveCheckpoints?: boolean;
  /**
   * 原地截断：**同一个会话**，不是派生新会话。
   *
   * 重试 / 编辑重跑的语义就是「把这条提问之后的回答删掉，重新生成一遍」。
   * 派生新会话会让侧栏多出一条副本、旧回答还留在原来那条里，用户看到的是
   * 「我点重试，结果多了一个对话，旧的没变」。inPlace 直接把源文件重写成
   * 截断后的内容，id / filePath / 标题全部保留。
   *
   * 会先把原文件备份到同目录 .recovery/ 下 —— 截断不可逆，留一份兜底。
   */
  inPlace?: boolean;
  /**
   * 保留这一轮的**用户提问**（只删掉 AI 的回答）。
   *
   * 重试的语义是「我说的话还在，回答重来一遍」。检查点打在这条提问之前，
   * 单纯截断会把用户自己发的那条消息也抹掉，重发后看起来就是
   * 「我发的话被删了又重新出现」—— 用户会当场发现。
   *
   * 打开后：截断到检查点，再把这一轮那条 user 消息**原样**（同 id、同时间戳）
   * 追加回会话末尾，于是会话停在「提问已发出、还没有回答」的状态，
   * 紧接着用 reuseLastUser 跑一轮即可。
   */
  keepLastUser?: boolean;
};

/**
 * 从源会话的某个检查点派生新会话文件（截断语义：只保留检查点之前的条目）。
 * 原 server.ts 的 /session/checkpoints/restore 逻辑原样抽出，另外两件事：
 * 1) header 带上 snapshotOwnerId（派生会话共享源会话的快照 blob，不复制）；
 * 2) rewind 留痕条目同样不带入（那是源会话自己的审计）。
 * 返回前不切换 runtime —— 切换涉及 server 的 runtime 闭包，由调用方完成。
 */
export async function deriveSessionAtCheckpoint(
  options: DeriveSessionOptions,
): Promise<DerivedSession> {
  const source = options.source ?? (await SessionStore.load(options.sourceFilePath));

  /*
   * 定位截断点。
   *
   * 两种模式：
   *  1. 指定 checkpointId（回滚 / 编辑重跑）：用调用方给的那个点；
   *  2. checkpointId === "last-turn"（重试 / 删除本轮）：由后端**自己**找最后一轮。
   *
   * 为什么要第二种：前端只能看到渲染出来的时间线，它算出来的「最后一条用户消息」
   * 和后端落盘的条目顺序不保证一致（中间会插 title / session_settings / usage），
   * 传错了就会截错地方 —— 实际出现过「点一次重试，前面几轮全没了」。
   * 落盘顺序只有后端自己最清楚，所以这个判断必须放在这里。
   *
   * 最后一轮 = 最后一个 turn_start 之前、离它最近的那个 checkpoint。
   * 自动检查点和 turn_start 共用 turnId，优先按 turnId 精确匹配。
   */
  const lastTurnMode = options.checkpointId === "last-turn";
  let cutIndex = -1;
  if (lastTurnMode) {
    let lastStart = -1;
    for (let index = source.entries.length - 1; index >= 0; index -= 1) {
      if (source.entries[index].type === "turn_start") {
        lastStart = index;
        break;
      }
    }
    if (lastStart < 0) {
      throw new Error("这一轮没有可截断的起点（找不到 turn_start）。");
    }
    const startEntry = source.entries[lastStart];
    const startTurnId = startEntry.type === "turn_start" ? startEntry.turnId : undefined;
    // 1) 同 turnId 的自动检查点（最准）
    if (startTurnId) {
      for (let index = lastStart - 1; index >= 0; index -= 1) {
        const entry = source.entries[index];
        if (entry.type === "checkpoint" && entry.turnId === startTurnId) {
          cutIndex = index;
          break;
        }
      }
    }
    /*
     * 2) 没有本轮自己的检查点：**直接从 turn_start 处切**。
     *
     * 绝不能退回「turn_start 之前最近的那个检查点」—— 那个点很可能属于上一轮。
     * writeTurnCheckpoint 有 2 秒去重：两轮间隔太短时第二轮不建新点，直接复用
     * 上一轮那个（turnId 也是上一轮的）。此时退回「最近检查点」就会把上一轮
     * 连同这一轮一起截掉，用户看到的就是「点一次重试，前面几轮全没了」。
     *
     * 从 turn_start 切只删这一轮，前面原样保留，这才是重试/删本轮该有的效果。
     */
    if (cutIndex < 0) cutIndex = lastStart;
  } else {
    cutIndex = source.entries.findIndex(
      (entry: SessionEntry) => entry.type === "checkpoint" && entry.id === options.checkpointId,
    );
  }

  if (cutIndex < 0) {
    throw new Error("Checkpoint not found in this session.");
  }
  const cutEntry = source.entries[cutIndex];
  const checkpointLabel = cutEntry.type === "checkpoint" ? cutEntry.label : undefined;
  const sourceHeader = source.entries[0];
  const rootSessionId =
    sourceHeader.type === "session"
      ? (sourceHeader.rootSessionId ?? sourceHeader.id)
      : source.id;
  /*
   * 原地模式（重试 / 编辑重跑）沿用源 header：id、createdAt、title 全部不变，
   * 侧栏里还是同一个对话，只是后面几轮被切掉了。
   * 派生模式下才分配新 id 并把源会话记为 parentSessionId。
   */
  const header = options.inPlace
    ? {
        ...(sourceHeader.type === "session" ? sourceHeader : {}),
        type: "session" as const,
        version: 2 as const,
        id: source.id,
        cwd: source.cwd,
        ...(sourceHeader.type === "session" && sourceHeader.worktree
          ? { worktree: sourceHeader.worktree }
          : {}),
      }
    : {
        type: "session" as const,
        version: 2 as const,
        id: randomUUID(),
        cwd: source.cwd,
        createdAt: new Date().toISOString(),
        parentSessionId: source.id,
        rootSessionId,
        // 派生会话共享源会话的快照目录：blob 不复制，回滚/打点继续写同一 owner
        snapshotOwnerId: source.snapshotOwnerId,
        ...(sourceHeader.type === "session" && sourceHeader.worktree
          ? { worktree: sourceHeader.worktree }
          : {}),
      };
  // 与分支同款：assets 整目录拷贝 + 引用前缀改写，失败降级（引用照抄，缺图静默跳过）
  const derivedId = header.id;
  // 原地模式资产目录就是同一份，不用拷、引用前缀也不用改写
  let refsRewritten = false;
  if (!options.inPlace) {
    try {
      await cp(
        path.join(options.sessionsDir, "assets", source.id),
        path.join(options.sessionsDir, "assets", derivedId),
        { recursive: true, errorOnExist: true, force: false },
      );
      refsRewritten = true;
    } catch {
      // 源会话没有资产（ENOENT）属常态；其余错误同样降级
    }
  }
  // 只复制检查点之前的条目；检查点/子 Agent/回滚留痕默认不带入（恢复出的会话是纯对话状态）
  const copied = source.entries
    .slice(1, cutIndex)
    .filter((entry) => {
      if (entry.type === "subagent" || entry.type === "rewind") return false;
      if (entry.type === "checkpoint") return options.preserveCheckpoints === true;
      return true;
    });
  // 尾部未配对的 turn_start 一律剔除：带进派生会话会被 switchSession 的崩溃恢复
  // 重放成假用户消息并报「上次生成被中断」——旧会话的检查点打在 turn_start 之后，
  // 回滚它们时 slice 边界天然会带上这个孤立条目，这里统一兜底。
  const seenTurnEnds = new Set<string>();
  const kept: SessionEntry[] = [];
  for (let index = copied.length - 1; index >= 0; index -= 1) {
    const entry = copied[index];
    if (entry.type === "turn_end") {
      seenTurnEnds.add(entry.turnId);
    } else if (entry.type === "turn_start" && !seenTurnEnds.has(entry.turnId)) {
      continue;
    }
    kept.unshift(entry);
  }
  /*
   * 保留本轮提问：把**这一轮**那条 user 消息原样（同 id、同时间戳）带回。
   *
   * 起点必须用最后一个 turn_start，不能用 cutIndex —— 截断点可能落在上一轮的
   * 检查点上（2 秒去重会复用），从那儿往后找会把**上一轮**的提问当成这一轮的。
   * turn_start 之后才是本轮真正的消息序列。
   */
  if (options.keepLastUser) {
    let from = cutIndex + 1;
    if (lastTurnMode) {
      for (let index = source.entries.length - 1; index >= cutIndex; index -= 1) {
        if (source.entries[index].type === "turn_start") {
          from = index + 1;
          break;
        }
      }
    }
    const userEntry = source.entries
      .slice(from)
      .find(
        (entry): entry is SessionEntry =>
          entry.type === "message" && entry.message?.role === "user",
      );
    if (userEntry) kept.push(userEntry);
  }

  const lines = [
    JSON.stringify(header),
    ...kept.map((entry) => {
      if (refsRewritten && entry.type === "message" && entry.imageRefs?.length) {
        return JSON.stringify({
          ...entry,
          imageRefs: entry.imageRefs.map((ref) => ({
            ...ref,
            file: `${derivedId}/${ref.file.split("/")[1] ?? ""}`,
          })),
        });
      }
      return JSON.stringify(entry);
    }),
  ];
  const suffix = options.titleSuffix ?? "";
  const sourceTitle = source.title;
  if (sourceTitle) {
    lines.push(
      JSON.stringify({
        type: "title",
        id: newEntryId(),
        parentId: null,
        timestamp: new Date().toISOString(),
        title: `${sourceTitle}${suffix || (checkpointLabel ? `（检查点：${checkpointLabel}）` : "（检查点）")}`.slice(
          0,
          100,
        ),
      }),
    );
  }
  const content = `${lines.join("\n")}\n`;

  /*
   * 原地截断：先把原文件整份备份到同目录 .recovery/ 下，再覆盖写。
   * 截断不可逆（后面几轮的问答就此消失），留一份原始副本是唯一的后悔药。
   * 备份失败不阻止截断 —— 用户点了重试就是要重生成，不能因为备份失败卡住。
   */
  if (options.inPlace) {
    const recoveryDir = path.join(path.dirname(options.sourceFilePath), ".recovery");
    try {
      await fs.mkdir(recoveryDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const name = `${path.basename(options.sourceFilePath)}.${stamp}.before-retry`;
      await fs.writeFile(
        path.join(recoveryDir, name),
        await fs.readFile(options.sourceFilePath, "utf8"),
        "utf8",
      );
    } catch {
      // 备份失败照常继续
    }
    await fs.writeFile(options.sourceFilePath, content, "utf8");
    return {
      id: source.id,
      filePath: options.sourceFilePath,
      cwd: source.cwd,
      createdAt:
        sourceHeader.type === "session" && sourceHeader.createdAt
          ? sourceHeader.createdAt
          : new Date().toISOString(),
      title: sourceTitle,
    };
  }

  let derivedPath = path.join(options.sessionsDir, sessionFileName(source.cwd, new Date()));
  let written = false;
  for (let attempt = 0; attempt < 4 && !written; attempt += 1) {
    try {
      await fs.writeFile(derivedPath, content, { encoding: "utf8", flag: "wx" });
      written = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 3) {
        throw error;
      }
      derivedPath = derivedPath.replace(/\.jsonl$/, `_${randomUUID().slice(0, 8)}.jsonl`);
    }
  }
  if (!written) throw new Error("Failed to create the derived session file.");
  return {
    id: derivedId,
    filePath: derivedPath,
    cwd: source.cwd,
    // inPlace 时 header 直接沿用源 header，createdAt 可能缺失；派生时一定有
    createdAt:
      (sourceHeader.type === "session" ? sourceHeader.createdAt : undefined) ??
      new Date().toISOString(),
    title: sourceTitle
      ? `${sourceTitle}${suffix || (checkpointLabel ? `（检查点：${checkpointLabel}）` : "（检查点）")}`.slice(0, 100)
      : null,
  };
}
