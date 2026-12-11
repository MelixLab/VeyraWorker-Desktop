import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { SessionStore } from "../agent/session-store.js";
import { createMobilePublisher } from "./mobile-publisher.js";
import { startServer, type AgentServer } from "./server.js";

const relay = "https://relay.invalid";
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("fails closed for missing settings, HTTP, URL credentials and malformed URLs", () => {
  for (const [base, token] of [[undefined, "t"], [relay, " "], ["http://relay.invalid", "t"], ["https://u:p@relay.invalid", "t"], ["invalid", "t"]]) {
    expect(createMobilePublisher(".", base, token)).toBeUndefined();
  }
});

it("throttles sustained deltas, backs off across edits and retries the latest full snapshot", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mobile-retry-"));
  const store = await SessionStore.create(path.join(root, "s.jsonl"), root);
  const publisher = createMobilePublisher(root, relay, "token")!;
  try {
    vi.useFakeTimers();
    const put = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce(new Response(null, {status: 503})).mockResolvedValue(new Response(null));
    vi.stubGlobal("fetch", put);
    const delta = (text: string) => publisher.observe(store, {type: "assistant_delta", sessionId: store.id, delta: text}, text);
    delta("a"); await vi.advanceTimersByTimeAsync(500); delta("ab");
    expect(put).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250); expect(put).toHaveBeenCalledTimes(1);
    delta("abc"); await vi.advanceTimersByTimeAsync(999); expect(put).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(put).toHaveBeenCalledTimes(2);
    delta("abcd"); await vi.advanceTimersByTimeAsync(1999); expect(put).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); expect(put).toHaveBeenCalledTimes(3);
    expect(JSON.parse(put.mock.calls[2][1].body).messages).toEqual([{role: "assistant", text: "abcd"}]);
    delta("stop"); publisher.close(); await vi.advanceTimersByTimeAsync(5000); expect(put).toHaveBeenCalledTimes(3);
  } finally { publisher.close(); vi.useRealTimers(); await store.close(); await rm(root, {recursive: true, force: true}); }
});

