# SyncMePlease

A self-hosted "listen together" web app: everyone opens the site, joins a room with a 5-character code, and hears the same YouTube video at the same second — with a dark, Grooveshark/Beatsync-style search + queue + player layout.

> **Scope:** local/LAN party tool. Rooms live in memory on one Node process; there are no accounts, no database, and no access control beyond knowing the room code. Not hardened for public internet exposure (see [Security notes](#security-notes)).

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

Playing a song for a group over a call means everybody presses play at a slightly different moment. SyncMePlease fixes that: one shared queue per room, one shared clock on the server, and every connected device keeps the YouTube player pinned to the same playback position.

Core workflow:

1. One person opens the site and clicks **Create a room**, getting a code like `K9F2M`.
2. Everyone else enters the code under **Join with a code** (or opens the invite link, `/?room=K9F2M`).
3. Anyone searches YouTube or pastes a YouTube link in the **Search** tab and adds it to the queue. The first track starts playing for the whole room automatically.
4. Play/pause/next/previous/seek are room-wide: whoever presses a control moves every device. The queue shows who added each track.

## Features

- **Rooms by code** — 5-character code, shareable invite link, live listener avatars, duplicate names disambiguated (`Sam`, `Sam (2)`).
- **Search or paste** — server-side YouTube search (no API key) and single-video link support (`youtu.be/…`, `youtube.com/watch?v=…`, `/shorts/…`, `/live/…`, `/embed/…`, `music.youtube.com`, or a raw 11-character video ID).
- **Shared queue** — auto-advance on end, click any row to jump, remove tracks, duration learned from the player and shown for everyone.
- **Room-wide transport** — play, pause, seek (drag the progress bar), next, previous, plus `Space` to toggle play/pause.
- **Tight sync** — clients estimate the server clock with ping round-trip halving, and correct drift (see [Architecture](#architecture)); measured around 0.0–0.1 s between two browsers in local testing.
- **Resilient playback** — transient YouTube player errors (such as the false "error 150" iPhones report) are retried before giving up; a removed/private video (error 100) or one that still fails after retries is dropped from the queue and playback moves on. Toasts include the YouTube error code.
- **Handles autoplay blocking** — if a browser blocks audible autoplay, a "Tap to join playback" gate appears instead of silently going out of sync.
- **Clean stage** — paused/loading/seeking states show artwork covers; YouTube's own paused/startup overlays and control bar are hidden.
- **Reconnect and refresh** — the room code is kept in the URL (`?room=`), so reloading or a brief network drop rejoins automatically and re-syncs.
- **Phone-friendly** — responsive layout, 16:9 stage on top, tabbed Search/Queue below, sticky player bar.
- **Local-only preferences** — display name, volume and mute are saved in `localStorage` (not synced across devices).

## Screenshots

| Landing | Room (playing) |
| --- | --- |
| ![Landing page](docs/landing.png) | ![Room with search results and playing video](docs/room.png) |

| Paused (artwork cover) | Queue | Mobile |
| --- | --- | --- |
| ![Paused state](docs/paused.png) | ![Queue tab](docs/queue.png) | ![Mobile layout](docs/mobile.png) |

## Requirements

- **Node.js 20 or newer** (uses built-in `fetch`, `AbortSignal.timeout`, `node:test`; verified on Node 23) and npm.
- **Internet access from the server** for YouTube search/oEmbed (`youtube.com`) and from browsers for the YouTube IFrame Player.
- A modern browser on each device. No build step, no framework.

## Setup

```bash
npm install
npm start
```

Open <http://localhost:3000>. On startup the server also prints a `Network:` URL (e.g. `http://192.168.0.207:3000`) that other devices on the same Wi-Fi can open.

No environment file is required; see [Environment variables](#environment-variables) for optional overrides.

## Joining from phones and other devices

- **Same Wi-Fi (LAN):** use the `Network:` URL printed at startup, or type `http://<your-computer-LAN-IP>:3000` on the phone and enter the room code. macOS may ask you to allow incoming connections for `node` the first time.
- **Remote devices:** run the server and expose port 3000 through any HTTPS tunnel you control (for example ngrok or Cloudflare Tunnel). The client automatically uses `wss://` when the page is served over HTTPS. The invite-link copy button uses `location.origin`, so it copies whatever host you opened the site from.
- **Invite link:** clicking the room chip in the header copies `…/?room=CODE`. A device that already has a saved name joins immediately; a new device gets the landing page with the code prefilled.

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | no | `3000` | HTTP + WebSocket port. |
| `HOST` | no | `0.0.0.0` | Bind address. Use `127.0.0.1` to restrict to this machine only. |

No secrets, tokens, or `.env` files are used.

## Development

```bash
npm run dev   # node --watch server.js — restarts on file changes
npm start     # node server.js
npm test      # node --test
```

- There is no client build step. Static files in `public/` are served with `Cache-Control: no-cache`; edit and reload the browser.
- Rooms are held in memory: restarting the server drops all rooms (connected clients show "connection lost — reconnecting…" and are returned to the landing page when the room is gone).
- There are no lint/format/typecheck scripts configured (plain JavaScript, no TypeScript).

## Tests

```bash
npm test
```

- `test/sync.test.mjs` spawns `server.js` on a random port and drives the real WebSocket protocol with `ws` clients. It covers: room create/join and name de-duplication, first-track autoplay, pause freezes position, seek and duration clamping, resume from seek, duration discovery, `ended` advancing and stale-message rejection, end-of-queue stop, jump, removing the current/earlier track, removal of unembeddable tracks, unknown-room errors, member list updates on disconnect, and the HTTP surface (static files, invalid `/api/resolve` returning `422`, 404s).
- The test does **not** hit YouTube (search/oEmbed are exercised manually). It runs offline.
- End-to-end playback sync across two browsers was verified manually against real YouTube playback in headless Chrome (two separate profiles); there is no automated browser test in the repo.

## API contract

HTTP endpoints (all JSON errors are `{ "error": "message" }`):

| Method & path | Purpose | Response |
| --- | --- | --- |
| `GET /api/search?q=<query>` | Scrape `youtube.com/results` and return up to 24 playable videos (live/upcoming and videos without a duration are skipped). | `200 { "results": [{ "videoId", "title", "author", "duration", "thumb" }] }`; `400` empty query; `502` when YouTube is unreachable. |
| `GET /api/resolve?input=<url or id>` | Turn a YouTube link/ID into video metadata via YouTube oEmbed. | `200 { "video": { "videoId", "title", "author", "duration": 0, "thumb" } }`; `422` invalid link or video not found/embeddable. |
| `GET /`, `/styles.css`, `/app.js`, `/favicon.svg` | Static front-end from `public/`. | `200`, or `404`. |

Example:

```bash
curl "http://localhost:3000/api/search?q=daft+punk+instant+crush"
curl "http://localhost:3000/api/resolve?input=https://youtu.be/a5uQMwRMHcs"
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

`position` is the effective playback position in seconds **at** `serverTime` (already advanced by elapsed time when `playing` is true). Clients keep their own clock offset and compute `position + (nowServer − serverTime)` while playing, so a state message is self-contained. `index` is `-1` when the queue is empty. `duration` is `0` until a player reports it.

Client → server:

| `type` | Payload | Effect |
| --- | --- | --- |
| `create` | `{ name }` | Creates a room (new 5-char code) and joins it. |
| `join` | `{ code, name }` | Joins an existing room. Name is trimmed to 20 chars and de-duplicated. |
| `addVideo` | `{ video: { videoId, title, author, duration } }` | Appends to the queue (max 200). If the queue was empty, playback starts at the first item. Track metadata is re-sanitised server-side; the thumbnail URL is rebuilt from `videoId`. |
| `remove` | `{ id }` | Removes a queue item. Removing the current track moves to the next (or previous, if it was last) at position 0. |
| `play` / `pause` | — | Room-wide. `play` restarts the current track if it was at its end. |
| `seek` | `{ position }` | Clamped to `[0, duration − 0.2]` when the duration is known. |
| `next` / `prev` | — | `next` stops at position 0 on the last track; `prev` restarts the track if past 3 s, otherwise moves to the previous track. |
| `jump` | `{ index }` | Plays that queue index from 0. |
| `ended` | `{ itemId }` | Advances only if `itemId` is the current item and the room is playing (idempotent: stale/duplicate reports are ignored). |
| `failed` | `{ itemId }` | Unembeddable video: removes the current item if it matches. |
| `duration` | `{ itemId, duration }` | Fills in an unknown duration once; later reports are ignored. |
| `ping` | `{ t }` | Clock sync. |

## Architecture

```
 Browser (public/app.js)                               Node (server.js)
 ┌──────────────────────────────┐                    ┌──────────────────────────────┐
 │ rendering, search UI, queue   │  HTTP  /api/*      │ static files (public/)       │
 │ YT IFrame player + sync loop  │◄──────────────────►│ search (scrape) / resolve    │
 │   - clockOffset from ping RTT │                    │ (oEmbed)                     │
 │   - enforce() every 1 s       │  WS /ws            │ rooms: Map<code, Room>       │
 │   - stage cover + gate        │◄──────────────────►│ authoritative state:          │
 └──────────────┬───────────────┘  state broadcasts   │  queue, index, playing,       │
                │ postMessage                          │  position, updatedAt          │
                ▼                                      └──────────────────────────────┘
       YouTube IFrame API (iframe)                              in-memory only
```

Key design decisions:

- **The server is the single source of truth for timing.** It stores `position` + `updatedAt`; every broadcast converts that to "position at `serverTime`". Any control action is a request to the server; the resulting `state` broadcast is what every client obeys, including the sender. There is no host role.
- **Clock sync without trusting device clocks.** On `hello` the client sets `offset = serverTime − localNow`. Every 12 s it sends `ping { t }` and on `pong` sets `offset = serverTime + rtt / 2 − localNow`. All scheduling uses `localNow + offset`, so wrong device clocks do not matter; only RTT asymmetry does.
- **Drift correction in three tiers** (`public/app.js`):
  1. On the first `PLAYING` event for a newly loaded track, if the player is more than 0.3 s from target, seek once (`alignOnPlay`).
  2. Every second (`enforce`), if playing and more than 0.8 s off target, seek to target; if the player is paused/cued while the room is playing, start it.
  3. While the room is paused, pause immediately and re-seek if more than 0.5 s off.
  In local two-browser testing this held devices within ~0.05–0.25 s.
- **State diffing on the client is minimal:** the same track does not reload when state updates; only a different `queue[index].id` triggers `loadVideoById`/`cueVideoById`.
- **End-of-track and failures are client-reported and server-deduped.** When the last item ends, the room stops paused at position 0 (pressing play restarts that item). A `failed` report removes the bad item so a room cannot get stuck on an unembeddable video.
- **Autoplay gate.** Browsers may block audible autoplay when a user joins without having interacted with the page (common on phones and fresh tabs). The sync loop keeps calling `playVideo()`; if the player is still not playing ~1.4–1.5 s after a load/resume, a gate overlay appears ("Tap to join playback"). The tap calls `playVideo()` inside a real user gesture and re-seeks to the target.
- **iOS flow.** WebKit blocks scripted playback, and attempting it makes the YouTube player emit false "error 150" events (previously this made the room skip the track). On iPhone/iPad the client therefore only *cues* the video, keeps the YouTube controls visible (`controls: 1`), and shows a non-blocking gate chip ("Tap ▶ in the video to start playback"). Error events that arrive before the user has touched the player are ignored; after the tap, the sync loop aligns the playing track like any other device (`seekTo` and `cueVideoById` work once the user has started playback). Each new track needs one tap on the player's ▶ on iOS.
- **iOS audio / Silent switch.** By default WebKit puts web media in the `ambient` audio session, which the iPhone's Ring/Silent switch mutes. The app sets `navigator.audioSession.type = 'playback'` on the top-level page (Safari 16.4+) so the room's audio behaves like a music app and stays audible with the switch on silent. The audio session belongs to the top-level page, so this only works from the app itself (a cross-origin iframe cannot request it). On older iOS versions the phone has to be out of Silent mode; the iOS gate chip also reminds users to check Silent mode and volume.
- **Stage cover instead of YouTube chrome.** YouTube's embed shows its own paused screen, title bar, "More videos" pill and logo even with `controls=0`, and re-shows them for several seconds after load/seek/resume. The client covers the iframe with a blurred-artwork overlay while loading, while paused ("Paused — click to resume"), and for 2.4–4.2 s after a load or seek; the video is revealed (`stage-cover off`, still click-blocking) only once the player is actually playing (`PLAYING` state and past the delay). The cover also blocks accidental interaction with the embedded player.
- **Seek by progress bar** is pointer-driven (no `input[type=range]`), shows a live preview while dragging, and commits one `seek` message on release.
- **Rooms are ephemeral and cheap:** a room is deleted 10 minutes after its last member disconnects. Reconnecting clients re-`join` the same code and receive the current state; if the room is gone they are returned to the landing page with an explanation.
- **Dead connections:** the server sends WebSocket protocol pings every 30 s and terminates unresponsive sockets, so member lists do not leak.
- **No framework/build:** plain ES modules on the client, one dependency (`ws`) on the server, system font stack, no external CSS/JS besides the YouTube IFrame API.

## Project structure

```
.
├── server.js               HTTP static server + YouTube search/oEmbed + room state over WebSocket
├── package.json            scripts: start, dev, test; single dependency: ws
├── package-lock.json
├── .gitignore
├── public/
│   ├── index.html          Landing screen and the room shell (header, sidebar tabs, stage, player bar)
│   ├── styles.css          Dark orange-accent theme, layout grid, mobile media queries, cover/gate styles
│   ├── app.js              Client app: WebSocket/reconnect, clock sync, YT Player control, rendering, UI events
│   └── favicon.svg
├── test/
│   └── sync.test.mjs       node:test suite driving the real server over HTTP + WebSocket
└── docs/                   README screenshots
```

## Security notes

- **Input validation on the server:** `videoId` must match `[A-Za-z0-9_-]{11}`; titles/authors/names/query strings are length-capped and control characters stripped; the thumbnail URL is derived from `videoId`, never taken from clients. Limits: 200 queue items, 60 members per room, 64 KB WebSocket payload, 120-char search queries.
- **No HTML injection from metadata:** every user- or YouTube-supplied string is inserted via `textContent` or escaped before templating.
- **Static file serving** is GET/HEAD only, resolves under `public/`, and rejects paths that escape the directory.
- **No secrets.** No API keys are needed; `.env*` is ignored (except `.env.example`) and none exist.
- **Anyone with the room code can control playback and remove tracks.** There is no authentication, rate limiting, or per-user permission model. Treat rooms as public to anyone who has the code.
- **The search endpoint proxies YouTube search queries** and exposes the response to any client that can reach the server; do not expose this server to the open internet without adding auth/rate limiting.
- **HTTP is unencrypted.** On a LAN that is usually fine; for remote use put the server behind an HTTPS tunnel/reverse proxy (the client switches to `wss://` automatically).

## Known limitations

- **Apple Music is not implemented yet** (out of scope for this first version; see [Future improvements](#future-improvements)).
- Rooms are in-memory: a server restart loses all rooms and queues.
- No queue reordering, no playlists, no loop/shuffle, no "play next", no chat, no listening history, no persistence.
- Everyone shares transport control; there is no host-only mode.
- YouTube search depends on scraping `youtube.com/results` (`ytInitialData`); if YouTube changes the page structure or blocks the server's IP, search fails gracefully with a "paste a link instead" message, while link pasting keeps working via oEmbed.
- Videos that disallow embedding cannot be played; they are auto-skipped with a toast.
- On iOS, each track start needs one tap on the play button inside the video (the gate chip tells you to). iOS also shows YouTube's own control bar (needed for that tap), so the video area is less clean than on desktop.
- On iOS versions before 16.4 (no Audio Session API), inline web audio is muted whenever the Ring/Silent switch is on silent; flip the switch or raise the volume. The app's volume slider is hidden on narrow screens (the phone's hardware volume is used).
- Background tabs may not start a newly loaded video until you switch back to the tab; the client catches up immediately when the tab becomes visible.
- Videos without a knowable duration (rare) cannot be scrubbed until the player reports one.
- Audio volume/mute is per-device and not synced.
- Two tabs in the same browser share the saved display name and volume.

## Future improvements

- **Apple Music:** two realistic paths — (a) zero-setup: search the iTunes catalog and queue/play 30-second previews; (b) full songs: MusicKit JS with a developer token signed with an Apple Developer key (requires a paid Apple developer account) and a Music User Token per listener; would need a `player backend` abstraction next to the current YouTube one plus queue items typed by source. The current queue item shape (`videoId`, `title`, `author`, `thumb`, `duration`) leaves room for a `source` field.
- Queue reordering and "play next".
- Host/control permissions and simple room moderation.
- Persisting rooms/queues (SQLite) and server-side playlist import from a YouTube playlist URL.
- Automated browser/UI tests (Playwright) for the two-device sync and gate flows.
- Add lint/format scripts if the toolchain grows.
