# SyncMePlease

A self-hosted "listen together" web app: everyone opens the site, joins a room with a 5-character code, and hears the same YouTube track at the same second — with a dark, Grooveshark/Beatsync-style search + queue + artwork + player layout.

> **Scope:** local/LAN party tool. Rooms live in memory on one Node process; there are no accounts, no database, and no access control beyond knowing the room code. Not hardened for public internet exposure (see [Security notes](#security-notes)). Audio is extracted from YouTube with `yt-dlp` for personal/private listening; respect YouTube's terms of service.

## Table of contents

- [Purpose](#purpose)
- [Features](#features)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Setup](#setup)
- [Joining from phones and other devices](#joining-from-phones-and-other-devices)
- [Environment variables](#environment-variables)
- [Development](#development)
- [Tests](#tests)
- [API contract](#api-contract)
- [Architecture](#architecture)
- [Project structure](#project-structure)
- [Security notes](#security-notes)
- [Known limitations](#known-limitations)
- [Future improvements](#future-improvements)

## Purpose

Playing a song for a group over a call means everybody presses play at a slightly different moment. SyncMePlease fixes that: one shared queue per room, one shared clock on the server, and every connected device keeps its audio player pinned to the same playback position.

Core workflow:

1. One person opens the site and clicks **Create a room**, getting a code like `K9F2M`.
2. Everyone else enters the code under **Join with a code** (or opens the invite link, `/?room=K9F2M`).
3. Anyone searches YouTube or pastes a YouTube link in the **Search** tab and adds it to the queue. The first track starts playing for the whole room automatically.
4. Play/pause/next/previous/seek are room-wide: whoever presses a control moves every device. The queue shows who added each track.

## Features

- **Rooms by code** — 5-character code, shareable invite link, live listener avatars, duplicate names disambiguated (`Sam`, `Sam (2)`).
- **Search or paste** — server-side YouTube search (no API key) and single-video link support (`youtu.be/…`, `youtube.com/watch?v=…`, `/shorts/…`, `/live/…`, `/embed/…`, `music.youtube.com`, or a raw 11-character video ID).
- **Audio-only playback** — `yt-dlp` on the server fetches the best audio stream (m4a/AAC preferred) into a local cache, and the server streams it to every device as a plain same-origin media file with HTTP Range support. No YouTube iframe / video is embedded in the page; the stage shows an artwork view (blurred poster + cover image + animated bars), closer to classic Grooveshark/Beatsync.
- **Works on iPhone** — playback is a normal HTML5 `<audio>` element, so it plays inline and continues with the screen locked (lock-screen controls via the Media Session API). When the browser blocks autoplay, a "Tap to listen" cover appears: one tap on our own button starts audio. The page also requests the `playback` audio session (`navigator.audioSession.type = 'playback'`, Safari 16.4+) so audio stays audible with the Ring/Silent switch on silent.
- **Shared queue** — auto-advance on end, click any row to jump, remove tracks, durations reported by the player and shown for everyone. The next queued track is pre-downloaded so track changes are quick.
- **Room-wide transport** — play, pause, seek (drag the progress bar), next, previous, plus `Space` to toggle play/pause.
- **Tight sync** — clients estimate the server clock with ping round-trip halving and correct drift; measured ~0.03 s between two browsers in local testing.
- **Resilient playback** — a failed audio load is retried once before the track is dropped from the queue; toasts explain what happened.
- **Reconnect and refresh** — the room code is kept in the URL (`?room=`), so reloading or a brief network drop rejoins automatically and re-syncs.
- **Phone-friendly** — responsive layout, 16:9 artwork stage on top, tabbed Search/Queue below, sticky player bar.
- **Local-only preferences** — display name, volume and mute are saved in `localStorage` (not synced across devices).

## Screenshots

| Landing | Room (playing) |
| --- | --- |
| ![Landing page](docs/landing.png) | ![Room with search results and playing artwork](docs/room.png) |

| Paused (cover) | Queue | Mobile |
| --- | --- | --- |
| ![Paused state](docs/paused.png) | ![Queue tab](docs/queue.png) | ![Mobile layout](docs/mobile.png) |

## Requirements

- **Node.js 20 or newer** (uses built-in `fetch`, `AbortSignal.timeout`, `node:test`; verified on Node 23) and npm.
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp) installed and on `PATH`** (or set `YTDLP_PATH`). Tested with `yt-dlp 2026.11.23`. Install on macOS with `brew install yt-dlp` (or `pipx install yt-dlp`). The server logs the detected version at startup and warns if it is missing; search and room sync work without it, but tracks cannot be played.
- **Internet access from the server** for YouTube search/oEmbed (`youtube.com`) and audio extraction (`googlevideo.com`).
- A modern browser on each device. No build step, no framework.

## Setup

```bash
brew install yt-dlp   # once, if you don't have it
npm install
npm start
```

Open <http://localhost:3000>. On startup the server also prints a `Network:` URL (e.g. `http://192.168.x.x:3000`) that other devices on the same Wi-Fi can open.

No environment file is required; see [Environment variables](#environment-variables) for optional overrides.

## Joining from phones and other devices

- **Same Wi-Fi (LAN):** use the `Network:` URL printed at startup, or type `http://<your-computer-LAN-IP>:3000` on the phone and enter the room code. macOS may ask you to allow incoming connections for `node` the first time.
- **Remote devices:** run the server and expose port 3000 through any HTTPS tunnel you control (for example ngrok or Cloudflare Tunnel). The client automatically uses `wss://` when the page is served over HTTPS. Audio streams are proxied through the server, so phones on other networks work too.
- **Invite link:** clicking the room chip in the header copies `…/?room=CODE`. A device that already has a saved name joins immediately; a new device gets the landing page with the code prefilled.

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | no | `3000` | HTTP + WebSocket port. |
| `HOST` | no | `0.0.0.0` | Bind address. Use `127.0.0.1` to restrict to this machine only. |
| `YTDLP_PATH` | no | `yt-dlp` | Path to the `yt-dlp` executable used for audio extraction. |

No secrets, tokens, or `.env` files are used.

## Development

```bash
npm run dev   # node --watch server.js — restarts on file changes
npm start     # node server.js
npm test      # node --test
```

- There is no client build step. Static files in `public/` are served with `Cache-Control: no-cache`; edit and reload the browser.
- Rooms are held in memory: restarting the server drops all rooms (connected clients show "connection lost — reconnecting…" and are returned to the landing page when the room is gone).
- Downloaded audio is cached in `.audio-cache/` (git-ignored): one `<videoId>.<ext>` file per track (~5 MB for a 5-minute m4a). The 40 most recent files are kept; older ones are pruned. Delete the folder to clear the cache.
- There are no lint/format/typecheck scripts configured (plain JavaScript, no TypeScript).

## Tests

```bash
npm test
```

- `test/sync.test.mjs` spawns `server.js` on a random port and drives the real WebSocket protocol with `ws` clients. It covers: room create/join and name de-duplication, first-track autoplay, pause freezes position, seek and duration clamping, resume from seek, duration discovery, `ended` advancing and stale-message rejection, end-of-queue stop, jump, removing the current/earlier track, removal of unplayable tracks, unknown-room errors, member list updates on disconnect, and the HTTP surface (static files, invalid `/api/resolve` returning `422`, 404s).
- The test does **not** hit YouTube or `yt-dlp` (search/oEmbed/audio extraction are exercised manually). It runs offline.
- End-to-end playback sync across two browsers was verified manually against real audio in headless Chrome (one browser with normal autoplay, one with simulated autoplay blocking): track start, pause from one device, resume via the cover tap, progress-bar seek, track change with prefetched audio, and a joined-late device starting from the blocked "Tap to listen" overlay — all within ~0.03 s. There is no automated browser test in the repo.

## API contract

HTTP endpoints (all JSON errors are `{ "error": "message" }`):

| Method & path | Purpose | Response |
| --- | --- | --- |
| `GET /api/search?q=<query>` | Scrape `youtube.com/results` and return up to 24 playable videos (live/upcoming and videos without a duration are skipped). | `200 { "results": [{ "videoId", "title", "author", "duration", "thumb" }] }`; `400` empty query; `502` when YouTube is unreachable. |
| `GET /api/resolve?input=<url or id>` | Turn a YouTube link/ID into video metadata via YouTube oEmbed. | `200 { "video": { "videoId", "title", "author", "duration": 0, "thumb" } }`; `422` invalid link or video not found/embeddable. |
| `GET/HEAD /api/audio/<videoId>` | Stream the cached audio file for the video (downloading it via `yt-dlp` first if needed). Supports `Range` requests; used as the `<audio>` source. | `200`/`206` with `Content-Type` (`audio/mp4` or `audio/webm`), `Accept-Ranges: bytes`, `Content-Length`, and `Content-Range` for partial responses; `416` for an unsatisfiable range; `502` if `yt-dlp` fails. |
| `GET /`, `/styles.css`, `/app.js`, `/favicon.svg` | Static front-end from `public/`. | `200`, or `404`. |

Examples:

```bash
curl "http://localhost:3000/api/search?q=daft+punk+instant+crush"
curl "http://localhost:3000/api/resolve?input=https://youtu.be/a5uQMwRMHcs"
curl -r 0-2047 -o /tmp/head.bin "http://localhost:3000/api/audio/a5uQMwRMHcs"   # first 2 KB (after extraction)
```

WebSocket endpoint: `ws://<host>:<port>/ws` (payload limit 64 KB). Messages are JSON objects with a `type` field.

Server → client:

| `type` | Payload | When |
| --- | --- | --- |
| `hello` | `{ id, serverTime }` | On connection. `id` is the connection id; `serverTime` seeds the clock offset. |
| `joined` | `{ you: { id, name }, state }` | After `create` / `join` succeeds. |
| `state` | `{ state }` | After every room mutation, to every member. |
| `pong` | `{ t, serverTime }` | Reply to `ping` (`t` echoed). |
| `error` | `{ code, message }` | `ROOM_NOT_FOUND` or `ROOM_FULL`. |

`state` shape:

```json
{
  "code": "K9F2M",
  "queue": [
    {
      "id": "q1X2…",
      "videoId": "a5uQMwRMHcs",
      "title": "Daft Punk - Instant Crush (Official Video) ft. Julian Casablancas",
      "author": "DaftPunkVEVO",
      "thumb": "https://i.ytimg.com/vi/a5uQMwRMHcs/mqdefault.jpg",
      "duration": 340,
      "addedBy": "Sam"
    }
  ],
  "index": 0,
  "playing": true,
  "position": 12.84,
  "serverTime": 1766350000000,
  "members": [{ "id": "…", "name": "Sam" }]
}
```

`position` is the effective playback position in seconds **at** `serverTime` (already advanced by elapsed time when `playing` is true). Clients keep their own clock offset and compute `position + (nowServer − serverTime)` while playing, so each state message is self-contained. `index` is `-1` when the queue is empty. `duration` is `0` until a player reports it.

Client → server:

| `type` | Payload | Effect |
| --- | --- | --- |
| `create` | `{ name }` | Creates a room (new 5-char code) and joins it. |
| `join` | `{ code, name }` | Joins an existing room. Name is trimmed to 20 chars and de-duplicated. |
| `addVideo` | `{ video: { videoId, title, author, duration } }` | Appends to the queue (max 200). If the queue was empty, playback starts at the first item. Track metadata is re-sanitised server-side; the thumbnail/artwork URLs are derived from `videoId`. |
| `remove` | `{ id }` | Removes a queue item. Removing the current track moves to the next (or previous, if it was last) at position 0. |
| `play` / `pause` | — | Room-wide. `play` restarts the current track if it was at its end. |
| `seek` | `{ position }` | Clamped to `[0, duration − 0.2]` when the duration is known. |
| `next` / `prev` | — | `next` stops at position 0 on the last track; `prev` restarts the track if past 3 s, otherwise moves to the previous track. |
| `jump` | `{ index }` | Plays that queue index from 0. |
| `ended` | `{ itemId }` | Advances only if `itemId` is the current item and the room is playing (idempotent: stale/duplicate reports are ignored). |
| `failed` | `{ itemId }` | Unplayable video: removes the current item if it matches. |
| `duration` | `{ itemId, duration }` | Fills in an unknown duration once; later reports are ignored. |
| `ping` | `{ t }` | Clock sync. |

## Architecture

```
 Browser (public/app.js)                               Node (server.js)
 ┌──────────────────────────────┐                    ┌──────────────────────────────┐
 │ rendering, search UI, queue   │  HTTP  /api/*      │ static files (public/)       │
 │ <audio> element + sync loop   │◄──────────────────►│ search (scrape) / resolve    │
 │   - clockOffset from ping RTT │                    │ /api/audio/:id → Range file  │
 │   - enforceAudio() every 1 s  │  WS /ws            │   from .audio-cache/         │
 │   - artwork cover + tap gate  │◄──────────────────►│   (yt-dlp download, prefetch │
 │   - Media Session + audio     │  state broadcasts  │    next track, prune to 40)  │
 │     session (playback)        │                    │ rooms: Map<code, Room>       │
 └──────────────┬───────────────┘                    │  queue, index, playing,       │
                ▼                                     │  position, updatedAt          │
        HTML5 <audio> (same-origin stream)            └──────────────────────────────┘
                                                              in-memory rooms + disk cache
```

Key design decisions:

- **The server is the single source of truth for timing.** It stores `position` + `updatedAt`; every broadcast converts that to "position at `serverTime`". Any control action is a request to the server; the resulting `state` broadcast is what every client obeys, including the sender. There is no host role.
- **Clock sync without trusting device clocks.** On `hello` the client sets `offset = serverTime − localNow`. Every 12 s it sends `ping { t }` and on `pong` sets `offset = serverTime + rtt / 2 − localNow`. All scheduling uses `localNow + offset`, so wrong device clocks do not matter; only RTT asymmetry does.
- **Audio comes from the server, not from a YouTube embed.** `/api/audio/<videoId>` returns a cached local file. If it isn't cached, `yt-dlp -f "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio"` downloads it once (deduplicated per video and capped at 40 files), then the endpoint serves it with `Range` support. Doing the download through `yt-dlp` and proxying the local file avoids googlevideo URLs being IP-bound/expiring, YouTube's bot checks on direct browser fetches, and iOS iframe restrictions. `warmNextAudio()` starts downloading the next queued track on every room broadcast, so track changes are usually instant.
- **Soft state machine on the stage cover** (`public/app.js`, `updateCover`): `playing` (artwork card + animated bars), `tuning` (loading/buffering/seeking — bars + "Tuning in…"), `paused` (big play button, "Paused — click to resume"), `blocked` (big play button, "Tap to listen") when the browser rejected a `play()` attempt. Clicking a paused cover starts audio inside the gesture (which matters on iOS) and sends `play`; clicking a blocked/tuning cover calls `resumeFromGesture()`, which seeks if needed and calls `audio.play()` inside the tap, then lets the next state broadcast reconcile.
- **Drift correction** (`enforceAudio`, every 1 s + on every state update): when the room is playing, start playback if paused, and seek if more than 0.8 s off target; when paused, pause immediately and re-seek if more than 0.5 s off. On `loadedmetadata` for a newly loaded track the player seeks to the target position before playing. The UI progress ticker reads `audio.currentTime` when available, otherwise the projected target.
- **End-of-track and failures are client-reported and server-deduped.** When the last item ends, the room stops paused at position 0 (pressing play restarts that item). If audio fails to load, the client retries once, then sends `failed`; the server removes the current item so a room cannot get stuck on an unplayable video.
- **iOS audio.** The page requests `navigator.audioSession.type = 'playback'` (Safari 16.4+) at startup and on room entry, so HTML5 audio is treated as media playback and is not muted by the Ring/Silent switch. Since playback uses a top-level `<audio>` element (not a cross-origin iframe), both the audio-session request and gesture-based `play()` are under the app's control. `MediaSession` metadata (title, artist, artwork) and play/pause/next/previous/seek actions are wired to the room protocol, so lock-screen and Control Center controls move the whole room.
- **Artwork instead of video.** Thumbnails come from `i.ytimg.com` (`hqdefault.jpg` for the blurred backdrop and cover card, `mqdefault.jpg` in list rows) — derived from the validated `videoId`, never taken from clients.
- **Rooms are ephemeral and cheap:** a room is deleted 10 minutes after its last member disconnects. Reconnecting clients re-`join` the same code and receive the current state; if the room is gone they are returned to the landing page with an explanation.
- **Dead connections:** the server sends WebSocket protocol pings every 30 s and terminates unresponsive sockets, so member lists do not leak.
- **No framework/build:** plain ES modules on the client, one npm dependency (`ws`) on the server, system font stack, no external CSS/JS at runtime (the browser only loads the app from the same origin plus YouTube thumbnails).

## Project structure

```
.
├── server.js               HTTP static server + YouTube search/oEmbed + /api/audio Range streaming
│                           (yt-dlp download + cache + prefetch) + room state over WebSocket
├── package.json            scripts: start, dev, test; single dependency: ws
├── package-lock.json
├── .gitignore              ignores node_modules/, .audio-cache/, logs, .env*
├── public/
│   ├── index.html          Landing screen and the room shell (header, sidebar tabs, stage, player bar)
│   ├── styles.css          Dark orange-accent theme, layout grid, mobile media queries, cover states
│   ├── app.js              Client app: WebSocket/reconnect, clock sync, audio engine + artwork cover +
│   │                       Media Session, rendering, UI events
│   └── favicon.svg
├── test/
│   └── sync.test.mjs       node:test suite driving the real server over HTTP + WebSocket
├── docs/                   README screenshots
└── .audio-cache/           Runtime cache of extracted audio (git-ignored, created on demand)
```

## Security notes

- **Input validation on the server:** `videoId` must match `[A-Za-z0-9_-]{11}`; titles/authors/names/query strings are length-capped and control characters stripped; artwork URLs are derived from `videoId`, never taken from clients. Limits: 200 queue items, 60 members per room, 64 KB WebSocket payload, 120-char search queries.
- **`yt-dlp` is invoked with `execFile` and an argument array** (no shell), with a fixed YouTube watch URL built from the validated `videoId` and the `--` option terminator; cache file paths are derived from `videoId` and the extension printed by `yt-dlp` inside `.audio-cache/`.
- **No HTML injection from metadata:** every user- or YouTube-supplied string is inserted via `textContent` or escaped before templating.
- **Static file serving** is GET/HEAD only, resolves under `public/`, and rejects paths that escape the directory. The audio endpoint accepts only valid 11-character video IDs with byte-range parsing clamped to the file size.
- **No secrets.** No API keys are needed; `.env*` is ignored (except `.env.example`) and none exist.
- **Anyone with the room code can control playback and remove tracks.** There is no authentication, rate limiting, or per-user permission model. Treat rooms as public to anyone who has the code.
- **The search endpoint proxies YouTube search queries** and exposes the response to any client that can reach the server; do not expose this server to the open internet without adding auth/rate limiting.
- **HTTP is unencrypted.** On a LAN that is usually fine; for remote use put the server behind an HTTPS tunnel/reverse proxy (the client switches to `wss://` automatically).
- **Copyright/ToS:** audio is downloaded from YouTube via `yt-dlp` for private listening sessions. This may conflict with YouTube's Terms of Service; only use it with content you are entitled to access.

## Known limitations

- **Audio only, no video.** The stage shows artwork (blurred poster + cover card + bars); YouTube videos are not displayed.
- **Apple Music is not implemented yet** (see [Future improvements](#future-improvements)).
- **`yt-dlp` dependency:** extraction breaks if `yt-dlp` is missing or too old and YouTube changes things; keep it updated (`brew upgrade yt-dlp`). Some videos (age-restricted, members-only, region-blocked) cannot be extracted; if extraction fails, the client retries once and then skips the track with a toast. The first play of an uncached or un-prefetched track waits a few seconds for the download ("Tuning in…"); cached tracks start immediately.
- **Disk cache:** `.audio-cache/` holds up to 40 audio files (~5 MB each for typical tracks) and is pruned oldest-first by modification time.
- Rooms are in-memory: a server restart loses all rooms and queues.
- No queue reordering, no playlists, no loop/shuffle, no "play next", no chat, no listening history, no persistence.
- Everyone shares transport control; there is no host-only mode.
- YouTube search depends on scraping `youtube.com/results` (`ytInitialData`); if YouTube changes the page structure or blocks the server's IP, search fails gracefully with a "paste a link instead" message, while link pasting keeps working via oEmbed.
- **iPhone:** when the browser blocks autoplay (typical when joining a room that is already playing, or after the screen locks/interruptions), one tap on the "Tap to listen" cover is needed before audio starts; after the first user-initiated playback, subsequent tracks usually continue without a tap. On iOS versions before 16.4 (no Audio Session API) the Ring/Silent switch still mutes web audio. The volume slider is hidden on narrow screens; use the phone's hardware volume.
- Background tabs may delay starting a newly loaded track until you return to the tab; the client catches up as soon as the tab becomes visible.
- Volume/mute is per-device and not synced. Two tabs in the same browser share the saved display name and volume.

## Future improvements

- **Apple Music:** two realistic paths — (a) zero-setup: search the iTunes catalog and queue/play 30-second previews; (b) full songs: MusicKit JS with a developer token signed with an Apple Developer key (requires a paid Apple developer account) and a Music User Token per listener. A queue item's `videoId`/metadata fields would gain a `source` field and the audio engine would pick a URL per source.
- Queue reordering and "play next".
- Host/control permissions and simple room moderation.
- Persisting rooms/queues (SQLite) and server-side playlist import from a YouTube playlist URL.
- An optional pre-download "ready" indicator in the queue for uncached tracks.
- Automated browser/UI tests (Playwright) for the two-device sync and blocked-autoplay flows.
- Add lint/format scripts if the toolchain grows.