it.each([false, true])("desktop backfill and real streaming turn (mobile control: %s)", async controlled => {
  const root = await mkdtemp(path.join(tmpdir(), "mobile-desktop-"));
  const sessions = path.join(root, "sessions");
  await mkdir(path.join(sessions, "side"), {recursive: true});
  const timestamp = "2025-01-01T00:00:00Z";
  const header = {type: "session", id: "history#1", createdAt: timestamp, cwd: root, version: 2};
  const lines = [header, {type: "title", title: "History", timestamp}, ...[
    {role: "system", content: "PRIVATE"}, {role: "user", content: "【附件】secret · /PRIVATE\n\nHello"},
    {role: "tool", content: "PRIVATE"}, {role: "assistant", reasoning: "PRIVATE", tool_calls: [{id: "PRIVATE"}], content: "Hi"},
  ].map(message => ({type: "message", message, timestamp}))];
  for (const [file, first] of [["history.jsonl", header], ["side/private.jsonl", {...header, id: "side"}], ["child.jsonl", {...header, id: "child", agentKind: "subagent"}]] as const) {
    await writeFile(path.join(sessions, file), [first, ...lines.slice(1)].map(e => JSON.stringify(e)).join("\n"));
  }
  let finish: (() => void) | undefined;
  const provider = http.createServer((req, res) => {
    req.resume(); res.writeHead(200, {"content-type": "text/event-stream"});
    const chunk = (delta: object, reason: string | null = null) => `data: ${JSON.stringify({choices:[{index:0, delta, finish_reason: reason}]})}\n\n`;
    res.write(chunk({role: "assistant", reasoning_content: "PRIVATE"}) + chunk({content: "Par"}));
    finish = () => res.end(chunk({content: "tial"}, "stop") + "data: [DONE]\n\n");
  });
  await new Promise<void>(r => provider.listen(0, "127.0.0.1", r));
  const port = (provider.address() as {port: number}).port;
  const puts: RequestInit[] = [];
  const urls: string[] = [];
  let deliver: ((response: Response) => void) | undefined;
  const acks: {requestId: string; sessionId?: string; error?: true}[] = [];
  const command = async (body: object) => {
    await vi.waitFor(() => expect(deliver).toBeTypeOf("function"));
    const requestId = crypto.randomUUID();
    deliver!(Response.json({...body, requestId})); deliver = undefined;
    await vi.waitFor(() => expect(acks.at(-1)?.requestId).toBe(requestId), {timeout:5000});
    return acks.at(-1)!;
  };
  vi.stubEnv("MEOW_MOBILE_CONTROL_ENABLED", controlled ? "1" : "0");
  const original = fetch;
  vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(url).startsWith(relay + "/")) return original(url, init);
    if (String(url).includes("/v1/commands/")) {
      expect(controlled).toBe(true);
      expect(init?.headers).toMatchObject({authorization:"Bearer publish"});
      if (String(url).endsWith("/ack")) { acks.push(JSON.parse(String(init?.body))); return Promise.resolve(new Response(null, {status:204})); }
      return new Promise<Response>((resolve, reject) => { deliver = resolve; init?.signal?.addEventListener("abort", () => reject(Error("closed")), {once:true}); });
    }
    urls.push(String(url)); puts.push(init!); return Promise.resolve(new Response(null));
  });
  for (const [key, value] of Object.entries({VEYRA_HOME_DIR: root, VEYRA_SESSIONS_DIR: sessions, VEYRA_WORKSPACE: root, VEYRA_PROVIDER_ID: "p", VEYRA_PROVIDERS: JSON.stringify([{id:"p", name:"test", model:"m", baseUrl:`http://127.0.0.1:${port}`, apiKey:"test", apiFormat:"openai-chat-completions"}]), MEOW_MOBILE_RELAY_URL: relay, MEOW_MOBILE_PUBLISH_TOKEN: "publish"})) vi.stubEnv(key, value);
  let server: AgentServer | undefined;
  try {
    server = await startServer({token: "local"});
    expect(process.env.MEOW_MOBILE_PUBLISH_TOKEN).toBeUndefined();
    await vi.waitFor(() => expect(puts).toHaveLength(1), {timeout: 5000});
    const cloudId = JSON.parse(String(puts[0].body)).id;
    expect(cloudId).toMatch(/^mapped_[0-9a-f]{64}$/);
    expect(urls[0]).toBe(relay + "/v1/sessions/" + cloudId);
    expect(puts[0]).toMatchObject({method:"PUT", redirect:"error", headers:{authorization:"Bearer publish", "content-type":"application/json"}});
    expect(JSON.parse(String(puts[0].body))).toEqual({id: cloudId, title:"History", updatedAt: Date.parse(timestamp), messages:[{role:"user", text:"Hello"},{role:"assistant",text:"Hi"}]});
    const endpoint = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
    const post = (route: string, body: object) => original(endpoint + route, {method:"POST", headers:{authorization:"Bearer local", "content-type":"application/json"}, body:JSON.stringify(body)});
    const foreground = await (await post("/session/new", {cwd:root})).json();
    const session = controlled ? await command({type:"create"}) : {sessionId:foreground.id};
    if (controlled) {
      expect(session.sessionId).toBeTruthy(); expect(session.sessionId).not.toBe(foreground.id);
      expect((await (await original(endpoint + "/session", {headers:{authorization:"Bearer local"}})).json()).id).toBe(foreground.id);
      expect((await command({type:"send", sessionId:"missing", text:"Wrong"})).error).toBe(true);
      expect((await command({type:"send", sessionId:session.sessionId, text:"Test"})).sessionId).toBe(session.sessionId);
      expect((await command({type:"send", sessionId:session.sessionId, text:"Busy"})).error).toBe(true);
    } else expect((await post("/session/prompt", {message:"Test"})).status).toBe(202);
    const answer = () => JSON.parse(String(puts.at(-1)?.body)).messages.at(-1)?.text;
    await vi.waitFor(() => expect(answer()).toBe("Par"), {timeout:10000});
    finish!();
    await vi.waitFor(() => expect(answer()).toBe("Partial"), {timeout:10000});
    expect(urls.slice(1).every(url => url === relay + "/v1/sessions/" + session.sessionId)).toBe(true);
    expect(JSON.stringify(puts)).not.toContain("PRIVATE");
  } finally {
    await server?.shutdown(); provider.closeAllConnections(); await new Promise<void>(r => provider.close(() => r()));
    await rm(root, {recursive:true, force:true});
  }
}, 40000);
