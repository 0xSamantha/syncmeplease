(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const AVATAR_COLORS = ['#ff8a1f', '#3ddc97', '#5aa9ff', '#c084fc', '#ff6b8b', '#ffd166', '#4dd4e8', '#f472b6'];
  const IS_IOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // On iOS, web media defaults to the "ambient" audio session and is muted by the Ring/Silent
  // switch. Asking for the "playback" session (Safari 16.4+) makes audio behave like a music app.
  // The audio session belongs to the top-level page, so it has to be set here, not in the iframe.
  function enablePlaybackAudioSession() {
    if (!IS_IOS) return;
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch {}
  }

  /* ------------------------------ utils ------------------------------ */

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmt(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  function truncate(str, n) {
    str = String(str || '');
    return str.length > n ? str.slice(0, n - 1).trimEnd() + '…' : str;
  }

  function normalizeCode(v) {
    return String(v || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 5);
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

  /* ----------------------------- storage ----------------------------- */

  function readStore(key, fallback) {
    try {
      const v = localStorage.getItem('smp:' + key);
      return v == null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      localStorage.setItem('smp:' + key, String(value));
    } catch {}
  }

  let volume = Number(readStore('volume', 80));
  if (!Number.isFinite(volume) || volume < 0 || volume > 100) volume = 80;
  let muted = readStore('muted', '0') === '1';

  function getSavedName() {
    return String(readStore('name', '')).trim().slice(0, 20);
  }

  function defaultName() {
    return 'Guest ' + Math.floor(10 + Math.random() * 90);
  }

  /* ------------------------------ state ------------------------------ */

  let ws = null;
  let wsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  let myId = null;
  let myName = '';
  let inRoom = false;
  let roomCode = '';
  let roomState = null;
  let clockOffset = 0;

  let pendingJoin = null;
  let pendingCreate = null;
  let pingTimer = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;

  let player = null;
  let playerReady = false;
  let playerLoadFailed = false;
  let loadedItem = null;
  let alignedFor = null;
  let failedSentFor = null;
  let startedPlayingFor = null;
  let playerTouchedFor = null;
  let errorRetryFor = null;
  let errorRetryCount = 0;
  let errorRetryTimer = null;
  let revealReadyAt = 0;
  let gateVisible = false;
  let gateTimer = null;
  let dragging = false;
  let dragFrac = 0;

  let searchInputDebounce = null;
  let searchToken = 0;
  let searchResults = [];
  let searchLoading = false;
  let searchDone = false;
  let searchError = '';
  let lastHandledInput = '';
  let addedVids = new Set();
  let lastQueueCount = 0;
  let toastTimer = null;

  /* --------------------------- websocket ----------------------------- */

  function connect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    let sock;
    try {
      sock = new WebSocket(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (sock !== ws) return;
      reconnectAttempts = 0;
      startPing();
    };
    sock.onmessage = (ev) => {
      if (sock !== ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleMessage(msg);
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      stopPing();
      scheduleReconnect();
    };
    sock.onerror = () => {};
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectAttempts++;
    if (inRoom && roomCode) {
      pendingJoin = { code: roomCode, name: myName || getSavedName() || defaultName() };
      if (reconnectAttempts === 1) showToast('Connection lost — reconnecting…');
    }
    const delay = inRoom ? Math.min(4000, 600 + reconnectAttempts * 600) : 1500;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function startPing() {
    stopPing();
    const ping = () => send({ type: 'ping', t: Date.now() });
    ping();
    pingTimer = setInterval(ping, 12000);
  }

  function stopPing() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case 'hello': {
        myId = msg.id;
        clockOffset = msg.serverTime - Date.now();
        if (pendingCreate !== null) {
          const name = pendingCreate;
          pendingCreate = null;
          send({ type: 'create', name });
        } else if (pendingJoin) {
          const p = pendingJoin;
          pendingJoin = null;
          send({ type: 'join', code: p.code, name: p.name });
        }
        break;
      }
      case 'pong': {
        const rtt = Date.now() - msg.t;
        if (rtt >= 0 && rtt < 5000) clockOffset = msg.serverTime + rtt / 2 - Date.now();
        break;
      }
      case 'joined': {
        myId = msg.you.id;
        myName = msg.you.name;
        enterRoom(msg.state);
        break;
      }
      case 'state': {
        if (!roomState) break;
        onState(msg.state);
        break;
      }
      case 'error': {
        handleError(msg);
        break;
      }
      default:
        break;
    }
  }

  function handleError(msg) {
    if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'ROOM_FULL') {
      pendingJoin = null;
      const message = msg.message || (msg.code === 'ROOM_FULL' ? 'That room is full.' : 'Room not found.');
      if (inRoom) {
        leaveToLanding();
        showLandingError(message);
      } else {
        showLandingError(message);
      }
    } else {
      showToast(msg.message || 'Something went wrong.');
    }
  }

  function enterRoom(state) {
    const wasInRoom = inRoom;
    inRoom = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempts = 0;
    roomState = null;
    roomCode = state.code;
    try {
      history.replaceState(null, '', location.pathname + '?room=' + roomCode);
    } catch {}
    $('landing').classList.add('hidden');
    $('landingError').textContent = '';
    $('app').classList.remove('hidden');
    enablePlaybackAudioSession();
    ensurePlayer();
    onState(state);
    if (!wasInRoom) {
      showToast(`Room ${roomCode} — share the code to invite friends`, 3200);
    }
  }

  function leaveToLanding() {
    inRoom = false;
    pendingJoin = null;
    pendingCreate = null;
    roomState = null;
    roomCode = '';
    loadedItem = null;
    alignedFor = null;
    failedSentFor = null;
    startedPlayingFor = null;
    playerTouchedFor = null;
    errorRetryFor = null;
    errorRetryCount = 0;
    clearTimeout(errorRetryTimer);
    errorRetryTimer = null;
    hideGate();
    if (playerReady && player) {
      try {
        player.stopVideo();
      } catch {}
    }
    $('app').classList.add('hidden');
    $('landing').classList.remove('hidden');
    $('codeInput').value = '';
    $('nameInput').value = myName || getSavedName();
    try {
      history.replaceState(null, '', location.pathname);
    } catch {}
    document.title = 'SyncMePlease — listen together';
  }

  /* ---------------------------- rendering ---------------------------- */

  function onState(state) {
    const prev = roomState;
    const prevItem = prev && prev.index >= 0 ? prev.queue[prev.index] : null;
    const nextItem = state.index >= 0 ? state.queue[state.index] : null;
    if (prev && prevItem && nextItem && prevItem.id === nextItem.id && !prev.playing && state.playing) {
      revealReadyAt = Date.now() + 2600;
    }
    roomState = state;
    addedVids = new Set(state.queue.map((it) => it.videoId));
    render();
    syncPlayer();
    updateCover();
  }

  function currentItem() {
    const s = roomState;
    return s && s.index >= 0 ? s.queue[s.index] || null : null;
  }

  function colorFor(id) {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  function initials(name) {
    const parts = String(name || '')
      .replace(/\(.*?\)/g, '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  function render() {
    const s = roomState;
    if (!s) return;
    $('codeText').textContent = s.code;
    renderListeners(s);
    renderQueue(s);
    renderNow(s);
    renderPlayButton(s);
    refreshAddedMarks();
  }

  function renderListeners(s) {
    const members = s.members || [];
    const avatars = members
      .slice(0, 6)
      .map(
        (m) =>
          `<span class="avatar${m.id === myId ? ' me' : ''}" style="background:${colorFor(m.id)}" title="${esc(m.name)}${
            m.id === myId ? ' (you)' : ''
          }">${esc(initials(m.name))}</span>`
      )
      .join('');
    const more =
      members.length > 6
        ? `<span class="avatar" style="background:#3a4258;color:#dfe5f3">+${members.length - 6}</span>`
        : '';
    $('listeners').innerHTML = `<div class="listener-avatars">${avatars}${more}</div><span class="listener-count">${
      members.length
    } listening</span>`;
  }

  function renderQueue(s) {
    const wrap = $('queueList');
    const badge = $('queueCount');
    badge.textContent = String(s.queue.length);
    badge.classList.toggle('live', s.playing && s.index >= 0);
    if (s.queue.length !== lastQueueCount) {
      if (s.queue.length > lastQueueCount) {
        badge.classList.add('bump');
        setTimeout(() => badge.classList.remove('bump'), 220);
      }
      lastQueueCount = s.queue.length;
    }
    if (!s.queue.length) {
      wrap.innerHTML = '';
      $('queueHint').classList.remove('hidden');
      return;
    }
    $('queueHint').classList.add('hidden');
    const prevTop = wrap.scrollTop;
    wrap.innerHTML = s.queue
      .map((it, i) => {
        const cur = i === s.index;
        return `<div class="q-item${cur ? ' current' : ''}" data-index="${i}">
          <div class="q-thumb">
            <img src="${esc(it.thumb)}" alt="" loading="lazy" />
            ${
              cur
                ? `<span class="eq${s.playing ? '' : ' paused'}"><i></i><i></i><i></i></span>`
                : `<span class="q-num">${i + 1}</span>`
            }
          </div>
          <div class="q-info">
            <div class="q-title">${esc(it.title)}</div>
            <div class="q-sub">${esc(it.author || 'YouTube')}${
              it.addedBy ? ' · added by ' + esc(it.addedBy) : ''
            }</div>
          </div>
          <div class="q-dur">${it.duration ? fmt(it.duration) : ''}</div>
          <button type="button" class="q-remove" data-remove="${esc(it.id)}" aria-label="Remove from queue" title="Remove">×</button>
        </div>`;
      })
      .join('');
    wrap.scrollTop = prevTop;
  }

  function renderNow(s) {
    const item = currentItem();
    const empty = $('screenEmpty');
    const pbThumb = $('pbThumb');
    const backdrop = $('backdrop');
    if (!item) {
      empty.classList.remove('hidden');
      $('playerError').classList.add('hidden');
      $('nowTitle').textContent = 'Nothing playing';
      $('nowSub').textContent = 'Add a track to start the room';
      $('nowNext').innerHTML = '';
      $('pbTitle').textContent = 'Nothing playing';
      $('pbSub').textContent = 'SyncMePlease';
      pbThumb.removeAttribute('src');
      backdrop.style.backgroundImage = 'none';
      document.title = 'SyncMePlease — listen together';
      return;
    }
    empty.classList.add('hidden');
    $('playerError').classList.toggle('hidden', !playerLoadFailed);
    const next = s.queue[s.index + 1] || null;
    const addedBy = item.addedBy ? `<span class="dot">·</span>added by <b>${esc(item.addedBy)}</b>` : '';
    $('nowTitle').textContent = item.title;
    $('nowSub').innerHTML = `${esc(item.author || 'YouTube')}${addedBy}`;
    $('nowNext').innerHTML = next
      ? `<div class="now-next-label">Up next</div><div class="now-next-title">${esc(next.title)}</div>`
      : '';
    $('pbTitle').textContent = item.title;
    $('pbSub').textContent = item.author || 'YouTube';
    if (pbThumb.getAttribute('src') !== item.thumb) pbThumb.src = item.thumb;
    backdrop.style.backgroundImage = `url("https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg")`;
    document.title = `${item.title} · ${s.code}`;
  }

  function renderPlayButton(s) {
    $('playBtn').classList.toggle('playing', Boolean(s.playing && currentItem()));
  }

  /* ----------------------------- search ------------------------------ */

  function renderSearch() {
    const wrap = $('searchResults');
    const hint = $('searchHint');
    const inputVal = $('searchInput').value.trim();
    $('searchClear').classList.toggle('hidden', !inputVal);
    if (searchLoading) {
      hint.classList.add('hidden');
      wrap.innerHTML = `<div class="results-loading"><span class="spinner"></span>Searching YouTube…</div>`;
      return;
    }
    if (!searchResults.length) {
      wrap.innerHTML = '';
      hint.classList.remove('hidden');
      if (searchError) hint.textContent = searchError;
      else if (searchDone) hint.textContent = 'No results found. Try different words, or paste a YouTube link directly.';
      else hint.textContent = 'Search YouTube or paste a link, then add tracks to the room queue.';
      return;
    }
    hint.classList.add('hidden');
    wrap.innerHTML =
      `<div class="results-group">Results</div>` +
      searchResults
        .map((r, i) => {
          const added = addedVids.has(r.videoId);
          return `<button type="button" class="r-item${added ? ' added' : ''}" data-ridx="${i}">
            <span class="r-thumb">
              <img src="${esc(r.thumb)}" alt="" loading="lazy" />
              ${r.duration ? `<span class="r-dur">${fmt(r.duration)}</span>` : ''}
              <span class="r-add">${added ? '✓' : '+'}</span>
            </span>
            <span class="r-info">
              <span class="r-title">${esc(r.title)}</span>
              <span class="r-sub">${esc(r.author || 'YouTube')}</span>
            </span>
          </button>`;
        })
        .join('');
  }

  function refreshAddedMarks() {
    const items = document.querySelectorAll('.r-item');
    if (!items.length) return;
    items.forEach((el) => {
      const r = searchResults[Number(el.getAttribute('data-ridx'))];
      const added = Boolean(r && addedVids.has(r.videoId));
      el.classList.toggle('added', added);
      const a = el.querySelector('.r-add');
      if (a) a.textContent = added ? '✓' : '+';
    });
  }

  function resetSearchToIdle() {
    searchToken++;
    searchLoading = false;
    searchDone = false;
    searchError = '';
    searchResults = [];
    lastHandledInput = '';
    $('searchInput').value = '';
    renderSearch();
  }

  function onSearchInput() {
    const q = $('searchInput').value.trim();
    $('searchClear').classList.toggle('hidden', !q);
    clearTimeout(searchInputDebounce);
    if (!q) {
      resetSearchToIdle();
      return;
    }
    searchInputDebounce = setTimeout(() => runSearch(q), 380);
  }

  async function runSearch(q) {
    q = q.trim();
    if (!q) return;
    const vid = parseVideoId(q);
    if (vid) {
      if (q === lastHandledInput) return;
      lastHandledInput = q;
      await addFromLink(q);
      return;
    }
    if (q === lastHandledInput && searchDone) return;
    const token = ++searchToken;
    searchLoading = true;
    searchDone = false;
    searchError = '';
    renderSearch();
    try {
      const res = await fetch('/api/search?q=' + encodeURIComponent(q));
      const data = await res.json().catch(() => ({}));
      if (token !== searchToken) return;
      if (!res.ok) throw new Error(data.error || 'Search failed.');
      searchResults = data.results || [];
      lastHandledInput = q;
      searchDone = true;
    } catch (err) {
      if (token !== searchToken) return;
      searchResults = [];
      searchError = 'Couldn’t search YouTube right now — paste a link instead, or try again.';
      lastHandledInput = '';
      searchDone = true;
    }
    searchLoading = false;
    renderSearch();
  }

  async function addFromLink(q) {
    try {
      const res = await fetch('/api/resolve?input=' + encodeURIComponent(q));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        lastHandledInput = '';
        showToast(data.error || 'Couldn’t find that video.');
        return;
      }
      addVideo(data.video);
      if ($('searchInput').value.trim() === q) resetSearchToIdle();
    } catch {
      lastHandledInput = '';
      showToast('Couldn’t reach the server — try again.');
    }
  }

  function addVideo(video) {
    if (!video || !video.videoId) return;
    if (!send({ type: 'addVideo', video })) {
      showToast('Not connected — try again in a moment.');
      return;
    }
    showToast(`Added “${truncate(video.title || 'track', 44)}”`);
  }

  /* --------------------------- yt player ----------------------------- */

  function nowServer() {
    return Date.now() + clockOffset;
  }

  function targetPos() {
    const s = roomState;
    if (!s) return 0;
    const item = currentItem();
    let p = Number(s.position) || 0;
    if (s.playing) p += (nowServer() - s.serverTime) / 1000;
    if (item && item.duration) p = Math.min(p, Math.max(0, item.duration - 0.15));
    return Math.max(0, p);
  }

  function ensurePlayer() {
    if (player) return;
    if (window.YT && window.YT.Player) {
      playerLoadFailed = false;
      createPlayer();
    }
  }

  function createPlayer() {
    if (player || !window.YT || !window.YT.Player) return;
    try {
      player = new YT.Player('ytplayer', {
        width: '100%',
        height: '100%',
        playerVars: {
          controls: IS_IOS ? 1 : 0,
          disablekb: 1,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
          fs: 0,
          enablejsapi: 1,
          origin: location.origin,
        },
        events: {
          onReady: () => {
            playerReady = true;
            playerLoadFailed = false;
            $('playerError').classList.add('hidden');
            applyVolumeToPlayer();
            syncPlayer();
            updateCover();
          },
          onStateChange: (e) => {
            if (!window.YT) return;
            if (e.data === YT.PlayerState.PLAYING) {
              startedPlayingFor = loadedItem ? loadedItem.id : null;
              if (IS_IOS) revealReadyAt = 0;
              errorRetryFor = null;
              errorRetryCount = 0;
              hideGate();
              alignOnPlay();
            } else if (e.data === YT.PlayerState.ENDED) {
              handleEnded();
            } else if (e.data === YT.PlayerState.PAUSED) {
              if (roomState && roomState.playing) scheduleGateCheck();
            }
          },
          onError: (e) => onPlayerError(e),
        },
      });
    } catch {}
  }

  window.onYouTubeIframeAPIReady = () => {
    if (inRoom) ensurePlayer();
  };

  function seekPlayer(target, coverMs) {
    try {
      player.seekTo(target, true);
    } catch {
      return;
    }
    if (coverMs) revealReadyAt = Math.max(revealReadyAt, Date.now() + coverMs);
  }

  function setCover(item, mode) {
    const cover = $('stageCover');
    if (cover.getAttribute('data-mode') !== mode) cover.setAttribute('data-mode', mode);
    const art = $('coverArt');
    if (art.getAttribute('src') !== item.thumb) art.src = item.thumb;
    const label = mode === 'paused' ? 'Paused — click to resume' : 'Tuning in…';
    if ($('coverTuningLabel').textContent !== label) $('coverTuningLabel').textContent = label;
  }

  function updateCover() {
    const cover = $('stageCover');
    const s = roomState;
    const item = currentItem();
    if (!s || !item) {
      cover.classList.add('hidden');
      cover.classList.remove('off');
      return;
    }
    cover.classList.remove('hidden');
    if (playerLoadFailed && !playerReady) {
      cover.classList.add('hidden');
      return;
    }
    if (!s.playing) {
      setCover(item, 'paused');
      cover.classList.remove('off');
      return;
    }
    if (IS_IOS && gateVisible) {
      cover.classList.add('hidden');
      cover.classList.remove('off');
      return;
    }
    let st = -1;
    if (playerReady && player) {
      try {
        st = player.getPlayerState();
      } catch {}
    }
    if (playerReady && st === 1 && Date.now() >= revealReadyAt) {
      cover.classList.add('off');
      return;
    }
    setCover(item, 'tuning');
    cover.classList.remove('off');
  }

  function alignOnPlay() {
    if (!roomState || !roomState.playing || !playerReady || !player) return;
    const item = currentItem();
    if (!item || !loadedItem || loadedItem.id !== item.id) return;
    if (alignedFor === item.id) return;
    alignedFor = item.id;
    let ct;
    try {
      ct = player.getCurrentTime();
    } catch {
      return;
    }
    const target = targetPos();
    if (Math.abs(ct - target) > 0.3) {
      seekPlayer(target, 2800);
    }
  }

  function syncPlayer() {
    if (!roomState) return;
    const item = currentItem();
    if (!playerReady || !player) {
      if (playerLoadFailed && item) {
        $('playerError').classList.remove('hidden');
        $('screenEmpty').classList.add('hidden');
      }
      return;
    }
    if (!item) {
      if (loadedItem) {
        loadedItem = null;
        startedPlayingFor = null;
        playerTouchedFor = null;
        hideGate();
        try {
          player.stopVideo();
        } catch {}
      }
      return;
    }
    const target = targetPos();
    if (!loadedItem || loadedItem.id !== item.id) {
      loadedItem = { id: item.id, videoId: item.videoId };
      alignedFor = null;
      failedSentFor = null;
      startedPlayingFor = null;
      playerTouchedFor = null;
      errorRetryFor = null;
      errorRetryCount = 0;
      clearTimeout(errorRetryTimer);
      errorRetryTimer = null;
      revealReadyAt = Date.now() + (roomState.playing ? 4200 : 0);
      hideGate();
      try {
        // WebKit (iOS) blocks scripted playback: cue there and let the user's tap on the
        // player start it. Elsewhere, load and play immediately when the room is playing.
        if (roomState.playing && !IS_IOS) player.loadVideoById({ videoId: item.videoId, startSeconds: target });
        else player.cueVideoById({ videoId: item.videoId, startSeconds: target });
      } catch {}
      if (roomState.playing) scheduleGateCheck();
      return;
    }
    enforce();
  }

  function enforce() {
    if (!playerReady || !player || !roomState) return;
    const s = roomState;
    const item = currentItem();
    if (!item || !loadedItem || loadedItem.id !== item.id) return;
    let st;
    let ct;
    try {
      st = player.getPlayerState();
      ct = player.getCurrentTime();
    } catch {
      return;
    }
    const target = targetPos();
    if (s.playing) {
      if (st === 0) {
        handleEnded();
        return;
      }
      if (st === -1 || st === 5) {
        if (IS_IOS) {
          // WebKit blocks scripted playback; the gate points the user at the player's play button.
          scheduleGateCheck();
        } else {
          seekPlayer(target, 2200);
          try {
            player.playVideo();
          } catch {}
          scheduleGateCheck();
        }
      } else if (st === 2) {
        if (IS_IOS) {
          // Resume only if the user already started this track (WebKit allows that); otherwise gate.
          if (startedPlayingFor === item.id) {
            try {
              player.playVideo();
            } catch {}
          }
          scheduleGateCheck();
        } else {
          if (Math.abs(ct - target) > 1.5) seekPlayer(target, 2200);
          try {
            player.playVideo();
          } catch {}
          scheduleGateCheck();
        }
      } else if (st === 1 && Math.abs(ct - target) > 0.8) {
        seekPlayer(target, 2400);
      }
    } else {
      if (st === 1) {
        try {
          player.pauseVideo();
        } catch {}
      }
      if ((st === 1 || st === 2 || st === 5 || st === 0 || st === -1) && Math.abs(ct - target) > 0.5) {
        try {
          player.seekTo(target, true);
        } catch {}
      }
      if (st !== 1) hideGate();
    }
    if (!item.duration) {
      try {
        const d = player.getDuration();
        if (d > 0 && Number.isFinite(d)) send({ type: 'duration', itemId: item.id, duration: Math.round(d) });
      } catch {}
    }
  }

  function handleEnded() {
    const s = roomState;
    const item = currentItem();
    if (!s || !item || !s.playing) return;
    send({ type: 'ended', itemId: item.id });
  }

  function onPlayerError(e) {
    const code = e && typeof e.data === 'number' ? e.data : 0;
    const s = roomState;
    const item = currentItem();
    if (!s || !item || !loadedItem || loadedItem.id !== item.id) return;

    if (IS_IOS && startedPlayingFor !== item.id && playerTouchedFor !== item.id) {
      // On iOS the player fires errors (often a false 150) when playback is attempted before
      // the user has tapped the player. Never treat that as unembeddable: wait for the tap.
      showGate();
      return;
    }
    if (!s.playing) return;
    if (failedSentFor === item.id) return;

    const retryLimit = IS_IOS ? 2 : 1;
    if (errorRetryFor !== item.id) {
      errorRetryFor = item.id;
      errorRetryCount = 0;
    }
    // Error 100 = video is gone/private: no point retrying.
    if (code !== 100 && errorRetryCount < retryLimit) {
      errorRetryCount += 1;
      showToast(`Playback hiccup (YouTube error ${code}) — retrying…`, 1800);
      clearTimeout(errorRetryTimer);
      errorRetryTimer = setTimeout(() => retryCurrent(item), 700);
      return;
    }

    failedSentFor = item.id;
    showToast(`Video can’t be embedded here (YouTube error ${code}) — skipping it.`, 3200);
    send({ type: 'failed', itemId: item.id });
  }

  function retryCurrent(item) {
    errorRetryTimer = null;
    if (!roomState || !playerReady || !player) return;
    const cur = currentItem();
    if (!cur || cur.id !== item.id) return;
    alignedFor = null;
    startedPlayingFor = null;
    playerTouchedFor = null;
    revealReadyAt = Date.now() + 4200;
    try {
      if (IS_IOS) {
        player.cueVideoById({ videoId: item.videoId, startSeconds: roomState.playing ? targetPos() : 0 });
      } else if (roomState.playing) {
        player.loadVideoById({ videoId: item.videoId, startSeconds: targetPos() });
      } else {
        player.cueVideoById({ videoId: item.videoId, startSeconds: targetPos() });
      }
    } catch {}
    if (roomState.playing) {
      if (IS_IOS) showGate();
      else scheduleGateCheck();
    }
  }

  function scheduleGateCheck(delay) {
    if (gateVisible || gateTimer) return;
    gateTimer = setTimeout(() => {
      gateTimer = null;
      if (!roomState || !roomState.playing || !playerReady || !player) return;
      let st;
      try {
        st = player.getPlayerState();
      } catch {
        return;
      }
      if (st === 1 || st === 3) hideGate();
      else showGate();
    }, delay || (IS_IOS ? 1500 : 1400));
  }

  function showGate() {
    if (!roomState || !roomState.playing || !currentItem()) return;
    clearTimeout(gateTimer);
    gateTimer = null;
    gateVisible = true;
    $('gate').classList.toggle('ios', IS_IOS);
    if (IS_IOS) {
      $('gateLabel').innerHTML =
        'Tap ▶ in the video to start playback<span class="gate-hint">No sound? Turn off Silent mode and raise the volume.</span>';
    } else {
      $('gateLabel').textContent = 'Tap to join playback';
    }
    $('gate').classList.remove('hidden');
    updateCover();
  }

  function hideGate() {
    clearTimeout(gateTimer);
    gateTimer = null;
    if (!gateVisible && $('gate').classList.contains('hidden')) return;
    gateVisible = false;
    $('gate').classList.add('hidden');
    updateCover();
  }

  function retryFromGesture() {
    if (!playerReady || !player || !roomState || !roomState.playing) return;
    const target = targetPos();
    revealReadyAt = Math.max(revealReadyAt, Date.now() + 2400);
    try {
      player.playVideo();
      const ct = player.getCurrentTime();
      if (!(ct > 0) || Math.abs(ct - target) > 0.75) player.seekTo(target, true);
    } catch {}
    scheduleGateCheck();
  }

  /* ---------------------------- progress ----------------------------- */

  function paintProgress(pos, dur) {
    const frac = dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
    const pct = frac * 100;
    $('progressFill').style.width = pct + '%';
    $('progressKnob').style.left = pct + '%';
    $('progress').setAttribute('aria-valuenow', String(Math.round(pct)));
  }

  function tickProgress() {
    updateCover();
    const s = roomState;
    const item = currentItem();
    if (!s || !item) {
      paintProgress(0, 0);
      $('curTime').textContent = '0:00';
      $('durTime').textContent = '--:--';
      return;
    }
    const dur = item.duration || 0;
    if (dragging) return;
    let pos = targetPos();
    if (playerReady && player && loadedItem && loadedItem.id === item.id) {
      try {
        const st = player.getPlayerState();
        const ct = player.getCurrentTime();
        if ((st === 1 || st === 2) && ct > 0) pos = ct;
      } catch {}
    }
    if (dur > 0) pos = Math.min(pos, dur);
    paintProgress(pos, dur);
    $('curTime').textContent = fmt(pos);
    $('durTime').textContent = dur > 0 ? fmt(dur) : '--:--';
  }

  function progressFrac(clientX) {
    const r = $('progress').getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }

  /* ----------------------------- volume ------------------------------ */

  function applyVolumeUI() {
    const slider = $('volSlider');
    slider.value = String(volume);
    slider.style.setProperty('--vol', volume + '%');
    $('muteBtn').classList.toggle('muted', muted || volume === 0);
  }

  function applyVolumeToPlayer() {
    if (!playerReady || !player) return;
    try {
      player.setVolume(volume);
      if (muted || volume === 0) player.mute();
      else player.unMute();
    } catch {}
  }

  /* ----------------------------- toast ------------------------------- */

  function showToast(text, ms) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms || 2400);
  }

  function showLandingError(text) {
    $('landingError').textContent = text || '';
  }

  /* ----------------------------- tabs -------------------------------- */

  function switchTab(name) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.getAttribute('data-tab') === name));
    $('tab-search').classList.toggle('hidden', name !== 'search');
    $('tab-queue').classList.toggle('hidden', name !== 'queue');
  }

  /* ----------------------------- actions ----------------------------- */

  function togglePlay() {
    const s = roomState;
    if (!s) return;
    const item = currentItem();
    if (!item) {
      switchTab('search');
      showToast('Add a track first');
      return;
    }
    send({ type: s.playing ? 'pause' : 'play' });
  }

  async function copyInvite() {
    const url = location.origin + location.pathname + '?room=' + roomCode;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('copy failed');
      }
      showToast(`Invite link copied — room code ${roomCode}`);
    } catch {
      showToast(`Room code: ${roomCode}`);
    }
  }

  function startCreate() {
    const name = resolveName();
    showLandingError('');
    if (!send({ type: 'create', name })) pendingCreate = name;
  }

  function resolveName() {
    const raw = $('nameInput').value.trim().slice(0, 20);
    const name = raw || getSavedName() || defaultName();
    writeStore('name', name);
    return name;
  }

  /* ------------------------------ events ----------------------------- */

  function bindUi() {
    $('createBtn').addEventListener('click', startCreate);

    $('joinForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const code = normalizeCode($('codeInput').value);
      $('codeInput').value = code;
      if (code.length < 4) {
        showLandingError('Enter the room code from the person hosting.');
        $('codeInput').focus();
        return;
      }
      const name = resolveName();
      showLandingError('');
      if (!send({ type: 'join', code, name })) pendingJoin = { code, name };
    });

    $('codeInput').addEventListener('input', () => {
      const c = normalizeCode($('codeInput').value);
      if ($('codeInput').value !== c) $('codeInput').value = c;
    });

    $('nameInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('codeInput').focus();
      }
    });

    $('codeBtn').addEventListener('click', copyInvite);

    $('leaveBtn').addEventListener('click', () => {
      pendingJoin = null;
      pendingCreate = null;
      if (ws) {
        try {
          ws.close();
        } catch {}
      }
      leaveToLanding();
      connect();
    });

    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.getAttribute('data-tab')));
    });

    $('searchInput').addEventListener('input', onSearchInput);
    $('searchClear').addEventListener('click', () => {
      resetSearchToIdle();
      $('searchInput').focus();
    });
    $('searchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      clearTimeout(searchInputDebounce);
      const q = $('searchInput').value.trim();
      if (!q) return;
      lastHandledInput = '';
      runSearch(q);
    });

    $('searchResults').addEventListener('click', (e) => {
      const el = e.target.closest('.r-item');
      if (!el) return;
      const r = searchResults[Number(el.getAttribute('data-ridx'))];
      if (!r) return;
      addVideo({ videoId: r.videoId, title: r.title, author: r.author, duration: r.duration });
    });

    $('queueList').addEventListener('click', (e) => {
      const rm = e.target.closest('[data-remove]');
      if (rm) {
        e.stopPropagation();
        send({ type: 'remove', id: rm.getAttribute('data-remove') });
        return;
      }
      const row = e.target.closest('.q-item');
      if (!row || !roomState) return;
      const idx = Number(row.getAttribute('data-index'));
      if (idx === roomState.index) {
        if (!roomState.playing) send({ type: 'play' });
      } else {
        send({ type: 'jump', index: idx });
      }
    });

    $('playBtn').addEventListener('click', togglePlay);
    $('nextBtn').addEventListener('click', () => send({ type: 'next' }));
    $('prevBtn').addEventListener('click', () => send({ type: 'prev' }));

    const progressEl = $('progress');
    progressEl.addEventListener('pointerdown', (e) => {
      const item = currentItem();
      if (!item || !item.duration) return;
      dragging = true;
      dragFrac = progressFrac(e.clientX);
      progressEl.classList.add('active');
      try {
        progressEl.setPointerCapture(e.pointerId);
      } catch {}
      paintProgress(dragFrac * item.duration, item.duration);
      e.preventDefault();
    });
    progressEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const item = currentItem();
      if (!item) return;
      dragFrac = progressFrac(e.clientX);
      paintProgress(dragFrac * (item.duration || 0), item.duration || 0);
      $('curTime').textContent = fmt(dragFrac * (item.duration || 0));
    });
    const endDrag = (e, commit) => {
      if (!dragging) return;
      dragging = false;
      progressEl.classList.remove('active');
      try {
        progressEl.releasePointerCapture(e.pointerId);
      } catch {}
      const item = currentItem();
      if (commit && item && item.duration) send({ type: 'seek', position: dragFrac * item.duration });
    };
    progressEl.addEventListener('pointerup', (e) => endDrag(e, true));
    progressEl.addEventListener('pointercancel', (e) => endDrag(e, false));

    $('gate').addEventListener('click', (e) => {
      e.stopPropagation();
      retryFromGesture();
    });

    $('stageCover').addEventListener('click', () => {
      if ($('stageCover').getAttribute('data-mode') === 'paused') togglePlay();
    });

    $('volSlider').addEventListener('input', () => {
      volume = Number($('volSlider').value);
      writeStore('volume', volume);
      if (volume > 0 && muted) {
        muted = false;
        writeStore('muted', '0');
      }
      applyVolumeUI();
      applyVolumeToPlayer();
    });
    $('muteBtn').addEventListener('click', () => {
      if (volume === 0) {
        volume = 60;
        writeStore('volume', volume);
      }
      muted = !muted;
      writeStore('muted', muted ? '1' : '0');
      applyVolumeUI();
      applyVolumeToPlayer();
    });

    document.addEventListener('keydown', (e) => {
      if (e.code !== 'Space') return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (!inRoom) return;
      e.preventDefault();
      togglePlay();
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && inRoom) syncPlayer();
    });

    // A tap inside the cross-origin player moves focus to its iframe / blurs this window.
    const markPlayerTouched = () => {
      if (inRoom && roomState && roomState.playing && loadedItem) playerTouchedFor = loadedItem.id;
    };
    window.addEventListener('blur', markPlayerTouched);
    document.addEventListener('focusin', (e) => {
      if (e.target && e.target.id === 'ytplayer') markPlayerTouched();
    });
  }

  /* ------------------------------- init ------------------------------ */

  function init() {
    enablePlaybackAudioSession();
    bindUi();
    applyVolumeUI();

    const params = new URLSearchParams(location.search);
    const roomParam = normalizeCode(params.get('room') || '');
    const saved = getSavedName();
    $('nameInput').value = saved;
    if (roomParam) $('codeInput').value = roomParam;

    connect();
    if (roomParam && saved) pendingJoin = { code: roomParam, name: saved };

    setInterval(tickProgress, 250);
    setInterval(enforce, 1000);

    setTimeout(() => {
      if (!playerReady && inRoom && !(window.YT && window.YT.Player)) {
        playerLoadFailed = true;
        if (currentItem() && roomState) {
          $('screenEmpty').classList.add('hidden');
          $('playerError').classList.remove('hidden');
          updateCover();
        }
      }
    }, 10000);

    if (inRoom) ensurePlayer();
  }

  init();
})();
