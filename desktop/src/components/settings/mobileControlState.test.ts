import { describe, expect, it } from "vitest";
import { mobileReply } from "./mobileControlState";

const off = { enabled: false, devices: [] };
const paired = { enabled: true, devices: [], origin: "https://example.test", qrPayload: "ticket", expiresAt: 123 };
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, body });

describe("mobile control bridge replies", () => {
  it.each(["LAN_INTERFACE_CHANGED", "LAN interface changed. Enable again to reconnect."])("keeps Enable alongside %s", error => {
    expect(mobileReply(reply(200, { ...paired, ...off, error }), "status", paired))
      .toEqual({ status: off, error: "mobile.lanChanged" });
  });
  it("keeps the disabled snapshot after a rejected enable", () => {
    expect(mobileReply(reply(409, { ...off, errorCode: "LAN_PROFILE_UNAVAILABLE", error: "adapter unavailable" }), "enable"))
      .toEqual({ status: off, error: "mobile.lanProfile" });
  });
  it("keeps actions but not the old ticket after a rejected issue", () => {
    const next = mobileReply(reply(409, { ...paired, error: "Mobile control request rejected." }), "issue", paired);
    expect(next.error).toBe("mobile.rejected");
    expect(next.status?.enabled).toBe(true);
    expect(next.status?.qrPayload).toBeUndefined();
  });
  it.each([reply(401, off), reply(500, paired), reply(200, { ...paired, devices: [null] }), undefined])("drops old state on unknown or unauthorized status", response => {
    const next = mobileReply(response, "status", paired);
    expect(next.status).toBeUndefined();
    expect(next.error).toBeTruthy();
  });
  it("retains an issued ticket across same-origin polls only", () => {
    const snapshot = { enabled: true, origin: paired.origin, devices: [] };
    expect(mobileReply(reply(200, snapshot), "status", paired).status).toEqual(paired);
    expect(mobileReply(reply(200, { ...snapshot, origin: "another" }), "status", paired).status?.qrPayload).toBeUndefined();
  });
});
