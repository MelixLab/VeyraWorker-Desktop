import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";

if (!parentPort) throw new Error("run_code requires a worker thread");
const port = parentPort;
const data = workerData as { code: string; budgetMs: number; maxCalls: number; limit: number; maxLogChars: number };

/**
 * 沙箱内的桥/console 工厂：必须在 vm realm 里创建宿主函数的包装器。
 * 直接把宿主函数挂进 context 会被 `fn.constructor("return process")()` 逃逸；
 * 这里宿主函数只存在于闭包里，跨边界只传 JSON 字符串。
 */
const SANDBOX_FACTORY_SOURCE = `(hostCall, hostLog) => {
  "use strict";
  const requirePayload = (raw) => {
    const result = JSON.parse(raw);
    if (!result || result.ok !== true) {
      throw new Error(result && result.error ? String(result.error) : "meow: host call failed");
    }
    return result.value;
  };
  const call = (method) => async (...args) => {
    let payload;
    try {
      payload = JSON.stringify({ method, args });
    } catch {
      throw new Error("meow: arguments are not JSON-serializable.");
    }
    return requirePayload(await hostCall(payload));
  };
  const meow = Object.create(null);
  for (const name of ["read", "readMany", "grep", "glob", "listDir", "write", "edit", "multiEdit", "run"]) {
    meow[name] = call(name);
  }
  const log = (prefix) => (...args) => {
    const parts = [];
    for (const item of args) {
      try {
        if (typeof item === "string") {
          parts.push(item.slice(0, 500));
        } else {
          const text = JSON.stringify(item);
          parts.push(text === undefined ? String(item) : text.slice(0, 500));
        }
      } catch {
        parts.push("[unprintable]");
      }
    }
    hostLog(prefix + parts.join(" ").slice(0, 4000));
  };
  const contextConsole = Object.create(null);
  contextConsole.log = log("console: ");
  contextConsole.info = log("console: ");
  contextConsole.warn = log("console.warn: ");
  contextConsole.error = log("console.error: ");
  return { meow, console: contextConsole };
}`;

const pending = new Map<number, (reply: string) => void>();
let calls = 0, logs = 0, logChars = 0, requestChars = 0;
port.on("message", ({ id, reply }) => {
  const resolve = pending.get(id);
  pending.delete(id);
  if (resolve) resolve(JSON.stringify(reply));
});

function call(payload: unknown): string | Promise<string> {
  if (++calls > data.maxCalls) return JSON.stringify({ ok: false, error: "run_code internal call cap (" + data.maxCalls + ") reached." });
  if (typeof payload !== "string" || (requestChars += payload.length) > 8 * 1024 * 1024)
    return '{"ok":false,"error":"run_code request size limit exceeded."}';
  if (pending.size >= 16) return '{"ok":false,"error":"run_code concurrent call limit reached."}';
  const id = calls;
  return new Promise(resolve => {
    try {
      port.postMessage({ type: "call", id, request: JSON.parse(payload) });
      pending.set(id, resolve);
    } catch {
      resolve('{"ok":false,"error":"meow: invalid call payload."}');
    }
  });
}

function log(line: unknown) {
  if (typeof line !== "string" || logs >= 400 || logChars >= data.maxLogChars) return;
  const text = line.slice(0, Math.min(4096, data.maxLogChars - logChars));
  logs++;
  logChars += text.length + 1;
  port.postMessage({ type: "log", line: text });
}

async function main() {
  const sandbox = Object.assign(Object.create(null), {
    process:undefined, require:undefined, module:undefined, exports:undefined, global:undefined, globalThis:undefined,
  });
  const context = vm.createContext(sandbox, { codeGeneration:{strings:false, wasm:false} });
  const factory = new vm.Script(SANDBOX_FACTORY_SOURCE).runInContext(context);
  Object.assign(sandbox, factory(call, log));
  const script = new vm.Script('(async () => {\n' + data.code + '\n})()', { filename:'run_code.js' });
  const value = await script.runInContext(context, { timeout:data.budgetMs });
  let text;
  if (typeof value === 'string') text = value;
  else if (value === undefined) text = '(no return value)';
  else {
    try { text = JSON.stringify(value); } catch {}
    if (text === undefined) text = String(value);
  }
  if (text.length > data.limit) text = text.slice(0, data.limit) + '\n... [returned value truncated at ' + data.limit + ' chars]';
  port.postMessage({ type:'done', output:text });
}
main().catch(error => {
  let output = 'run_code failed';
  try { output = String(error).slice(0, 4096); } catch {}
  port.postMessage({ type:'failed', output });
});
