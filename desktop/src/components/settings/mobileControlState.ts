export interface Status {
  enabled: boolean;
  origin?: string;
  qrPayload?: string;
  expiresAt?: number | string;
  devices: { fingerprint: string; approved: boolean }[];
}

export type Action = "status" | "enable" | "disable" | "issue" | "confirm" | "revoke";
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const errorKeys = new Map([
  ["LAN_PROFILE_UNAVAILABLE", "lanProfile"],
  ["LAN_INTERFACE_CHANGED", "lanChanged"],
  ["LAN interface changed. Enable again to reconnect.", "lanChanged"],
  ["Cannot start mobile control. Check the private LAN adapter, port 8790 and bundled runtime.", "cannotStart"],
  ["A separately configured relay is active.", "externalRelay"],
  ["Unauthorized.", "unauthorized"],
  ["Invalid device request.", "rejected"],
  ["Unsupported mobile control request.", "rejected"],
  ["Mobile control request rejected.", "rejected"],
]);

// Unlike api(), keep the authenticated bridge's body on non-2xx: a rejected
// mutation can still carry the authoritative snapshot needed for recovery.
export function mobileReply(reply: unknown, action: Action, previous?: Status): { status?: Status; error: string } {
  const unknown = { error: "mobile.unavailable" };
  if (!record(reply) || !record(reply.body)) return unknown;
  const body = reply.body;
  if (reply.status === 401 || reply.status === 403) return { error: "mobile.unauthorized" };
  const err = body.error;
  const reason = [body.errorCode, body.code, record(err) && err.code, record(err) ? err.message : err]
    .map(value => typeof value === "string" && errorKeys.get(value)).find(Boolean);
  const error = reason ? `mobile.${reason}` : err || body.errorCode || !reply.ok ? "mobile.rejected" : "";
  if (reply.ok !== true && !(reply.ok === false && [400, 405, 409].includes(Number(reply.status)))) return unknown;
  if (typeof body.enabled !== "boolean" || !Array.isArray(body.devices) || !body.devices.every(d =>
    record(d) && typeof d.fingerprint === "string" && typeof d.approved === "boolean")) return unknown;
  if (!body.enabled) return { status: { enabled: false, devices: [] }, error };
  const origin = typeof body.origin === "string" ? body.origin : undefined;
  let qrPayload = typeof body.qrPayload === "string" ? body.qrPayload : undefined;
  let expiresAt = typeof body.expiresAt === "number" || typeof body.expiresAt === "string" ? body.expiresAt : undefined;
  if (error) { qrPayload = undefined; expiresAt = undefined; }
  else if (action !== "issue" && action !== "enable" && !qrPayload && previous?.enabled && previous.origin === origin &&
      (expiresAt == null || expiresAt === previous.expiresAt)) {
    qrPayload = previous.qrPayload;
    expiresAt = previous.expiresAt;
  }
  return { status: { enabled: true, devices: body.devices, origin, qrPayload, expiresAt }, error };
}
