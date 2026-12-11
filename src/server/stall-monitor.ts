import { Worker, isMainThread, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { Session } from "node:inspector/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Privacy boundary: exact packaged module URLs only. Do not discover files at runtime or
// accept a basename/suffix match: inspector names and URLs can contain user content.
// New modules stay redacted until explicitly added to this list.
const packagedModules = new Map(
  `
agent/agent-definition.js agent/agent-loop.js agent/agent-profiles.js agent/anthropic.js
agent/approval-rules.js agent/ask-questions.js agent/atomic-json.js agent/browser-host.js
agent/browser-tools.js agent/cache-diagnostics.js agent/cache-profile.js agent/child-result.js
agent/cloud-web.js agent/code-mode.js agent/command-risk.js agent/commit-message.js
agent/compaction.js agent/context.js agent/credits.js agent/diff.js agent/edit-content.js
agent/exec/ansi.js agent/exec/capture.js agent/exec/encoding.js agent/exec/env.js
agent/exec/index.js agent/exec/posix-shell.js agent/exec/powershell.js
agent/exec/process-tree.js agent/exec/shell-guidance.js agent/exec/shell.js agent/exec/types.js
agent/file-mentions.js agent/git-tools.js agent/harness-document.js agent/http.js
agent/image-generate.js agent/image-models.js agent/instructions.js agent/job-tools.js
agent/job-watch.js agent/jobs.js agent/learning/guard.js agent/learning/index.js
agent/learning/learner.js agent/learning/recall.js agent/learning/signals.js
agent/learning/store.js agent/learning/types.js agent/logging.js agent/loop-guard.js
agent/memory-extraction.js agent/memory.js agent/models-list.js agent/multi-edit.js
agent/native-compaction.js agent/output-budget.js agent/patch.js agent/paths.js agent/pdf.js
agent/plan-freshness.js agent/process-identity.js agent/promoted-jobs.js
agent/prompt-optimize/candidate.js agent/prompt-optimize/evaluate.js agent/prompt-polish.js
agent/prompt-segments.js agent/prompt-suggestion.js agent/prompt-trajectory.js
agent/provider-error.js agent/provider-fallback.js agent/provider.js agent/proxy.js
agent/read-slice.js agent/read-state.js agent/reasoning-catalog.js agent/redact.js
agent/request-projection.js agent/request-snapshot.js agent/responses.js agent/rules.js
agent/runtime.js agent/sandbox/denial.js agent/sandbox/errors.js agent/sandbox/policy.js
agent/sandbox/runner-args.js agent/sandbox/runner-client.js agent/sandbox/types.js
agent/sandbox/windows/abi.js agent/sandbox/windows/acl.js agent/sandbox/windows/errors.js
agent/sandbox/windows/ffi.js agent/sandbox/windows/index.js agent/sandbox/windows/job.js
agent/sandbox/windows/path-boundary.js agent/sandbox/windows/probe.js
agent/sandbox/windows/runner.js agent/sandbox/windows/sid.js agent/sandbox/windows/spawn.js
agent/sandbox/windows/token.js agent/search.js agent/session-export-html.js
agent/session-export-markdown.js agent/session-export.js agent/session-recovery.js
agent/session-search.js agent/session-store.js agent/snapshot-store.js agent/speech-style.js
agent/sse.js agent/stage.js agent/thinking-budget.js agent/title-generator.js
agent/tool-budget.js agent/tool-catalog.js agent/tool-contract.js agent/tool-feedback.js
agent/tool-input.js agent/tool-output.js agent/tool-progress.js agent/tools.js agent/trace.js
agent/turn-budget.js agent/types.js agent/verify.js agent/video.js agent/web-fetch.js
agent/web-search.js agent/workflow-runtime.js agent/workspace-watcher.js git/git.js
lsp/client.js lsp/config.js lsp/format.js lsp/framing.js lsp/language-server.js lsp/manager.js
lsp/tool.js lsp/types.js lsp/typescript.js plugins/builtin-meta.js
plugins/builtin/computer-control/index.js plugins/builtin/computer-control/uia.js
plugins/builtin/extension-authoring/guide.js plugins/builtin/extension-authoring/index.js
plugins/commands.js plugins/frontmatter.js plugins/hooks.js plugins/index.js plugins/loader.js
plugins/mcp-oauth.js plugins/mcp.js plugins/registry.js plugins/skills.js plugins/storage.js
plugins/types.js plugins/ui-slots.js server/data-import.js server/extensions.js
server/marketplace-community.js server/marketplace-thirdparty.js server/marketplace.js
server/mobile-control.js server/mobile-publisher.js server/rewind.js server/server.js
server/session-derive.js server/stall-monitor.js server/worktree.js
`.trim().split(/\s+/).map(name => [new URL(`../${name}`, import.meta.url).href, name] as const),
);

export function formatStallFrame(frame: { functionName: string; url: string; lineNumber: number }): string {
  if (frame.functionName.startsWith("RegExp: ")) return "[regexp]";
  switch (frame.functionName) {
    case "(garbage collector)": return "[gc]";
    case "(idle)": return "[idle]";
    case "(program)": return "[program]";
    case "(root)": return "[root]";
  }
  const module = packagedModules.get(frame.url);
  if (!module || !Number.isSafeInteger(frame.lineNumber) || frame.lineNumber < 0 || frame.lineNumber >= Number.MAX_SAFE_INTEGER) {
    return "[unknown]";
  }
  return `${module}:${frame.lineNumber + 1}`;
}

// The watchdog which restarts the process cannot recover its JS stack afterwards.
// Sample from another thread, and only enable the profiler during a real stall.
export function startStallMonitor(dir: string, thresholdMs = 10_000): () => void {
  const heartbeat = new BigInt64Array(new SharedArrayBuffer(8));
  const beat = () => Atomics.store(heartbeat, 0, BigInt(Math.trunc(performance.now())));
  beat();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { kind: "agent-stall", heartbeat, dir, thresholdMs },
    execArgv: [],
  });
  const timer = setInterval(beat, Math.min(1000, thresholdMs / 4));
  timer.unref();
  worker.unref();
  worker.on("error", () => clearInterval(timer));
  return () => { clearInterval(timer); void worker.terminate().catch(() => undefined); };
}

