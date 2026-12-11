import { describe, expect, it, vi } from "vitest";

/**
 * stderr 自激环防护。
 *
 * 现场故障（CPU profile 实测，不是推测）：
 *   consoleCall              23%   ← 疯狂写 stderr
 *   defaultPrepareStackTrace 20%   ← 每次抛错都构造完整堆栈
 *   UVException               8%   ← 写 stderr 返回 EPIPE
 *   getUnhandledErrorException 7%
 *   onFatalException          1.2% ← 处理器自己也在写 stderr
 *
 * 调用栈：
 *   console.error → Writable.write → EPIPE
 *     → uncaughtException → onFatalException → console.error → EPIPE → ...
 *
 * 结果：主线程 100% 单核、堆每秒涨 8MB、工具调用全部超时、几分钟后被强杀。
 * 用户看到的就是「突然卡死」，而且和终端工具没关系 —— 只是那时刚好在跑工具。
 *
 * 修复要点：
 * 1. 写 stderr 失败一次就永久放弃 stderr（记进内存环形缓冲）
 * 2. onFatalException 绝不重入、绝不抛
 * 3. 同一条 rejection 不能无限刷日志
 */

/** 复刻修复后的日志保护逻辑 */
function makeLogger() {
    const state = {
        stderrBroken: false,
        ring: [] as string[],
        writeAttempts: 0,
        emitted: [] as string[],
        fatalHandled: false,
    };
    const RING_MAX = 200;

    const writeStderr = vi.fn((text: string) => {
        state.writeAttempts += 1;
        if (text.includes("BROKEN")) throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
        state.emitted.push(text);
    });

    const logLine = (line: string): void => {
        state.ring.push(line);
        if (state.ring.length > RING_MAX) state.ring.shift();
        if (state.stderrBroken) return;
        try {
            writeStderr(line);
        } catch {
            state.stderrBroken = true;
        }
    };

    return { state, logLine, writeStderr };
}

describe("stderr 自激环防护", () => {
    it("stderr 断了之后不再尝试写，不会无限循环", () => {
        const { state, logLine } = makeLogger();

        // 第一次：写失败，标记 broken
        logLine("BROKEN: pipe gone");
        expect(state.stderrBroken).toBe(true);
        const afterFirst = state.writeAttempts;

        // 之后再来 1 万行：一次都不该再尝试
        for (let i = 0; i < 10_000; i += 1) logLine(`line ${i}`);
        expect(state.writeAttempts).toBe(afterFirst);
        // 但内存环形缓冲仍然记得（diagnostics 能读）
        expect(state.ring.length).toBe(200);
        expect(state.ring[state.ring.length - 1]).toBe("line 9999");
    });

    it("onFatalException 不重入：第二次进来直接丢弃", () => {
        const { state, logLine } = makeLogger();
        let shutdowns = 0;
        let exits = 0;

        const onFatal = (error: Error): void => {
            if (state.fatalHandled) return;
            state.fatalHandled = true;
            try {
                logLine(`uncaught: ${error.message}`);
                logLine("context");
            } catch {
                /* 绝不能在这里再抛 */
            }
            shutdowns += 1;
            exits += 1;
        };

        // 模拟错误风暴：同一个异常触发 5000 次
        for (let i = 0; i < 5000; i += 1) onFatal(new Error("EPIPE"));

        expect(shutdowns).toBe(1);
        expect(exits).toBe(1);
        // 只记了 2 行，不是 1 万行
        expect(state.ring.length).toBe(2);
    });

    it("onFatalException 里记日志失败也不会把异常抛出去", () => {
        const { state, logLine } = makeLogger();
        state.fatalHandled = false;

        const onFatal = (error: Error): void => {
            if (state.fatalHandled) return;
            state.fatalHandled = true;
            try {
                logLine(`uncaught: ${error.message}`);
            } catch {
                /* 忽略 */
            }
        };

        // error.message 里带 BROKEN → 触发 EPIPE → logLine 内部 catch 掉
        expect(() => onFatal(new Error("BROKEN"))).not.toThrow();
    });

    it("同一条 rejection 不刷屏：前 3 次完整记，之后只按千次汇总", () => {
        const seen = new Map<string, number>();
        const lines: string[] = [];
        const onRejection = (detail: string): void => {
            const key = detail.slice(0, 200);
            const n = (seen.get(key) ?? 0) + 1;
            seen.set(key, n);
            if (n <= 3 || n % 1000 === 0) lines.push(`rejection ${n}: ${key}`);
        };

        for (let i = 0; i < 5000; i += 1) onRejection("write EPIPE at fs.write");

        // 3 次完整 + 第 1000/2000/3000/4000/5000 次汇总 = 8 行，不是 5000 行
        expect(lines.length).toBe(8);
        expect(lines[0]).toContain("rejection 1:");
        expect(lines[lines.length - 1]).toContain("rejection 5000:");
    });

    it("不同的 rejection 各自计数，不会被互相压制", () => {
        const seen = new Map<string, number>();
        const lines: string[] = [];
        const onRejection = (detail: string): void => {
            const key = detail.slice(0, 200);
            const n = (seen.get(key) ?? 0) + 1;
            seen.set(key, n);
            if (n <= 3 || n % 1000 === 0) lines.push(`${key}#${n}`);
        };

        onRejection("error A");
        onRejection("error B");
        onRejection("error C");

        expect(lines).toEqual(["error A#1", "error B#1", "error C#1"]);
    });

    it("环形缓冲有上限，不会成为新的内存源", () => {
        const { state, logLine } = makeLogger();
        for (let i = 0; i < 100_000; i += 1) logLine(`x${i}`);
        expect(state.ring.length).toBeLessThanOrEqual(200);
    });
});
