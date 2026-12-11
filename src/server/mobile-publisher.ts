import { open, readdir, realpath } from "node:fs/promises";
import { MAX_IMAGE_BYTES, MAX_IMAGES, PNG_PREFIX, safeRaster } from "../../mobile-relay/server.mjs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isInjectedUserMessage } from "../agent/context.js";
import { stripReferenceHeader } from "../agent/file-mentions.js";
import { SessionStore } from "../agent/session-store.js";
import type { MeowEvent } from "../agent/types.js";

export function mobileSessionId(id: string) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && !id.startsWith("mapped_") ? id : "mapped_" + createHash("sha256").update(id).digest("hex");
}
type Command = {type: "create" | "send"; requestId: string; sessionId?: string; text?: string};

// Derive the only eligible asset filename from store IDs, never from tool
// output, a URL, a workspace path or a supplied attachment reference.
async function persistedPng(root: string, session: string, entry: string, index: number, ref: string) {
  if (!/^[a-f0-9-]{36}$/i.test(session) || !/^[a-f0-9]{16}$/i.test(entry)) return;
  const name = `${entry.toLowerCase()}-${index}.png`;
  if (ref !== `${session}/${name}`) return;
  try {
    const target = path.join(await realpath(root), 'assets', session, name);
    if (await realpath(target) !== target) return;
    const file = await open(target, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_IMAGE_BYTES) return;
      const bytes = Buffer.alloc(stat.size + 1);
      if ((await file.read(bytes)).bytesRead === stat.size) return PNG_PREFIX + bytes.subarray(0, stat.size).toString('base64');
    } finally { await file.close(); }
  } catch { /* missing or inaccessible preview */ }
}

async function snapshot(store: SessionStore, draft: string, updatedAt?: number, includeEmpty = false) {
  const header = store.entries[0];
  if (header?.type !== "session" || header.agentKind || typeof header.id !== "string" ||
      !header.id || header.id === "." || header.id === "..") return;
  type Message = { role: "user" | "assistant"; text: string; images?: string[] };
  const messages: Message[] = [];
  const previews: (() => Promise<void>)[] = [];
  let timestamp = Date.parse(header.createdAt) || 0;
  for (const entry of store.entries) {
    if (entry?.type === "title" || entry?.type === "message") timestamp = Date.parse(entry.timestamp) || timestamp;
    if (entry?.type !== "message" || !entry.message) continue;
    const {role, content} = entry.message;
    if (role === 'tool' && entry.message.name === 'generate_image') {
      const {images} = entry.message;
      const refs = entry.imageRefs;
      if (!images?.length && !refs?.length) continue;
      const message: Message = {role:'assistant', text:'Generated image (original on desktop).'};
      messages.push(message);
      for (let i = 0; i < Math.min(MAX_IMAGES, refs?.length ?? images?.length ?? 0); i++) {
        previews.push(async () => {
          let url: string | undefined;
          if (refs?.length) {
            const ref = refs[i];
            if (ref?.mimeType === 'image/png') url = await persistedPng(path.dirname(store.filePath), header.id, entry.id, i, ref.file);
          } else {
            const image = images?.[i];
            if (image?.mimeType === 'image/png' && typeof image.data === 'string' && image.data.length <= 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) url = PNG_PREFIX + image.data;
          }
          if (url && safeRaster(url)) (message.images ??= []).push(url);
        });
        if (previews.length > MAX_IMAGES) previews.shift();
      }
      continue;
    }
    if ((role !== "assistant" && role !== "user") || typeof content !== "string") continue;
    if (isInjectedUserMessage(entry.message)) continue;
    const text = role === "user" ? stripReferenceHeader(content.replace(/\r\n/g, "\n")) : content;
    if (text.trim()) messages.push({role, text});
  }
  for (const preview of previews) await preview();
  if (draft) messages.push({role: "assistant", text: draft});
  if (!messages.length && !includeEmpty) return;
  const id = mobileSessionId(header.id);
  let title = typeof store.title === "string" ? store.title : "Untitled";
  while (Buffer.byteLength(JSON.stringify(title)) > 1024) title = title.slice(0, Math.floor(title.length * 0.75));
  const payload = {id, title, updatedAt: Math.max(0, updatedAt ?? timestamp), messages};
  if (Buffer.byteLength(JSON.stringify(payload)) <= 1024 * 1024) return payload;
  const recent: typeof messages = [];
  let remaining = 1024 * 1024 - 2048;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const bytes = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes > remaining) {
      if (remaining > 128) recent.push({role: message.role, text: '…' + message.text.slice(-Math.floor((remaining - 100) / 6))});
      break;
    }
    remaining -= bytes; recent.push(message);
  }
  return {...payload, messages: [{role: 'assistant' as const, text: '【查看器提示】会话超过云端大小上限，仅显示最近内容；完整记录保留在桌面。'}, ...recent.reverse()]};
}

type Source = () => ReturnType<typeof snapshot>;

