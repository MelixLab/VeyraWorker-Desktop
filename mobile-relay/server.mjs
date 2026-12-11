import http from 'node:http';
import { crc32, inflateSync } from 'node:zlib';

// A deliberately small PNG subset, not a generic URL or image decoder. No
// ancillary chunks (EXIF, text, profiles, animations), palettes or trailing data.
export const MAX_IMAGE_BYTES = 128 * 1024;
export const MAX_IMAGES = 4;
export const PNG_PREFIX = 'data:image/png;base64,';
export function safeRaster(url) {
  if (typeof url !== 'string' || url.length > PNG_PREFIX.length + 4 * Math.ceil(MAX_IMAGE_BYTES / 3) || !url.startsWith(PNG_PREFIX)) return false;
  const encoded = url.slice(PNG_PREFIX.length);
  const png = Buffer.from(encoded, 'base64');
  if (png.length > MAX_IMAGE_BYTES || png.length < 57 || png.toString('base64') !== encoded || png.readBigUInt64BE() !== 0x89504e470d0a1a0an) return false;
  let stride, height;
  const chunks = [];
  for (let off = 8; off + 12 <= png.length;) {
    const len = png.readUInt32BE(off), end = off + 8 + len;
    if (end + 4 > png.length || crc32(png.subarray(off + 4, end)) !== png.readUInt32BE(end)) return false;
    const type = png.toString('latin1', off + 4, off + 8), data = png.subarray(off + 8, end);
    if (off === 8) {
      if (type !== 'IHDR' || len !== 13) return false;
      const width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      const channels = ({0:1, 2:3, 4:2, 6:4})[data[9]];
      if (!channels || !width || !height || width > 2048 || height > 2048 || width * height > 1048576 || data[8] !== 8 || data[10] || data[11] || data[12]) return false;
      stride = 1 + width * channels;
    } else if (type === 'IDAT') {
      if (chunks.length >= 128) return false;
      chunks.push(data);
    } else if (type === 'IEND' && !len && end + 4 === png.length && chunks.length) {
      try {
        const compressed = Buffer.concat(chunks);
        const { buffer, engine } = inflateSync(compressed, {maxOutputLength: stride * height, info:true});
        if (buffer.length !== stride * height || engine.bytesWritten !== compressed.length) return false;
        for (let i = 0; i < buffer.length; i += stride) if (buffer[i] > 4) return false;
        return true;
      } catch { return false; }
    } else return false;
    off = end + 4;
  }
  return false;
}
import { createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const digest = s => createHash('sha256').update(s).digest();
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxSessions = 4096, maxTitleBytes = 1024;
function encodeTitle(title) {
  const encoded = JSON.stringify(title);
  if (Buffer.byteLength(encoded) > maxTitleBytes) throw new RequestError(413, 'Encoded title exceeds 1024 bytes');
  return encoded;
}
class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new RequestError(415, 'Expected application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > 1024 * 1024) throw new RequestError(413, 'Body exceeds 1 MiB');
    chunks.push(chunk);
  }
  let s;
  try { s = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new RequestError(400, 'Invalid UTF-8 JSON'); }
  return s;
}
async function readSession(req, id) {
  const s = await readJson(req);
  if (s?.id !== id || typeof s.title !== 'string' || !Number.isSafeInteger(s.updatedAt) || s.updatedAt < 0 ||
      !Array.isArray(s.messages) || !s.messages.every(m => ['user','assistant'].includes(m?.role) && typeof m.text === 'string'))
    throw new RequestError(400, 'Invalid session or mismatched id');
  let count = 0;
  const messages = s.messages.map(({role,text,images}) => {
    if (images === undefined) return {role,text};
    if (role !== 'assistant' || !Array.isArray(images) || (count += images.length) > MAX_IMAGES || !images.every(safeRaster))
      throw new RequestError(400, 'Invalid image preview');
    return {role,text,images};
  });
  return { id, title: s.title, updatedAt: s.updatedAt, messages };
}

