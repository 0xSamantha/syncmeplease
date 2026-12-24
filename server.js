import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomInt } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const execFileAsync = promisify(execFile);
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_QUEUE = 200;
const MAX_MEMBERS = 60;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const AUDIO_FORMAT = 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio';
const AUDIO_CACHE_DIR = path.join(__dirname, '.audio-cache');
const AUDIO_CACHE_MAX_FILES = 40;
const audioDownloads = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function parseVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  let u;
  try {
    u = new URL(s.includes('//') ? s : 'https://' + s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.split('/')[1] || '';
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  }
  return null;
}

function parseDuration(str) {
  if (!str) return 0;
  const parts = String(str).split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

async function resolveVideo(input) {
  const videoId = parseVideoId(input);
  if (!videoId) return { error: 'That doesn’t look like a YouTube link.' };
  const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    'https://www.youtube.com/watch?v=' + videoId
  )}&format=json`;
  let r;
  try {
    r = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { error: 'Couldn’t reach YouTube. Check your connection and try again.' };
  }
  if (!r.ok) {
    return { error: 'That video couldn’t be found (it may be private, removed, or unplayable in embeds).' };
  }
  const data = await r.json().catch(() => null);
  if (!data || !data.title) return { error: 'That video couldn’t be found.' };
  return {
    video: {
      videoId,
      title: cleanText(data.title, 140),
      author: cleanText(data.author_name || '', 80),
      duration: 0,
      thumb: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    },
  };
}

async function searchYouTube(query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&gl=US`;
  const r = await fetch(url, {
    headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(9000),
  });
  if (!r.ok) throw new Error('YouTube search failed');
  const html = await r.text();
  const m =
    html.match(/var ytInitialData = (\{.+?\});<\/script>/s) ||
    html.match(/ytInitialData"\]\s*=\s*(\{.+?\});/s);
  if (!m) return [];
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return [];
  }
  const out = [];
  const seen = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x);
      return;
    }
    if (o.videoRenderer) {
      const v = o.videoRenderer;
      const id = v.videoId;
      const title =
        (v.title && v.title.runs && v.title.runs.map((x) => x.text).join('')) ||
        (v.title && v.title.simpleText) ||
        '';
      if (
        id &&
        /^[A-Za-z0-9_-]{11}$/.test(id) &&
        title &&
        !seen.has(id) &&
        !v.upcomingEventData &&
        v.lengthText
      ) {
        seen.add(id);
        out.push({
          videoId: id,
          title: cleanText(title, 140),
          author: cleanText(
            (v.ownerText && v.ownerText.runs && v.ownerText.runs[0] && v.ownerText.runs[0].text) ||
              (v.longBylineText && v.longBylineText.runs && v.longBylineText.runs[0] && v.longBylineText.runs[0].text) ||
              '',
            80
          ),
          duration: parseDuration(v.lengthText.simpleText),
          thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        });
      }
    }
    for (const k in o) walk(o[k]);
  };
  walk(data);
  return out.slice(0, 24);
}

/* ------------------------------- audio ------------------------------- */

// Audio-only playback: yt-dlp downloads the best m4a/audio stream into a local cache and
// the server streams that file with HTTP Range support. Downloading through yt-dlp (rather
// than handing clients a googlevideo URL) avoids IP-bound/expiring URLs and bot checks on
// direct fetches, and gives every device — including iPhone — a plain same-origin media file.

function ensureAudioCacheDir() {
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
}

function audioTypeForExt(ext) {
  if (ext === 'webm' || ext === 'opus') return 'audio/webm';
  if (ext === 'mp3') return 'audio/mpeg';
  return 'audio/mp4';
}

function findCachedAudio(videoId) {
  for (const ext of ['m4a', 'mp4', 'webm', 'opus', 'mp3', 'aac']) {
    const file = path.join(AUDIO_CACHE_DIR, `${videoId}.${ext}`);
    try {
      const st = fs.statSync(file);
      if (st.size > 0) return { file, size: st.size, type: audioTypeForExt(ext) };
    } catch {}
  }
  return null;
}