/** No IO, timers or listeners unless both settings are present and safe. */
export function createMobilePublisher(dir: string, base: string | undefined, token: string | undefined, embedded = false) {
  if (!base || !token?.trim() || /[\r\n]/.test(token)) return;
  let url: URL;
  try { url = new URL(base); } catch { return; }
  const loopback = embedded && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(url.href);
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return;
  const prefix = url.href.replace(/\/+$/, "") + "/v1/sessions/";
  const root = path.resolve(dir);
  const pending = new Map<string, {source: Source; due: number; failures: number}>();
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timerDue = Infinity;
  let busy = false;
  let scanned = false;
  const touched = new Set<string>();

  function schedule() {
    if (busy || stop.signal.aborted || !pending.size) return;
    let due = Infinity;
    for (const job of pending.values()) due = Math.min(due, job.due);
    if (timer && timerDue <= due) return;
    clearTimeout(timer);
    timerDue = due;
    timer = setTimeout(() => { timer = undefined; void drain(); }, Math.max(0, due - Date.now()));
    timer.unref();
  }
  async function drain() {
    const next = Array.from(pending).find(([, job]) => job.due <= Date.now());
    if (!next) { schedule(); return; }
    const [key, job] = next;
    busy = true;
    try {
      const payload = await job.source();
      if (payload && !stop.signal.aborted && pending.get(key) === job) {
        const response = await fetch(prefix + encodeURIComponent(payload.id), {
          method: "PUT", redirect: "error", signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
          headers: {authorization: `Bearer ${token!.trim()}`, "content-type": "application/json"},
          body: JSON.stringify(payload),
        });
        await response.body?.cancel();
        if (!response.ok && (response.status >= 500 || [408, 429].includes(response.status))) throw Error("retry");
      }
      if (pending.get(key) === job) pending.delete(key);
      else {
        const latest = pending.get(key);
        if (latest) { latest.due = Date.now() + 750; latest.failures = 0; }
      }
    } catch {
      const latest = pending.get(key);
      if (latest) {
        latest.failures++;
        latest.due = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, latest.failures - 1));
      }
    } finally { busy = false; schedule(); }
  }
  function enqueue(key: string, source: Source, delay: number) {
    if (stop.signal.aborted) return;
    const old = pending.get(key);
    pending.set(key, {source, due: old?.due ?? Date.now() + delay, failures: old?.failures ?? 0});
    // A new session can be ready before another session's retry.
    if (!timer || pending.get(key)!.due < timerDue) schedule();
  }
  return {
    publishCreated(store: SessionStore) {
      const key = path.resolve(store.filePath);
      if (path.dirname(key) === root) enqueue(key, async () => snapshot(store, "", undefined, true), 0);
    },
    async pollCommands(execute: (command: Command) => Promise<string>) {
      const endpoint = url.href.replace(/\/+$/, "") + "/v1/commands/";
      const headers = {authorization: `Bearer ${token!.trim()}`, "content-type": "application/json"};
      while (!stop.signal.aborted) {
        try {
          const options = {headers, redirect: "error" as const, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30000)])};
          const reply = await fetch(endpoint + "poll", options);
          if (reply.status === 204) continue;
          if (!reply.ok) { await reply.body?.cancel(); throw Error(); }
          const cmd = await reply.json() as Command;
          if (stop.signal.aborted) return;
          let result: {sessionId: string} | {error: true};
          try {
            if (!cmd || !["create", "send"].includes(cmd.type) || typeof cmd.requestId !== "string" ||
                (cmd.type === "create" ? cmd.sessionId !== undefined : typeof cmd.sessionId !== "string" || !cmd.sessionId || cmd.text === undefined) ||
                (cmd.text !== undefined && (typeof cmd.text !== "string" || !cmd.text.trim() || cmd.text.length > 65536))) throw Error();
            result = {sessionId: await execute(cmd)};
          } catch { result = {error: true}; }
          const ack = await fetch(endpoint + "ack", {...options, method: "POST", signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]), body: JSON.stringify({requestId:cmd.requestId, ...result})});
          await ack.body?.cancel();
          if (!ack.ok) throw Error();
        } catch {
          // Reconnect the poll only. Never retry a command or its side effects.
          if (!stop.signal.aborted) await new Promise<void>(r => setTimeout(r, 1500).unref());
        }
      }
    },
    async backfill() {
      try {
        for (const file of await readdir(root, {withFileTypes: true})) {
          const key = path.join(root, file.name);
          if (!file.isFile() || !file.name.endsWith(".jsonl") || touched.has(key)) continue;
          enqueue(key, async () => {
            const store = await SessionStore.load(key, {hydrate: false}).catch(() => undefined);
            return store && snapshot(store, "");
          }, 0);
        }
      } finally { scanned = true; touched.clear(); }
    },
    observe(store: SessionStore | null, event: MeowEvent, draft = "") {
      if (!store || event.agentId || event.parentSessionId || !("sessionId" in event) || event.sessionId !== store.id) return;
      if (!["message_start", "assistant_delta", "message_complete", "turn_complete", "session_title", "tool_started", "tool_finished"].some(t => t === event.type)) return;
      const key = path.resolve(store.filePath);
      if (path.dirname(key) !== root) return;
      if (!scanned) touched.add(key);
      const updatedAt = Date.now();
      const count = store.entries.length;
      enqueue(key, async () => snapshot(store, store.entries.length === count ? draft : "", updatedAt), 750);
    },
    close() { stop.abort(); clearTimeout(timer); pending.clear(); },
  };
}
