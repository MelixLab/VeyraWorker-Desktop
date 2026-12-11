# Mobile session relay

A single-process service for mirroring chat sessions. Requires Node.js 24+ with built-in `node:sqlite`; no npm install or external database required. Run `npm test` here. To run locally, set `READ_TOKEN` and `PUBLISH_TOKEN` in the process environment, then `npm start`. The listener is always `127.0.0.1` (`PORT` defaults to 8787); `DATA_DIR` defaults to `./data`.

## Wire protocol

Session/event GETs require `Authorization: Bearer <READ_TOKEN>` (or the optional control token); PUT requires `Authorization: Bearer <PUBLISH_TOKEN>`. The credentials are not interchangeable. Never send either in URLs. All reads cover all sessions: this is a single trust domain, not a multi-tenant service.

| Request | Success |
| --- | --- |
| `GET /v1/sessions` | `200 {"sessions":[{"id":"abc","title":"Hello","updatedAt":1740000000000}]}` (newest timestamp first) |
| `GET /v1/sessions/abc` | `200` with the full session below; missing session: `404` |
| `PUT /v1/sessions/abc` | `204` after committing the full JSON replacement, including messages |
| `GET /v1/events` | `200 text/event-stream`; `event: change` and `data: {"id":"abc"}` followed by a blank line, plus heartbeat comments every 15 seconds |

Example PUT body (`Content-Type: application/json`):

```json
{"id":"abc","title":"Hello","updatedAt":1740000000000,"messages":[{"role":"user","text":"Hi"},{"role":"assistant","text":"Hello"}]}
```

IDs must match the path and use 1–128 ASCII letters, digits, `_` or `-`. `updatedAt` is a nonnegative safe integer in Unix milliseconds. Bodies are limited to 1 MiB of UTF-8 JSON. Malformed payload: `400`; wrong token: `401`; oversized: `413`; wrong content type: `415`. DELETE is not supported (`405`). Last committed PUT wins, even with an older client timestamp. Each ID retains one full snapshot. An identical retry succeeds without writing another snapshot and can still notify SSE readers.

Titles may occupy at most 1,024 UTF-8 bytes as a JSON string, including quotes and escapes (`413` if exceeded). At 4,096 sessions, creating a new ID returns `409`; replacing an existing ID still works. No sessions are evicted. With a 128-byte ID, a 16-digit timestamp and JSON framing, each list entry uses under 1,210 bytes including its separator. The complete list stays under 5 MiB, below the viewer’s 8 MiB limit.

Use an SSE client that can set the Authorization header (native browser `EventSource` cannot). On each connection/reconnection open the stream first, fetch the list and reconcile details, processing any changes received during the fetch. Events are invalidations, not a replay log. Slow clients are disconnected; reconnect with backoff.

### Generated image previews

Detail messages have shape `{role,text,images?:string[]}`. SSE contains only the changed ID; fetch its detail to get previews. Only `generate_image` tool results are projected as assistant messages, never tool output text, arguments, billing fields, paths, reasoning or general attachments. The publisher considers the latest four image slots per snapshot. The relay accepts at most four assistant previews total, each a canonical `data:image/png;base64,...` URL (≤128 KiB decoded). Supported PNGs are 8-bit non-interlaced grayscale or RGB, with or without alpha, at most 2,048 pixels per side and 1,048,576 pixels total; metadata, palettes, animation, corrupt data and other formats are not forwarded. Larger and unsupported results remain on desktop; no URL or download fallback. The existing 1 MiB snapshot cap still applies.

## Optional desktop control

Set `CONTROL_TOKEN` to a third independent random bearer secret on the relay and restart it. Give this token only to the trusted controller: it can read every mirrored session and submit prompts. On **one** desktop per relay, keep `MEOW_MOBILE_RELAY_URL` (HTTPS) and `MEOW_MOBILE_PUBLISH_TOKEN`, add `MEOW_MOBILE_CONTROL_ENABLED=1`, and restart the desktop. No inbound desktop port or control token on the desktop is needed.

