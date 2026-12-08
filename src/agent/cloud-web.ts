/**
 * 凌汐云端网页工具（搜索 / 抓取）的调用入口。
 *
 * 走宿主脚本 host/deepseek.mjs：宿主有登录 token、知道当前选线、
 * 失败会回落主站。这里只负责 spawn + 解析那一行 JSON。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type CloudWebResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

/** 找到 host/deepseek.mjs：开发态在工程根，打包态在资源目录。 */
function hostScript(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../host/deepseek.mjs"),
    path.resolve(here, "../../../host/deepseek.mjs"),
    path.resolve(here, "../../../../host/deepseek.mjs"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/**
 * 调一次云端工具。
 *
 * @param tool  search / fetch
 * @param payload  传给上游的请求体
 */
export async function callCloudWeb(
  tool: "search" | "fetch",
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<CloudWebResult> {
  const script = hostScript();
  if (!script) return { ok: false, error: "找不到 host/deepseek.mjs" };

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [script, tool, JSON.stringify(payload)],
      {
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        signal,
        // 发布版没有控制台，不隐藏就会闪黑框
        windowsHide: true,
      },
    );

    const line = stdout
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trimStart().startsWith("{"));
    if (!line) return { ok: false, error: "云端没有返回 JSON" };

    const parsed = JSON.parse(line) as { ok?: boolean; data?: unknown; error?: string };
    if (!parsed.ok) return { ok: false, error: parsed.error ?? "云端调用失败" };
    return { ok: true, data: parsed.data };
  } catch (err) {
    if (signal?.aborted) return { ok: false, error: "已取消" };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
