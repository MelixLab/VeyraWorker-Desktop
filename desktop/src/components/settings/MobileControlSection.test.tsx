// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MobileControlSection } from "./MobileControlSection";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }) }));

it("leaves Enable actionable with a status warning and after a rejected enable", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const body = { enabled: false, devices: [] };
  const request = vi.fn()
    .mockResolvedValueOnce({ ok: true, status: 200, body: { ...body, errorCode: "LAN_INTERFACE_CHANGED" } })
    .mockResolvedValueOnce({ ok: false, status: 409, body: { ...body, errorCode: "LAN_PROFILE_UNAVAILABLE" } })
    .mockRejectedValueOnce(new Error("transport failure"));
  vi.stubGlobal("veyra", { request });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = () => host.querySelector("button")!;
  try {
    await act(async () => root.render(<MobileControlSection />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("mobile.off");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("mobile.lanChanged");
    expect(button().textContent).toBe("mobile.enable");
    await act(async () => button().click());
    expect(request).toHaveBeenLastCalledWith("/mobile-control/enable", expect.objectContaining({ method: "POST" }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("mobile.lanProfile");
    expect(button().textContent).toBe("mobile.enable");
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(button().textContent).toBe("mobile.reload");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