if (!isMainThread && workerData?.kind === "agent-stall") {
  const { heartbeat, dir, thresholdMs } = workerData as {
    heartbeat: BigInt64Array; dir: string; thresholdMs: number;
  };
  let captured = false;
  let sampling = false;
  setInterval(async () => {
    if (sampling) return;
    const lagMs = Math.trunc(performance.now()) - Number(Atomics.load(heartbeat, 0));
    if (lagMs < thresholdMs) { captured = false; return; }
    if (captured) return;
    captured = sampling = true;
    const file = path.join(dir, "backend-stall.json");
    const incident = { time: new Date().toISOString(), pid: process.pid, lagMs, rss: process.memoryUsage.rss() };
    const inspector = new Session();
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(incident)); // Keep evidence even if native code cannot be sampled.
      inspector.connectToMainThread();
      await inspector.post("Profiler.enable");
      await inspector.post("Profiler.start");
      await delay(600);
      const { profile } = await inspector.post("Profiler.stop");
      const nodes = new Map(profile.nodes.map(node => [node.id, node]));
      const parents = new Map<number, number>();
      for (const node of nodes.values()) for (const child of node.children ?? []) parents.set(child, node.id);
      const counts = new Map<number, number>();
      for (const id of profile.samples ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
      const stacks = [...counts].sort((a,b) => b[1]-a[1]).slice(0, 8).map(([id, samples]) => {
        const frames: string[] = [];
        for (let i = 0; i < 16; i++) {
          const frame = nodes.get(id)?.callFrame;
          if (!frame) break;
          frames.push(formatStallFrame(frame));
          id = parents.get(id) ?? -1;
        }
        return { samples, frames };
      });
      writeFileSync(file, JSON.stringify({ ...incident, stacks }, null, 2));
    } catch { /* Optional diagnostics must not affect the server. */ }
    finally { inspector.disconnect(); sampling = false; }
  }, Math.min(1000, thresholdMs / 2));
}
