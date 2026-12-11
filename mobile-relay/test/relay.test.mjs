import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRelay } from '../server.mjs';

const readToken = 'r'.repeat(40), publishToken = 'p'.repeat(40);
const session = { id: 'one', title: 'First', updatedAt: 100, messages: [{ role: 'user', text: 'Hi' }] };
async function fixture(t, controlToken) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mobile-relay-'));
  let server, url;
  async function start() {
    server = createRelay({ readToken, publishToken, controlToken, dataDir, heartbeatMs: 25 });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}/v1`;
  }
  function stop() { return new Promise(r => { server.close(r); server.closeAllConnections(); }); }
  t.after(async () => { await stop(); rmSync(dataDir, { recursive: true, force: true }); });
  await start();
  function request(path, token = readToken, method = 'GET', body) {
    return fetch(url + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body });
  }
  return { dataDir, request, put: s => request('/sessions/one', publishToken, 'PUT', JSON.stringify(s)), restart: async () => { await stop(); await start(); } };
}

test('legacy migration is atomic and keeps only pointed-to snapshots', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mobile-relay-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dataDir, 'relay.sqlite'));
  try {
    db.exec(`CREATE TABLE history(revision INTEGER PRIMARY KEY,id TEXT,title TEXT,updatedAt INTEGER,messages TEXT);
      CREATE TABLE current(id TEXT PRIMARY KEY,revision INTEGER REFERENCES history(revision));
      INSERT INTO history VALUES (1,'one','old',20,'[]'),(2,'one','current',10,'[]'),(3,'two','other',30,'[]');
      INSERT INTO current VALUES ('one',2),('two',3)`);
    const title = db.prepare('UPDATE history SET title=? WHERE revision=2');
    title.run('x'.repeat(1024));
    const start = () => createRelay({ readToken, publishToken, dataDir });
    assert.throws(start, /Encoded title/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM history').get().n, 3);
    title.run('a\0b');
    const server = start();
    await new Promise(r => server.close(r));
    assert.deepEqual(db.prepare('SELECT title FROM sessions ORDER BY id').all().map(s => JSON.parse(s.title)), ['a\0b','other']);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(s => s.name), ['sessions']);
  } finally { db.close(); }
});

test('roles, method restrictions and invalid requests', async t => {
  assert.throws(() => createRelay({ readToken, publishToken: readToken }));
  const {request, put} = await fixture(t);
  for (const path of ['/events','/sessions','/sessions/one']) {
    assert.equal((await request(path, publishToken)).status, 401);
    assert.equal((await request(path, '')).status, 401);
  }
  assert.equal((await request('/sessions/one', readToken, 'PUT')).status, 401);
  assert.equal((await request('/sessions/one', publishToken, 'DELETE')).status, 405);
  for (const patch of [{ id: 'two' }, { updatedAt: 1.5 }, { title: null }, { messages: [{role:'system',text:'x'}] }])
    assert.equal((await put({...session,...patch})).status, 400);
  assert.equal((await request('/sessions/one', publishToken,'PUT','{')).status, 400);
  assert.equal((await put({...session,title:'x'.repeat(1024*1024)})).status, 413);
  assert.equal((await request('/sessions/one')).status, 404);
  assert.deepEqual(await (await request('/sessions')).json(), {sessions:[]});
});

test('invalid image fields are rejected, not persisted as arbitrary URLs', async t => {
  const f = await fixture(t);
  for (const images of ['file:///secret', null, ['https://example.com/a.png'], ['data:image/svg+xml;base64,PHN2Zz4='], ['data:image/png;base64,iVBORw0KGgo='], Array(5).fill('x'), ['data:image/png;base64,'+'A'.repeat(180000)]]) {
    assert.equal((await f.put({...session,messages:[{role:'assistant',text:'',images}]})).status, 400);
  }
  assert.equal((await f.request('/sessions/one')).status, 404);
});

test('replacement and retries keep one snapshot per id across restart', async t => {
  const f = await fixture(t);
  const next = {...session, updatedAt: 50, title: 'a\0b\ud800🙂', messages: [{role:'assistant',text:'Hello'}]};
  const other = {...session, id:'two'};
  assert.equal((await f.request('/sessions/two', publishToken, 'PUT', JSON.stringify(other))).status, 204);
  for (const s of [session,next,next]) assert.equal((await f.put(s)).status, 204);
  await f.restart();
  assert.deepEqual(await (await f.request('/sessions/one')).json(), next);
  assert.deepEqual(await (await f.request('/sessions/two')).json(), other);
  assert.deepEqual(await (await f.request('/sessions')).json(), {sessions:[other,next].map(({messages,...row}) => row)});
  const db = new DatabaseSync(join(f.dataDir,'relay.sqlite'), {readOnly:true});
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 2);
    const version = () => db.prepare('PRAGMA data_version').get().data_version;
    const before = version();
    assert.equal((await f.put(next)).status, 204);
    assert.equal(version(), before);
  } finally { db.close(); }
});

test('list bounds include escaping; existing sessions remain writable at capacity', async t => {
  const f = await fixture(t);
  const title = '\0'.repeat(170) + 'xx'; // 1024 bytes with JSON quotes and escapes
  assert.equal((await f.put({...session,title:title+'é'})).status, 413);
  const db = new DatabaseSync(join(f.dataDir,'relay.sqlite'));
  try {
    db.exec('BEGIN');
    const seed = db.prepare('INSERT INTO sessions VALUES (?,?,?,?)');
    for (let i=1;i<4096;i++) seed.run(String(i).padStart(128,'x'), JSON.stringify(title), Number.MAX_SAFE_INTEGER, '[]');
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.equal((await f.put({...session,title})).status, 204);
  assert.equal((await f.request('/sessions/two', publishToken, 'PUT', JSON.stringify({...session,id:'two'}))).status, 409);
  assert.equal((await f.put({...session,title,updatedAt:101})).status, 204);
  const body = await (await f.request('/sessions')).text();
  assert.ok(Buffer.byteLength(body) < 8*1024*1024);
  assert.equal(JSON.parse(body).sessions.length, 4096);
});

test('authorized command waits for matching desktop ACK; dispatch IDs survive restart', async t => {
  const control = 'c'.repeat(40), f = await fixture(t, control);
  const cmd = {type:'send', sessionId:'one', text:'hello', requestId:crypto.randomUUID()};
  const submit = token => f.request('/commands', token, 'POST', JSON.stringify(cmd));
  const ack = body => f.request('/commands/ack', publishToken, 'POST', JSON.stringify(body));
  assert.equal((await f.request('/sessions', control)).status, 200);
  assert.equal((await submit(readToken)).status, 401);
  assert.equal((await submit(publishToken)).status, 401);
  assert.equal((await submit(control)).status, 503);
  const poll = f.request('/commands/poll', publishToken);
  // GET crosses the same listener after starting the poll.
  await f.request('/sessions', control);
  let done = false;
  const result = submit(control).then(r => { done = true; return r; });
  assert.deepEqual(await (await poll).json(), cmd);
  assert.equal((await ack({...cmd, sessionId:'two'})).status, 400);
  assert.equal(done, false);
  assert.equal((await ack(cmd)).status, 204);
  assert.deepEqual(await (await result).json(), {sessionId:'one'});
  await f.restart();
  assert.equal((await submit(control)).status, 409);
});

test('SSE heartbeat and committed change notification', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const res = await f.request('/events');
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body.getReader();
  let frames = '';
  async function until(s) { while (!frames.includes(s)) { const {value,done} = await reader.read(); assert.ok(!done); frames += Buffer.from(value).toString(); } }
  try { await until(': heartbeat\n\n'); assert.equal((await f.put(session)).status,204); await until('event: change\ndata: {"id":"one"}\n\n'); }
  finally { await reader.cancel(); }
});
