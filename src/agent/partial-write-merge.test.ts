import { describe, expect, it, vi } from "vitest";

/**
 * 半截检查点写盘的合并语义。
 *
 * 现场故障：流式思考每秒几百个增量，每次节流触发都往 chain 上追加一个写任务
 * 并捕获完整快照。fsync 单次 3.5ms（Windows 偶发 10-34ms），写盘速度比生成慢
 * 350 倍 → 快照在 chain 里无限堆积 → 实测积压 334 个 × 674KB = 200MB+ 纯垃圾，
 * 表现为「事件停了、消息停了、heap 却从 42MB 涨到 910MB」。
 *
 * 修复后：同一时刻只有一次写在飞，期间只置脏标记，写完拿最新内容补一次。
 */

/** 复刻修复后的合并写盘逻辑（与 runtime.ts 的 appendPartialDelta 同构） */
function makeDraft(writePartial: (input: { content: string; reasoning: string }) => Promise<void>) {
    const draft = {
        content: "",
        reasoning: "",
        lastWriteAt: 0,
        lastLength: 0,
        chain: Promise.resolve() as Promise<void>,
        writing: false,
        dirty: false,
        /** 测试用：记录实际发起的写盘次数与内容长度 */
        writes: [] as number[],
    };

    const flush = (): void => {
        if (draft.writing) return;
        if (!draft.dirty) return;
        draft.dirty = false;
        draft.writing = true;
        const snapshot = { content: draft.content, reasoning: draft.reasoning };
        draft.writes.push(snapshot.content.length + snapshot.reasoning.length);
        draft.chain = writePartial(snapshot)
            .catch(() => undefined)
            .finally(() => {
                draft.writing = false;
                if (draft.dirty) flush();
            });
    };

    const append = (delta: string, now: number): void => {
        if (!delta) return;
        draft.reasoning += delta;
        const length = draft.content.length + draft.reasoning.length;
        if (now - draft.lastWriteAt < 1_000 && length - draft.lastLength < 2_048) return;
        draft.lastWriteAt = now;
        draft.lastLength = length;
        draft.dirty = true;
        if (draft.writing) return;
        flush();
    };

    return { draft, append };
}

describe("半截检查点写盘合并", () => {
    it("写盘慢时不排队：同一时刻只有一次写在飞", async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const writePartial = vi.fn(async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 5));
            inFlight -= 1;
        });

        const { draft, append } = makeDraft(writePartial);

        // 3 万个增量，时间推进很快（每次都触发节流）
        let now = 0;
        for (let i = 0; i < 30_000; i += 1) {
            now += 100;
            append("这是一段思考内容，用来测试合并写盘。", now);
        }

        await draft.chain;

        // 核心断言：并发写盘数永远是 1
        expect(maxInFlight).toBe(1);
        // 写盘次数远小于增量数（合并生效），且远小于旧实现的 334
        expect(writePartial.mock.calls.length).toBeLessThan(50);
    });

    it("积压量不随增量数线性增长（旧实现 334 次，新实现几十次以内）", async () => {
        const writePartial = vi.fn(async () => {
            await new Promise((r) => setTimeout(r, 2));
        });
        const { draft, append } = makeDraft(writePartial);

        let now = 0;
        for (let i = 0; i < 10_000; i += 1) {
            now += 100;
            append("x".repeat(100), now);
        }
        await draft.chain;

        const writes = writePartial.mock.calls.length;
        expect(writes).toBeLessThan(30);
        // 最后一次写盘必须是最新内容（不是排队时的旧快照）
        const last = draft.writes[draft.writes.length - 1];
        expect(last).toBe(draft.content.length + draft.reasoning.length);
    });

    it("写盘期间到达的增量不丢失：最终落盘的是最新全文", async () => {
        const written: string[] = [];
        const writePartial = vi.fn(async (input: { content: string; reasoning: string }) => {
            written.push(input.reasoning);
            await new Promise((r) => setTimeout(r, 3));
        });
        const { draft, append } = makeDraft(writePartial);

        let now = 0;
        for (let i = 0; i < 500; i += 1) {
            now += 100;
            append("abc", now);
        }
        await draft.chain;

        expect(written.length).toBeGreaterThan(0);
        // 最后一次写盘必须包含全部内容
        expect(written[written.length - 1]).toBe(draft.reasoning);
    });

    it("节流仍然生效：时间与长度都没到阈值时不写盘", async () => {
        const writePartial = vi.fn(async () => {});
        const { draft, append } = makeDraft(writePartial);

        append("short", 1000);
        await draft.chain;
        const first = writePartial.mock.calls.length;

        // 时间只推进 100ms、长度只增加 5 字符：不该再写
        append("short", 1100);
        await draft.chain;
        expect(writePartial.mock.calls.length).toBe(first);
    });

    it("内容超过 2KB 时按长度触发写盘", async () => {
        const writePartial = vi.fn(async () => {});
        const { draft, append } = makeDraft(writePartial);

        append("start", 1000);
        await draft.chain;

        // 同一毫秒内追加 3KB：靠长度阈值触发
        append("x".repeat(3000), 1001);
        await draft.chain;
        expect(writePartial.mock.calls.length).toBe(2);
    });
});