function pruneAudioCache() {
  try {
    const entries = fs
      .readdirSync(AUDIO_CACHE_DIR)
      .map((name) => {
        const file = path.join(AUDIO_CACHE_DIR, name);
        try {
          const st = fs.statSync(file);
          return { file, mtime: st.mtimeMs, partial: name.endsWith('.part') || name.endsWith('.ytdl') };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const complete = entries.filter((e) => !e.partial).sort((x, y) => y.mtime - x.mtime);
    complete.forEach((f, i) => {
      if (i >= AUDIO_CACHE_MAX_FILES) {
        try {
          fs.unlinkSync(f.file);
        } catch {}
      }
    });
    for (const e of entries) {
      if (e.partial && Date.now() - e.mtime > 60 * 60 * 1000) {
        try {
          fs.unlinkSync(e.file);
        } catch {}
      }
    }
  } catch {}
}

function ensureAudioFile(videoId) {
  const cached = findCachedAudio(videoId);
  if (cached) return Promise.resolve(cached);
  if (audioDownloads.has(videoId)) return audioDownloads.get(videoId);
  const task = (async () => {
    ensureAudioCacheDir();
    const outTemplate = path.join(AUDIO_CACHE_DIR, `${videoId}.%(ext)s`);
    const { stdout } = await execFileAsync(
      YTDLP,
      [
        '--no-warnings',
        '--no-playlist',
        '--no-progress',
        '-f',
        AUDIO_FORMAT,
        '-o',
        outTemplate,
        '--print',
        'after_move:filepath',
        '--',
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      { timeout: 180000, maxBuffer: 1024 * 1024 }
    );
    const printed = String(stdout)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    let file = printed && printed.startsWith(AUDIO_CACHE_DIR) ? printed : '';
    if (!file || !fs.existsSync(file)) {
      const found = findCachedAudio(videoId);
      if (found) return found;
      throw new Error('yt-dlp did not produce an audio file');
    }
    const st = fs.statSync(file);
    if (!st.size) throw new Error('empty audio file');
    pruneAudioCache();
    return { file, size: st.size, type: audioTypeForExt(path.extname(file).slice(1).toLowerCase()) };
  })();
  audioDownloads.set(videoId, task);
  return task.finally(() => audioDownloads.delete(videoId));
}

function warmNextAudio(room) {
  const next = room.queue[room.index + 1];
  if (!next) return;
  if (audioDownloads.has(next.videoId)) return;
  if (findCachedAudio(next.videoId)) return;
  ensureAudioFile(next.videoId).catch(() => {});
}

async function handleAudio(req, res, videoId) {
  let info;
  try {
    info = await ensureAudioFile(videoId);
  } catch {
    if (!res.headersSent && !res.destroyed) json(res, 502, { error: 'Could not get audio for this video.' });
    return;
  }
  const total = info.size;
  const headers = {
    'content-type': info.type,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=86400',
  };
  let start = 0;
  let end = total - 1;
  let status = 200;
  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') {
        const n = Number(m[2]);
        start = Math.max(0, total - n);
      } else {
        start = Number(m[1]);
        if (m[2] !== '') end = Math.min(total - 1, Number(m[2]));
      }
      if (!Number.isFinite(start) || start < 0 || start >= total) {
        res.writeHead(416, { 'content-range': `bytes */${total}` });
        return res.end();
      }
      if (!Number.isFinite(end) || end >= total) end = total - 1;
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${total}`;
    }
  }
  headers['content-length'] = String(end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(info.file, { start, end });
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {}
  });
  res.on('close', () => {
    try {
      stream.destroy();
    } catch {}
  });
  stream.pipe(res);
}

/* ------------------------------- rooms ------------------------------- */

const rooms = new Map();
const uid = () => randomBytes(6).toString('base64url');

function newCode() {
  let code = '';
  for (let i = 0; i < 5; i++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
  return rooms.has(code) ? newCode() : code;
}

function newRoom() {
  const code = newCode();
  const room = {
    code,
    queue: [],
    index: -1,
    playing: false,
    position: 0,
    updatedAt: Date.now(),
    clients: new Set(),
    cleanupTimer: null,
  };
  rooms.set(code, room);
  return room;
}

function curPos(room) {
  const now = Date.now();
  return room.playing && room.index >= 0 ? room.position + (now - room.updatedAt) / 1000 : room.position;
}

function advance(room) {
  if (room.index + 1 < room.queue.length) {
    room.index += 1;
    room.position = 0;
    room.updatedAt = Date.now();
  } else {
    room.playing = false;
    room.position = 0;
    room.updatedAt = Date.now();
  }
}

function stateFor(room) {
  const now = Date.now();
  return {
    code: room.code,
    queue: room.queue,
    index: room.index,
    playing: room.playing,
    position: curPos(room),
    serverTime: now,
    members: [...room.clients].map((c) => ({ id: c.meta.id, name: c.meta.name })),
  };
}

function broadcast(room) {
  if (!rooms.has(room.code)) return;
  warmNextAudio(room);
  const msg = JSON.stringify({ type: 'state', state: stateFor(room) });
  for (const c of room.clients) {
    if (c.readyState === WebSocket.OPEN) c.send(msg);
  }
}

function sendTo(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function leaveRoom(ws) {
  const room = ws.meta.room;
  if (!room) return;
  room.clients.delete(ws);
  ws.meta.room = null;
  if (room.clients.size === 0) {
    if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    room.cleanupTimer = setTimeout(() => {
      if (room.clients.size === 0) rooms.delete(room.code);
    }, ROOM_TTL_MS);
  } else {
    broadcast(room);
  }
}

function uniqueName(room, wanted) {
  const base = cleanText(wanted, 20) || 'Guest';
  const taken = new Set([...room.clients].map((c) => c.meta.name));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base} (${i})`)) i += 1;
  return `${base} (${i})`;
}

function joinRoom(ws, code, name) {
  code = String(code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    return sendTo(ws, {
      type: 'error',
      code: 'ROOM_NOT_FOUND',
      message: 'That room doesn’t exist or has expired. Check the code and try again.',
    });
  }
  if (ws.meta.room === room) return;
  if (ws.meta.room) leaveRoom(ws);
  if (room.clients.size >= MAX_MEMBERS) {
    return sendTo(ws, { type: 'error', code: 'ROOM_FULL', message: 'That room is full.' });
  }
  ws.meta.name = uniqueName(room, name);
  ws.meta.room = room;
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  room.clients.add(ws);
  sendTo(ws, { type: 'joined', you: { id: ws.meta.id, name: ws.meta.name }, state: stateFor(room) });
  broadcast(room);
}

function createRoomFor(ws, name) {
  if (ws.meta.room) leaveRoom(ws);
  const room = newRoom();
  joinRoom(ws, room.code, name);
}

function makeItem(video, addedBy) {
  const duration = Math.round(Number(video.duration) || 0);
  return {
    id: uid(),
    videoId: video.videoId,
    title: cleanText(video.title, 140) || 'YouTube video',
    author: cleanText(video.author, 80),
    thumb: `https://i.ytimg.com/vi/${video.videoId}/mqdefault.jpg`,
    duration: duration > 0 ? duration : 0,
    addedBy,
  };
}

function handleRoomMessage(ws, msg, room) {
  switch (msg.type) {
    case 'addVideo': {
      if (room.queue.length >= MAX_QUEUE) return;
      const v = msg.video;
      if (!v || typeof v.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(v.videoId)) return;
      const wasEmpty = room.queue.length === 0;
      room.queue.push(makeItem(v, ws.meta.name));
      if (wasEmpty) {
        room.index = 0;
        room.position = 0;
        room.playing = true;
        room.updatedAt = Date.now();
      }
      broadcast(room);
      break;
    }
    case 'remove': {
      const i = room.queue.findIndex((x) => x.id === msg.id);
      if (i < 0) return;
      room.queue.splice(i, 1);
      if (room.queue.length === 0) {
        room.index = -1;
        room.playing = false;
        room.position = 0;
        room.updatedAt = Date.now();
      } else if (i < room.index) {
        room.index -= 1;
      } else if (i === room.index) {
        if (room.index >= room.queue.length) room.index = room.queue.length - 1;
        room.position = 0;
        room.updatedAt = Date.now();
      }
      broadcast(room);
      break;
    }
    case 'play': {
      if (room.queue.length === 0) return;
      if (room.index < 0) room.index = 0;
      const item = room.queue[room.index];
      if (item.duration && room.position >= item.duration - 0.5) room.position = 0;
      room.playing = true;
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'pause': {
      room.position = curPos(room);
      room.playing = false;
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'seek': {
      const p = Number(msg.position);
      if (!Number.isFinite(p)) return;
      const item = room.queue[room.index];
      const dur = item && item.duration ? item.duration : 0;
      room.position = Math.max(0, Math.min(p, dur > 0 ? dur - 0.2 : p));
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'next': {
      if (room.queue.length === 0) return;
      if (room.index + 1 < room.queue.length) {
        room.index += 1;
        room.position = 0;
      } else {
        room.index = room.queue.length - 1;
        room.position = 0;
        room.playing = false;
      }
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'prev': {
      if (room.queue.length === 0) return;
      const p = curPos(room);
      if (p <= 3 && room.index > 0) room.index -= 1;
      room.position = 0;
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'jump': {
      const i = Number(msg.index);
      if (!Number.isInteger(i) || i < 0 || i >= room.queue.length) return;
      room.index = i;
      room.position = 0;
      room.playing = true;
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'ended': {
      const cur = room.queue[room.index];
      if (!cur || cur.id !== msg.itemId || !room.playing) return;
      advance(room);
      broadcast(room);
      break;
    }
    case 'failed': {
      const cur = room.queue[room.index];
      if (!cur || cur.id !== msg.itemId) return;
      const i = room.index;
      room.queue.splice(i, 1);
      if (room.queue.length === 0) {
        room.index = -1;
        room.playing = false;
        room.position = 0;
      } else if (i >= room.queue.length) {
        room.index = room.queue.length - 1;
        room.position = 0;
        room.playing = false;
      } else {
        room.index = i;
        room.position = 0;
      }
      room.updatedAt = Date.now();
      broadcast(room);
      break;
    }
    case 'duration': {
      const item = room.queue.find((x) => x.id === msg.itemId);
      const d = Number(msg.duration);
      if (!item || item.duration || !Number.isFinite(d) || d <= 0) return;
      item.duration = Math.round(d);
      broadcast(room);
      break;
    }
    default:
      break;
  }
}

/* ------------------------------- server ------------------------------- */

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');

    if (u.pathname === '/api/search') {
      const q = cleanText(u.searchParams.get('q') || '', 120);
      if (!q) return json(res, 400, { error: 'Missing search query.' });
      try {
        const results = await searchYouTube(q);
        return json(res, 200, { results });
      } catch {
        return json(res, 502, { error: 'YouTube search is unavailable right now. Paste a link instead.' });
      }
    }

    const audioMatch = u.pathname.match(/^\/api\/audio\/([A-Za-z0-9_-]{11})$/);
    if (audioMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      return handleAudio(req, res, audioMatch[1]);
    }

    if (u.pathname === '/api/resolve') {
      const input = (u.searchParams.get('input') || '').slice(0, 500);
      const result = await resolveVideo(input);
      if (result.error) return json(res, 422, { error: result.error });
      return json(res, 200, { video: result.video });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      return res.end('Method not allowed');
    }

    let p;
    try {
      p = decodeURIComponent(u.pathname);
    } catch {
      p = '/';
    }
    if (p === '/') p = '/index.html';
    const filePath = path.join(PUBLIC_DIR, path.normalize(p));
    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch {
    if (!res.headersSent) json(res, 500, { error: 'Server error' });
    else res.end();
  }
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.meta = { id: uid(), name: '', room: null };
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  sendTo(ws, { type: 'hello', id: ws.meta.id, serverTime: Date.now() });

  ws.on('message', (raw) => {
    ws.isAlive = true;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') {
      return sendTo(ws, { type: 'pong', t: Number(msg.t) || 0, serverTime: Date.now() });
    }
    if (msg.type === 'create') return createRoomFor(ws, msg.name);
    if (msg.type === 'join') return joinRoom(ws, msg.code, msg.name);

    if (!ws.meta.room) return;
    handleRoomMessage(ws, msg, ws.meta.room);
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
}, 30000);
heartbeat.unref?.();

server.listen(PORT, HOST, () => {
  console.log(`\n  SyncMePlease is running`);
  console.log(`  Local:   http://localhost:${PORT}`);
  execFileAsync(YTDLP, ['--version'], { timeout: 8000 })
    .then(({ stdout }) => console.log(`  yt-dlp:  ${String(stdout).trim()}`))
    .catch(() => console.log('  yt-dlp:  NOT FOUND — install it (e.g. `brew install yt-dlp`) or set YTDLP_PATH'));
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  Network: http://${net.address}:${PORT}  (same Wi-Fi devices can use this)`);
      }
    }
  }
  console.log('');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
