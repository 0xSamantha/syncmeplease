import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 39000 + Math.floor(Math.random() * 2000);
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const HTTP_URL = `http://127.0.0.1:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('server did not start: ' + out)), 8000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('running')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${out}`));
    });
  });
}

function client() {
  const ws = new WebSocket(WS_URL);
  const c = { ws, msgs: [], queue: [], waiters: [], closed: false };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    c.msgs.push(m);
    const i = c.waiters.findIndex((w) => w.pred(m));
    if (i >= 0) {
      const [w] = c.waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(m);
    } else {
      c.queue.push(m);
    }
  });
  ws.on('close', () => {
    c.closed = true;
  });
  c.send = (obj) => ws.send(JSON.stringify(obj));
  c.wait = (pred, label = 'message', timeout = 4000) => {
    const i = c.queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(c.queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = {
        pred,
        resolve,
        timer: setTimeout(() => {
          c.waiters.splice(c.waiters.indexOf(w), 1);
          reject(new Error(`timed out waiting for ${label}`));
        }, timeout),
      };
      c.waiters.push(w);
    });
  };
  c.waitState = (pred, label = 'state', timeout = 4000) =>
    c.wait((m) => m.type === 'state' && pred(m.state), label, timeout).then((m) => m.state);
  c.close = () => ws.close();
  return c;
}

