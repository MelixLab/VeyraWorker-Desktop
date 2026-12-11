import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { SessionStore } from "../agent/session-store.js";
import { createMobilePublisher } from "./mobile-publisher.js";

it("only enables publishing with both a clean HTTPS endpoint and a token", () => {
  for (const url of [undefined, "http://relay.test", "https://u:p@relay.test", "https://relay.test/?token=x", "https://relay.test/#x"]) {
    expect(createMobilePublisher(".", url, "token")).toBeUndefined();
  }
  expect(createMobilePublisher(".", "https://relay.test", undefined)).toBeUndefined();
});

it("backfills a persisted desktop transcript, then replaces it with the full live transcript without private fields", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mobile-history-"));
  const store = await SessionStore.create(path.join(dir, "desktop.jsonl"), dir);
  const mobile = createMobilePublisher(dir, "https://relay.test/desktop/", "publish-test")!;
  const put = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", put);
  try {
    await store.appendTitle("Demo");
    await store.appendMessage({ role: "system", content: "private system" });
    await store.appendMessage({ role: "user", content: "Runtime context: private data" });
    await store.appendMessage({ role: "user", content: "【附件】file · C:/private/file\r\n\r\nHello" });
    await store.appendMessage({ role: "assistant", reasoning: "private reasoning", content: "Hi", tool_calls: [{id: "call", type: "function", function: { name: "read_file", arguments: "private args" }}] });
    await store.appendMessage({ role: "tool", tool_call_id: "call", content: "private output" });
    await mobile.backfill();
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const history = [{ role: "user", text: "Hello" }, { role: "assistant", text: "Hi" }];
    const [endpoint, request] = put.mock.calls[0];
    expect(endpoint).toBe(`https://relay.test/desktop/v1/sessions/${store.id}`);
    expect(request).toMatchObject({ method: "PUT", redirect: "error", headers: { authorization: "Bearer publish-test", "content-type": "application/json" } });
    const payload = (index: number) => JSON.parse(String(put.mock.calls[index][1]?.body));
    expect(payload(0)).toEqual({ id: store.id, title: "Demo", updatedAt: expect.any(Number), messages: history });
    await store.appendMessage({ role: "user", content: "More" });
    mobile.observe(store, { type: "assistant_delta", sessionId: store.id, delta: "So" }, "So");
    mobile.observe(store, { type: "assistant_delta", sessionId: store.id, agentId: "child", delta: "private" }, "private");
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(payload(1).messages).toEqual([...history, { role: "user", text: "More" }, { role: "assistant", text: "So" }]);
    await store.appendMessage({ role: "assistant", content: "Something more" });
    mobile.observe(store, { type: "message_complete", sessionId: store.id, text: "Something more", reasoning: "private" });
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(3), { timeout: 3000 });
    expect(payload(2).messages).toEqual([...history, { role: "user", text: "More" }, { role: "assistant", text: "Something more" }]);
  } finally {
    mobile.close();
    vi.unstubAllGlobals();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
