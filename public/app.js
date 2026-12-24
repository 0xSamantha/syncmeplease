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

  let audio = null;
  let loadedItem = null;
  let needInitialSeek = false;
  let playBlocked = false;
  let playAttemptAt = 0;
  let failedSentFor = null;
  let errorRetryFor = null;
  let errorRetryCount = 0;
  let errorRetryTimer = null;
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
    ensureAudio();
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
    needInitialSeek = false;
    playBlocked = false;
    failedSentFor = null;
    errorRetryFor = null;
    errorRetryCount = 0;
    clearTimeout(errorRetryTimer);
    errorRetryTimer = null;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {}
    }
    updateMediaSession(null);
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
    roomState = state;
    addedVids = new Set(state.queue.map((it) => it.videoId));
    render();
    syncPlayer();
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

  /* --------------------------- audio player -------------------------- */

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

  function ensureAudio() {
    if (audio) return audio;
    audio = $('audio');
    if (!audio) return null;
    audio.addEventListener('loadedmetadata', () => {
      const item = loadedItem;
      if (!item) return;
      const cur = currentItem();
      if (!cur || cur.id !== item.id) return;
      if (needInitialSeek) {
        needInitialSeek = false;
        seekAudio(targetPos());
      }
      reportDuration();
      if (roomState && roomState.playing) tryPlay();
      updateCover();
    });
    audio.addEventListener('playing', () => {
      playBlocked = false;
      errorRetryFor = null;
      errorRetryCount = 0;
      updateCover();
    });
    audio.addEventListener('play', () => {
      playBlocked = false;
      updateCover();
    });
    audio.addEventListener('pause', () => updateCover());
    audio.addEventListener('ended', () => handleEnded());
    audio.addEventListener('error', () => onAudioError());
    applyVolumeToAudio();
    return audio;
  }

  function reportDuration() {
    const s = roomState;
    const item = currentItem();
    if (!s || !item || item.duration || !audio) return;
    const d = audio.duration;
    if (Number.isFinite(d) && d > 0) send({ type: 'duration', itemId: item.id, duration: Math.round(d) });
  }

  function tryPlay() {
    if (!audio || !roomState || !roomState.playing) return;
    if (!audio.paused || audio.ended) return;
    const now = Date.now();
    if (now - playAttemptAt < 1200) return;
    playAttemptAt = now;
    let p;
    try {
      p = audio.play();
    } catch {
      return;
    }
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (!err || err.name !== 'AbortError') {
          // NotAllowedError (needs a tap) or a transient load error
          playBlocked = true;
          updateCover();
        }
      });
    }
  }

  function seekAudio(target) {
    if (!audio) return;
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    const t = Math.max(0, dur > 0 ? Math.min(target, dur - 0.15) : target);
    try {
      audio.currentTime = t;
    } catch {}
  }

  function syncPlayer() {
    ensureAudio();
    if (!audio || !roomState) return;
    const item = currentItem();
    if (!item) {
      if (loadedItem) {
        loadedItem = null;
        needInitialSeek = false;
        playBlocked = false;
        clearTimeout(errorRetryTimer);
        errorRetryTimer = null;
        try {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        } catch {}
        updateMediaSession(null);
      }
      updateCover();
      return;
    }
    if (!loadedItem || loadedItem.id !== item.id) {
      loadedItem = { id: item.id, videoId: item.videoId };
      needInitialSeek = true;
      playBlocked = false;
      failedSentFor = null;
      errorRetryFor = null;
      errorRetryCount = 0;
      clearTimeout(errorRetryTimer);
      errorRetryTimer = null;
      playAttemptAt = 0;
      try {
        audio.pause();
        audio.src = '/api/audio/' + encodeURIComponent(item.videoId);
        audio.load();
      } catch {}
      updateMediaSession(item);
      if (roomState.playing) tryPlay();
      updateCover();
      return;
    }
    enforceAudio();
    updateCover();
  }

  function enforceAudio() {
    if (!audio || !roomState) return;
    const s = roomState;
    const item = currentItem();
    if (!item || !loadedItem || loadedItem.id !== item.id) return;
    const ready = audio.readyState >= 1;
    const target = targetPos();
    if (ready && needInitialSeek) {
      needInitialSeek = false;
      seekAudio(target);
    }
    if (s.playing) {
      if (audio.ended) {
        handleEnded();
        return;
      }
      if (audio.paused) {
        if (ready) tryPlay();
      } else if (ready && Math.abs(audio.currentTime - target) > 0.8) {
        seekAudio(target);
      }
      reportDuration();
    } else {
      if (!audio.paused) {
        try {
          audio.pause();
        } catch {}
      }
      if (ready && Math.abs(audio.currentTime - target) > 0.5) seekAudio(target);
    }
    updateCover();
  }

  function handleEnded() {
    const s = roomState;
    const item = currentItem();
    if (!s || !item || !s.playing) return;
    send({ type: 'ended', itemId: item.id });
  }

  function onAudioError() {
    const s = roomState;
    const item = currentItem();
    if (!s || !item || !loadedItem || loadedItem.id !== item.id) return;
    if (failedSentFor === item.id) return;
    if (errorRetryFor !== item.id) {
      errorRetryFor = item.id;
      errorRetryCount = 0;
    }
    if (errorRetryCount < 1) {
      errorRetryCount += 1;
      showToast('Audio hiccup — retrying…', 1600);
      clearTimeout(errorRetryTimer);
      errorRetryTimer = setTimeout(() => retryCurrent(item), 800);
      return;
    }
    failedSentFor = item.id;
    showToast('Couldn’t play audio for this video — skipping it.', 3200);
    send({ type: 'failed', itemId: item.id });
  }

  function retryCurrent(item) {
    errorRetryTimer = null;
    if (!audio || !roomState) return;
    const cur = currentItem();
    if (!cur || cur.id !== item.id) return;
    needInitialSeek = true;
    playBlocked = false;
    playAttemptAt = 0;
    try {
      audio.pause();
      audio.src = '/api/audio/' + encodeURIComponent(item.videoId) + '?retry=' + Date.now();
      audio.load();
    } catch {}
    if (roomState.playing) tryPlay();
    updateCover();
  }

  function setCover(item, mode) {
    const cover = $('stageCover');
    if (cover.getAttribute('data-mode') !== mode) cover.setAttribute('data-mode', mode);
    const bg = `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`;
    const art = $('coverArt');
    if (art.getAttribute('src') !== bg) art.src = bg;
    const card = $('coverArtCard');
    if (card.getAttribute('src') !== bg) card.src = bg;
  }

  function updateCover() {
    const cover = $('stageCover');
    const s = roomState;
    const item = currentItem();
    if (!s || !item) {
      cover.classList.add('hidden');
      return;
    }
    let mode;
    if (!s.playing) mode = 'paused';
    else if (playBlocked) mode = 'blocked';
    else if (audio && !audio.paused && !audio.ended && audio.readyState >= 2) mode = 'playing';
    else mode = 'tuning';
    setCover(item, mode);
    cover.classList.remove('hidden');
    updateMediaSessionState(s.playing);
  }

  function resumeFromGesture() {
    ensureAudio();
    if (!audio || !roomState) return;
    const s = roomState;
    const item = currentItem();
    if (!item || !s.playing) return;
    if (needInitialSeek && audio.readyState < 1) return;
    playAttemptAt = 0;
    const target = targetPos();
    if (audio.readyState >= 1 && Math.abs(audio.currentTime - target) > 0.75) seekAudio(target);
    playBlocked = false;
    let p;
    try {
      p = audio.play();
    } catch {}
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (!err || err.name !== 'AbortError') {
          playBlocked = true;
          updateCover();
        }
      });
    }
    updateCover();
  }

  function updateMediaSession(item) {
    if (!('mediaSession' in navigator)) return;
    try {
      if (!item) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
        return;
      }
      if (window.MediaMetadata) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: item.title || 'Track',
          artist: item.author || 'YouTube',
          artwork: [
            { src: `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`, sizes: '480x360', type: 'image/jpeg' },
          ],
        });
      }
      navigator.mediaSession.setActionHandler('play', () => send({ type: 'play' }));
      navigator.mediaSession.setActionHandler('pause', () => send({ type: 'pause' }));
      navigator.mediaSession.setActionHandler('nexttrack', () => send({ type: 'next' }));
      navigator.mediaSession.setActionHandler('previoustrack', () => send({ type: 'prev' }));
      navigator.mediaSession.setActionHandler('seekto', (d) => {
        if (d && Number.isFinite(d.seekTime)) send({ type: 'seek', position: d.seekTime });
      });
    } catch {}
  }

  function updateMediaSessionState(playing) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    } catch {}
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
    if (audio && loadedItem && loadedItem.id === item.id) {
      try {
        if (audio.readyState >= 1 && Number.isFinite(audio.currentTime) && audio.currentTime > 0) pos = audio.currentTime;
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

  function applyVolumeToAudio() {
    if (!audio) return;
    try {
      audio.volume = Math.max(0, Math.min(1, volume / 100));
      audio.muted = muted || volume === 0;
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

    $('stageCover').addEventListener('click', () => {
      const mode = $('stageCover').getAttribute('data-mode');
      if (!roomState) return;
      if (mode === 'paused') {
        if (!currentItem()) return;
        // Start the audio inside the tap itself so iOS treats it as user-initiated,
        // then let the server broadcast confirm the room-wide play.
        if (audio && audio.readyState >= 1) {
          seekAudio(targetPos());
          try {
            const p = audio.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {}
        }
        send({ type: 'play' });
      } else if (mode === 'blocked' || mode === 'tuning') {
        if (roomState.playing) resumeFromGesture();
      }
    });

    $('volSlider').addEventListener('input', () => {
      volume = Number($('volSlider').value);
      writeStore('volume', volume);
      if (volume > 0 && muted) {
        muted = false;
        writeStore('muted', '0');
      }
      applyVolumeUI();
      applyVolumeToAudio();
    });
    $('muteBtn').addEventListener('click', () => {
      if (volume === 0) {
        volume = 60;
        writeStore('volume', volume);
      }
      muted = !muted;
      writeStore('muted', muted ? '1' : '0');
      applyVolumeUI();
      applyVolumeToAudio();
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
  }

  /* ------------------------------- init ------------------------------ */

  function init() {
    enablePlaybackAudioSession();
    ensureAudio();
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
    setInterval(enforceAudio, 1000);
  }

  init();
})();