test('SyncMePlease room sync flow', async (t) => {
  const server = await startServer();
  t.after(() => server.kill());

  const a = client();
  const b = client();
  t.after(() => {
    if (!a.closed) a.close();
    if (!b.closed) b.close();
  });

  await a.wait((m) => m.type === 'hello', 'a hello');
  await b.wait((m) => m.type === 'hello', 'b hello');
  const drain = () => {
    a.queue.length = 0;
    b.queue.length = 0;
  };

  // create + join with deduped names
  a.send({ type: 'create', name: 'Sam' });
  const created = await a.waitState((s) => s.code.length === 5, 'room created');
  const code = created.code;
  assert.equal(created.members.length, 1);

  b.send({ type: 'join', code: code.toLowerCase(), name: 'Sam' });
  const joined = await b.wait((m) => m.type === 'joined', 'b joined');
  assert.equal(joined.you.name, 'Sam (2)');
  const two = await a.waitState((s) => s.members.length === 2, 'two members');
  assert.deepEqual(two.members.map((m) => m.name), ['Sam', 'Sam (2)']);

  // first track auto-plays
  a.send({
    type: 'addVideo',
    video: { videoId: 'a5uQMwRMHcs', title: 'Track One', author: 'Artist', duration: 340 },
  });
  const playing = await b.waitState((s) => s.queue.length === 1, 'track added');
  assert.equal(playing.playing, true);
  assert.equal(playing.index, 0);
  assert.ok(playing.position >= 0 && playing.position < 1);

  // pause freezes position for everyone
  await sleep(350);
  drain();
  a.send({ type: 'pause' });
  const paused = await b.waitState((s) => !s.playing, 'paused');
  assert.ok(paused.position > 0.2 && paused.position < 1.5, `paused position ${paused.position}`);
  await sleep(300);
  const statesBefore = b.msgs.filter((m) => m.type === 'state').length;

  // seek while paused
  drain();
  a.send({ type: 'seek', position: 100 });
  const sought = await b.waitState((s) => Math.abs(s.position - 100) < 0.01, 'seek');
  assert.equal(sought.playing, false);
  assert.ok(b.msgs.filter((m) => m.type === 'state').length > statesBefore);

  // seek is clamped to duration
  drain();
  a.send({ type: 'seek', position: 9999 });
  const clamped = await b.waitState((s) => s.position > 339 && s.position <= 340, 'seek clamp');
  assert.ok(clamped.position <= 340);

  // resuming from the very end restarts the track
  drain();
  a.send({ type: 'play' });
  const restarted = await b.waitState((s) => s.playing, 'restarted');
  assert.ok(restarted.position < 1);

  // resume continues from a mid-track seek position
  drain();
  a.send({ type: 'pause' });
  await b.waitState((s) => !s.playing, 'paused again');
  drain();
  a.send({ type: 'seek', position: 120 });
  await b.waitState((s) => Math.abs(s.position - 120) < 0.01, 'seek 120');
  drain();
  a.send({ type: 'play' });
  const resumed = await b.waitState((s) => s.playing, 'resumed');
  assert.ok(resumed.position >= 120 && resumed.position < 121);

  // second track + duration discovery
  drain();
  a.send({ type: 'addVideo', video: { videoId: 'RS83aTbjZeQ', title: 'Track Two', author: 'Other', duration: 0 } });
  const twoTracks = await b.waitState((s) => s.queue.length === 2, 'second track');
  assert.equal(twoTracks.index, 0);
  const second = twoTracks.queue[1];
  assert.equal(second.duration, 0);
  b.send({ type: 'duration', itemId: second.id, duration: 338 });
  const withDuration = await a.waitState((s) => s.queue[1].duration === 338, 'duration learned');
  assert.equal(withDuration.queue[1].duration, 338);
  // repeated duration reports are ignored
  b.send({ type: 'duration', itemId: second.id, duration: 999 });

  // ended advances; stale ended messages are ignored
  drain();
  b.send({ type: 'ended', itemId: twoTracks.queue[0].id });
  const advanced = await a.waitState((s) => s.index === 1, 'advanced to track two');
  assert.equal(advanced.playing, true);
  assert.ok(advanced.position >= 0 && advanced.position < 1);
  a.send({ type: 'ended', itemId: twoTracks.queue[0].id });
  await sleep(150);
  const lastA = [...a.msgs].reverse().find((m) => m.type === 'state');
  assert.equal(lastA.state.index, 1);
  assert.equal(lastA.state.queue[1].duration, 338);

  // ending the last track stops the room at position 0
  drain();
  b.send({ type: 'ended', itemId: second.id });
  const stopped = await b.waitState((s) => s.index === 1 && !s.playing, 'queue finished');
  assert.equal(stopped.position, 0);

  // jump + remove current shifts playback to the next track
  drain();
  a.send({ type: 'addVideo', video: { videoId: 'c9oFOK2R7vs', title: 'Track Three', author: 'Third', duration: 60 } });
  const three = await b.waitState((s) => s.queue.length === 3, 'third track');
  drain();
  a.send({ type: 'jump', index: 0 });
  const jumped = await b.waitState((s) => s.index === 0 && s.playing, 'jumped');
  assert.equal(jumped.queue[0].title, 'Track One');
  drain();
  a.send({ type: 'remove', id: three.queue[0].id });
  const removed = await b.waitState((s) => s.queue.length === 2, 'removed current');
  assert.equal(removed.queue.length, 2);
  assert.equal(removed.queue[removed.index].title, 'Track Two');
  assert.equal(removed.playing, true);

  // failed (unembeddable) current track is dropped from the queue
  drain();
  b.send({ type: 'failed', itemId: removed.queue[removed.index].id });
  const failed = await a.waitState((s) => s.queue.length === 1, 'failed track removed');
  assert.equal(failed.queue.length, 1);

  // unknown room
  const c = client();
  t.after(() => c.close());
  await c.wait((m) => m.type === 'hello', 'c hello');
  c.send({ type: 'join', code: 'ZZZZZ', name: 'Nobody' });
  const err = await c.wait((m) => m.type === 'error', 'room not found');
  assert.equal(err.code, 'ROOM_NOT_FOUND');

  // member count updates on disconnect
  drain();
  b.close();
  const afterLeave = await a.waitState((s) => s.members.length === 1, 'member left');
  assert.equal(afterLeave.members[0].name, 'Sam');

  // HTTP surface
  const home = await fetch(HTTP_URL + '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  const badResolve = await fetch(HTTP_URL + '/api/resolve?input=' + encodeURIComponent('not a link'));
  assert.equal(badResolve.status, 422);
  assert.ok((await badResolve.json()).error);
  const missing = await fetch(HTTP_URL + '/nope.js');
  assert.equal(missing.status, 404);
});