export function createRelay({ readToken, publishToken, controlToken, dataDir, heartbeatMs = 15000 }) {
  if (![readToken,publishToken].every(t => typeof t === 'string' && /^[A-Za-z0-9._~+/=-]{32,512}$/.test(t)) || readToken === publishToken)
    throw new Error('Configure two distinct 32–512 character bearer tokens');
  if (controlToken !== undefined && (typeof controlToken !== 'string' || !/^[A-Za-z0-9._~+/=-]{32,512}$/.test(controlToken) || [readToken,publishToken].includes(controlToken))) throw new Error('Invalid CONTROL_TOKEN');
  const controller = controlToken && digest(controlToken);
  const reader = digest(readToken), publisher = digest(publishToken);
  // Embedded relay is a transient mirror of the sidecar's canonical sessions.
  if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dataDir === ':memory:' ? dataDir : resolve(dataDir, 'relay.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, title TEXT NOT NULL, updatedAt INTEGER NOT NULL, messages TEXT NOT NULL)');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='current'").get()) {
      if (db.prepare('SELECT count(*) AS n FROM current').get().n > maxSessions) throw new Error('Too many legacy sessions');
      // Read legacy TEXT as bytes to preserve embedded NULs across the binding.
      const legacy = db.prepare('SELECT h.id, CAST(h.title AS BLOB) AS title, h.updatedAt, h.messages FROM current c JOIN history h ON c.revision=h.revision');
      const copy = db.prepare('INSERT INTO sessions VALUES (?,?,?,?)');
      for (const row of legacy.iterate()) copy.run(row.id, encodeTitle(Buffer.from(row.title).toString('utf8')), row.updatedAt, row.messages);
      db.exec('DROP TABLE current; DROP TABLE history');
    }
    db.exec('COMMIT');
  } catch (e) { db.close(); throw e; } // Closing rolls back an incomplete migration.
  const save = db.prepare(`INSERT INTO sessions VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    title=excluded.title, updatedAt=excluded.updatedAt, messages=excluded.messages
    WHERE title<>excluded.title OR updatedAt<>excluded.updatedAt OR messages<>excluded.messages`);
  const exists = db.prepare('SELECT 1 FROM sessions WHERE id=?');
  const count = db.prepare('SELECT count(*) AS n FROM sessions');
  const list = db.prepare('SELECT id,title,updatedAt FROM sessions ORDER BY updatedAt DESC,id');
  const get = db.prepare('SELECT * FROM sessions WHERE id=?');
  // Persist dispatch IDs (not prompts): losing the ACK must never replay work.
  if (controller) db.exec('CREATE TABLE IF NOT EXISTS dispatched(requestId TEXT PRIMARY KEY)');
  let poll, pending;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const clients = new Set();
  function broadcast(frame) {
    for (const res of clients) if (!res.write(frame)) { clients.delete(res); res.destroy(); }
  }
  const timer = setInterval(() => broadcast(': heartbeat\n\n'), heartbeatMs).unref();
  const server = http.createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    function json(status, body) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    }
    try {
      const path = req.url.split('?')[0];
      const item = path.match(/^\/v1\/sessions\/([^/]+)$/);
      const supplied = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const authorized = hash => supplied && hash && timingSafeEqual(digest(supplied), hash);
      if (['/v1/commands','/v1/commands/poll','/v1/commands/ack'].includes(path)) {
        if (!controller) throw new RequestError(503, 'Control disabled');
        const isPoll = path.endsWith('/poll'), isAck = path.endsWith('/ack');
        if (req.method !== (isPoll ? 'GET' : 'POST')) throw new RequestError(405, 'Method not allowed');
        if (!authorized(isPoll || isAck ? publisher : controller)) throw new RequestError(401, 'Unauthorized');
        if (isPoll) {
          if (poll || pending) throw new RequestError(409, 'Busy');
          poll = res;
          const timeout = setTimeout(() => { if (poll === res) { poll = undefined; res.writeHead(204).end(); } }, 20000);
          res.once('close', () => { clearTimeout(timeout); if (poll === res) poll = undefined; });
          return;
        }
        const cmd = await readJson(req);
        if (!cmd || typeof cmd.requestId !== 'string' || !uuid.test(cmd.requestId)) throw new RequestError(400, 'Expected UUID');
        cmd.requestId = cmd.requestId.toLowerCase();
        if (isAck) {
          if (!pending || pending.cmd.requestId !== cmd.requestId) throw new RequestError(409, 'No matching command');
          if (cmd.error !== true && (typeof cmd.sessionId !== 'string' || !idPattern.test(cmd.sessionId) || (pending.cmd.type === 'send' && cmd.sessionId !== pending.cmd.sessionId))) throw new RequestError(400, 'Invalid acknowledgement');
          pending.finish(cmd.error === true ? 409 : 200, cmd.error === true ? {error:'Desktop rejected command'} : {sessionId:cmd.sessionId});
          return res.writeHead(204).end();
        }
        if (!['create','send'].includes(cmd.type) || Object.keys(cmd).some(k => !['type','requestId','sessionId','text'].includes(k)) ||
            (cmd.type === 'create' ? cmd.sessionId !== undefined : typeof cmd.sessionId !== 'string' || !idPattern.test(cmd.sessionId) || cmd.text === undefined) ||
            (cmd.text !== undefined && (typeof cmd.text !== 'string' || !cmd.text.trim() || cmd.text.length > 65536))) throw new RequestError(400, 'Invalid command');
        if (db.prepare('SELECT 1 FROM dispatched WHERE requestId=?').get(cmd.requestId)) throw new RequestError(409, 'Already dispatched; check session');
        if (!poll || poll.destroyed || pending) throw new RequestError(503, 'Desktop unavailable');
        db.prepare('INSERT INTO dispatched VALUES (?)').run(cmd.requestId);
        const desktop = poll; poll = undefined;
        const finish = (status, body) => { clearTimeout(timeout); pending = undefined; if (!res.destroyed) json(status, body); };
        const timeout = setTimeout(() => finish(504, {error:'Outcome unknown; check session'}), 30000);
        pending = {cmd, finish};
        desktop.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(cmd));
        return;
      }
      if (!item && !['/v1/events','/v1/sessions'].includes(path)) throw new RequestError(404, 'Not found');
      const put = item && req.method === 'PUT';
      if (req.method !== 'GET' && !put) { res.setHeader('Allow', item ? 'GET, PUT' : 'GET'); throw new RequestError(405, 'Method not allowed'); }
      if (!(put ? authorized(publisher) : authorized(reader) || authorized(controller))) {
        res.setHeader('WWW-Authenticate', 'Bearer'); throw new RequestError(401, 'Unauthorized');
      }
      if (path === '/v1/events') {
        if (clients.size >= 128) throw new RequestError(503, 'Stream capacity reached');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
        res.write(': connected\n\n'); clients.add(res); res.on('close', () => clients.delete(res)); return;
      }
      if (!item) return json(200, { sessions: list.all().map(s => ({ ...s, title: JSON.parse(s.title) })) });
      const id = item[1];
      if (!idPattern.test(id)) throw new RequestError(400, 'Invalid id');
      if (!put) {
        const s = get.get(id);
        if (!s) throw new RequestError(404, 'Session not found');
        return json(200, { ...s, title: JSON.parse(s.title), messages: JSON.parse(s.messages) });
      }
      const s = await readSession(req, id);
      db.exec('BEGIN IMMEDIATE');
      try {
        const title = encodeTitle(s.title);
        if (!exists.get(id) && count.get().n >= maxSessions) throw new RequestError(409, 'Session capacity reached');
        save.run(id, title, s.updatedAt, JSON.stringify(s.messages));
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      broadcast(`event: change\ndata: ${JSON.stringify({id})}\n\n`);
      res.writeHead(204); res.end();
    } catch (e) {
      if (!(e instanceof RequestError)) console.error('Relay request failed:', e.code ?? 'internal error');
      if (!req.complete) res.setHeader('Connection', 'close');
      json(e instanceof RequestError ? e.status : 500, { error: e instanceof RequestError ? e.message : 'Internal error' });
    }
  });
  server.once('close', () => { clearInterval(timer); pending?.finish(503, {error:'Relay closed'}); db.close(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const server = createRelay({ readToken: process.env.READ_TOKEN, publishToken: process.env.PUBLISH_TOKEN, controlToken: process.env.CONTROL_TOKEN,
    dataDir: resolve(process.env.DATA_DIR ?? 'data') });
  server.listen(port, '127.0.0.1');
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => { server.close(); server.closeAllConnections(); });
}