`POST /v1/commands`, `Content-Type: application/json`, `Authorization: Bearer <CONTROL_TOKEN>`:

```json
{"type":"create","requestId":"25f73605-faa7-471d-a34f-54f6ef9c5252"}
```
```json
{"type":"send","requestId":"51bc4c1c-f547-4710-b085-62dbd5833da6","sessionId":"<returned sessionId>","text":"Summarize this project"}
```

Create opens a background session without switching the desktop and optionally accepts initial `text`. Send takes a nonblank prompt (max 65,536 UTF-16 units) for an exact, open, idle main session. Busy or closed targets are rejected, never redirected to the foreground. A `200 {"sessionId":"…"}` means the desktop accepted the command, not that a turn finished. Approvals remain on the desktop. To request an image, use an ordinary prompt, e.g. `Generate one image of a red kite over the sea`. There is no phone-side generation endpoint or special command: the desktop agent must have the generation tool and an available, authorized provider, and normal approvals, model limits (1–4 images per call) and provider charges apply. A read-only subscriber cannot initiate a turn.

The desktop waits in `GET /v1/commands/poll` (20 s, `204` if idle) and posts `{requestId,sessionId}` or `{requestId,error:true}` to `/v1/commands/ack`, both with publish authorization. Without a waiting desktop the relay returns `503`, not a queued job. A duplicate dispatched UUID or desktop rejection returns `409`; a missing acknowledgement after 30 s returns `504`. **Do not automatically retry** on timeouts/disconnects: inspect the session before taking further action. SQLite retains dispatched UUIDs across restarts; no command body is stored by the broker.

## Production deployment (Linux)

1. Install a supported, patched Node at `/usr/bin/node` (or adjust `ExecStart`). Copy `server.mjs` to root-owned `/opt/mobile-relay/`. Use a local filesystem for SQLite, and only one relay process per data directory so event notifications reach every subscriber.
2. As root, create `/etc/mobile-relay.env` on first installation with two independent random secrets, readable only by root:
   ```sh
   (umask 077; printf 'READ_TOKEN=%s\nPUBLISH_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > /etc/mobile-relay.env)
   ```
   Deliver only the read secret to the viewer and only the publish secret to the publisher via secure storage. To rotate, replace the affected secret and restart the relay (this closes existing streams). Don't commit credentials, log authorization headers or enable request-body logging.
3. Copy `deploy/mobile-relay.service` to `/etc/systemd/system/`, run `systemctl daemon-reload` then `systemctl enable --now mobile-relay`. The unit uses a dynamic unprivileged user and private `/var/lib/mobile-relay` state.
4. Point a DNS hostname at the host. Replace `relay.example.com` in `deploy/Caddyfile` with that hostname and install the site in your Caddy configuration. Validate and reload Caddy. Allow inbound 80/443 for certificate management and HTTPS; do not forward the relay port. Clients must use **HTTPS**, including for SSE. Check the deployment with `curl -N -H "Authorization: Bearer $READ_TOKEN" https://YOUR-HOST/v1/events` on a trusted machine; expect comment frames without waiting for a publish.

## Durability and recovery

`relay.sqlite` uses WAL and FULL synchronous commits. The `sessions` table holds one row per ID. Before upgrading a history-based database, back up the state directory. On startup the relay transactionally copies the snapshots referenced by `current` and drops the old tables. If current sessions exceed the new count or title limit, startup fails and the migration rolls back rather than truncating conversations. Resolve those limits before retrying. Freed SQLite pages are reusable; the database file need not shrink immediately. Monitor free space, restrict state and backup access, and use encrypted storage where required: the DB contains plaintext conversations. For a consistent backup, stop the service, copy the **entire state directory** including any WAL sidecars to protected storage, then restart. Restore a backup as a complete directory with the service stopped, preserving ownership and permissions; do not mix files from different backups. Verify the restored list and a known session before reopening access.
