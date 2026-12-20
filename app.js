'use strict';
/* aznplay — iPhone PWA music player (local files, synced lyrics, queue, playlists). */

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = t => { if (!isFinite(t) || t < 0) t = 0; const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}:${String(s).padStart(2,'0')}`; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem('aznplay.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem('aznplay.' + k, JSON.stringify(v)),
};
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 1800); }

/* ---------------- IndexedDB ---------------- */
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('aznplay', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('tracks', { keyPath: 'id' });
      r.result.createObjectStore('playlists', { keyPath: 'id' });
    };
    r.onsuccess = () => { db = r.result; res(); };
    r.onerror = () => rej(r.error);
  });
}
const tx = (store, mode, fn) => new Promise((res, rej) => {
  const t = db.transaction(store, mode); const s = t.objectStore(store); let out;
  const r = fn(s); if (r) r.onsuccess = () => { out = r.result; };
  t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
});
const dbAll = s => tx(s, 'readonly', st => st.getAll());
const dbPut = (s, v) => tx(s, 'readwrite', st => st.put(v));
const dbDel = (s, k) => tx(s, 'readwrite', st => st.delete(k));

/* ---------------- State ---------------- */
const S = {
  tracks: new Map(), playlists: [], artUrl: new Map(),
  liked: new Set(LS.get('liked', [])), recent: LS.get('recent', []), plays: LS.get('plays', {}),
  offsets: LS.get('offsets', {}),
  queue: LS.get('queue', []), qi: LS.get('qi', 0), orig: null,
  shuffle: LS.get('shuffle', false), repeat: LS.get('repeat', 'off'),
  tab: 'home', sub: null, libTab: 'songs', query: '',
  lyrics: null, showLyrics: false, sleepTimer: null, sleepEnd: false,
};
const audio = $('#audio');
let curUrl = null;

const art = id => S.artUrl.get(id);
const cur = () => S.tracks.get(S.queue[S.qi]);
const albumKey = t => (t.album || 'Unknown album') + '\u0001' + (t.albumArtist || t.artist || '');

/* ---------------- Tag parsing (ID3v2, MP4, FLAC) ---------------- */
const dec = (bytes, enc) => {
  const label = ['latin1', 'utf-16', 'utf-16be', 'utf-8'][enc] || 'utf-8';
  try { return new TextDecoder(label).decode(bytes).replace(/\0+$/, '').split('\0')[0].trim(); } catch { return ''; }
};
async function readTags(file) {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const str = (a, i, n) => String.fromCharCode(...a.slice(i, i + n));
  try {
    if (str(head, 0, 3) === 'ID3') return await id3(file, head);
    if (str(head, 0, 4) === 'fLaC') return await flac(file);
    if (str(head, 4, 4) === 'ftyp') return await mp4(file);
  } catch (e) { console.warn('tag parse failed', e); }
  return {};
}
async function id3(file, h) {
  const ver = h[3], size = (h[6] << 21) | (h[7] << 14) | (h[8] << 7) | h[9];
  const b = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
  const out = {}; let i = 0;
  if (h[5] & 0x40) { const ext = ver === 4 ? ((b[0] << 21) | (b[1] << 14) | (b[2] << 7) | b[3]) : ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) + 4; i = ext; }
  while (i + 10 < b.length) {
    const id = String.fromCharCode(b[i], b[i+1], b[i+2], b[i+3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const sz = ver === 4 ? ((b[i+4] << 21) | (b[i+5] << 14) | (b[i+6] << 7) | b[i+7]) : ((b[i+4] << 24) | (b[i+5] << 16) | (b[i+6] << 8) | b[i+7]) >>> 0;
    const d = b.subarray(i + 10, i + 10 + sz); i += 10 + sz;
    if (!sz) continue;
    if (id === 'TIT2') out.title = dec(d.subarray(1), d[0]);
    else if (id === 'TPE1') out.artist = dec(d.subarray(1), d[0]);
    else if (id === 'TPE2') out.albumArtist = dec(d.subarray(1), d[0]);
    else if (id === 'TALB') out.album = dec(d.subarray(1), d[0]);
    else if (id === 'TRCK') out.trackNo = parseInt(dec(d.subarray(1), d[0])) || 0;
    else if (id === 'APIC' && !out.art) {
      const enc = d[0]; let p = 1; while (d[p]) p++; const mime = dec(d.subarray(1, p), 0) || 'image/jpeg'; p += 2; // mime, null, pic type
      if (enc === 1 || enc === 2) { while (p + 1 < d.length && (d[p] || d[p+1])) p += 2; p += 2; } else { while (d[p]) p++; p++; }
      out.art = new Blob([d.slice(p)], { type: mime.includes('/') ? mime : 'image/' + mime.toLowerCase() });
    }
  }
  return out;
}
async function flac(file) {
  const out = {}; let pos = 4;
  for (let n = 0; n < 64; n++) {
    const h = new Uint8Array(await file.slice(pos, pos + 4).arrayBuffer());
    if (h.length < 4) break;
    const last = h[0] & 0x80, type = h[0] & 0x7f, len = (h[1] << 16) | (h[2] << 8) | h[3];
    if (type === 4 || (type === 6 && !out.art)) {
      const b = new Uint8Array(await file.slice(pos + 4, pos + 4 + len).arrayBuffer()); const v = new DataView(b.buffer);
      if (type === 4) {
        let p = 4 + v.getUint32(0, true); const cnt = v.getUint32(p, true); p += 4;
        for (let k = 0; k < cnt && p < b.length; k++) {
          const l = v.getUint32(p, true); const s = new TextDecoder().decode(b.subarray(p + 4, p + 4 + l)); p += 4 + l;
          const eq = s.indexOf('='); const key = s.slice(0, eq).toUpperCase(), val = s.slice(eq + 1);
          if (key === 'TITLE') out.title = val; else if (key === 'ARTIST') out.artist ??= val;
          else if (key === 'ALBUM') out.album = val; else if (key === 'ALBUMARTIST') out.albumArtist = val;
          else if (key === 'TRACKNUMBER') out.trackNo = parseInt(val) || 0;
        }
      } else {
        let p = 4; const ml = v.getUint32(p); const mime = new TextDecoder().decode(b.subarray(p + 4, p + 4 + ml)); p += 4 + ml;
        p += 4 + v.getUint32(p) + 16; const dl = v.getUint32(p); p += 4;
        out.art = new Blob([b.slice(p, p + dl)], { type: mime || 'image/jpeg' });
      }
    }
    pos += 4 + len; if (last) break;
  }
  return out;
}
async function mp4(file) {
  const out = {};
  const hdr = async (pos) => { const b = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer()); const v = new DataView(b.buffer);
    let size = v.getUint32(0), hl = 8; const type = String.fromCharCode(...b.slice(4, 8));
    if (size === 1) { size = Number(v.getBigUint64(8)); hl = 16; } else if (size === 0) size = file.size - pos;
    return { size, type, hl }; };
  let pos = 0, moov = null;
  while (pos < file.size) { const a = await hdr(pos); if (a.size < 8) break; if (a.type === 'moov') { moov = [pos, a]; break; } pos += a.size; }
  if (!moov) return out;
  const b = new Uint8Array(await file.slice(moov[0], moov[0] + moov[1].size).arrayBuffer()); const v = new DataView(b.buffer);
  const kids = (s, e) => { const r = []; while (s + 8 <= e) { const sz = v.getUint32(s); if (sz < 8) break; r.push({ type: String.fromCharCode(...b.slice(s + 4, s + 8)), s, e: s + sz }); s += sz; } return r; };
  const find = (list, t) => list.find(x => x.type === t);
  const udta = find(kids(8, b.length), 'udta'); if (!udta) return out;
  const meta = find(kids(udta.s + 8, udta.e), 'meta'); if (!meta) return out;
  const ilst = find(kids(meta.s + 12, meta.e), 'ilst'); if (!ilst) return out;
  for (const it of kids(ilst.s + 8, ilst.e)) {
    const d = find(kids(it.s + 8, it.e), 'data'); if (!d) continue;
    const payload = b.subarray(d.s + 16, d.e); const txt = () => new TextDecoder().decode(payload);
    const k = it.type.replace('\u00a9', '@');
    if (k === '@nam') out.title = txt(); else if (k === '@ART') out.artist = txt(); else if (k === '@alb') out.album = txt();
    else if (k === 'aART') out.albumArtist = txt(); else if (k === 'trkn' && payload.length >= 4) out.trackNo = (payload[2] << 8) | payload[3];
    else if (k === 'covr') out.art = new Blob([payload.slice()], { type: v.getUint32(d.s + 8) === 14 ? 'image/png' : 'image/jpeg' });
  }
  return out;
}
const probeDuration = blob => new Promise(res => {
  const a = new Audio(); const u = URL.createObjectURL(blob); let done = false;
  const fin = d => { if (done) return; done = true; URL.revokeObjectURL(u); res(isFinite(d) ? d : 0); };
  a.preload = 'metadata'; a.onloadedmetadata = () => fin(a.duration); a.onerror = () => fin(0); setTimeout(() => fin(0), 6000); a.src = u;
});

/* ---------------- Import / library ---------------- */
async function importFiles(files) {
  files = [...files]; if (!files.length) return;
  navigator.storage?.persist?.();
  let n = 0;
  for (const f of files) {
    toast(`Adding ${++n} of ${files.length}…`);
    const tags = await readTags(f);
    let title = tags.title, artist = tags.artist;
    if (!title) { const base = f.name.replace(/\.[^.]+$/, ''); const m = base.split(' - '); if (m.length > 1 && !artist) { artist = m[0].trim(); title = m.slice(1).join(' - ').trim(); } else title = base; }
    const t = { id: uid(), title, artist: artist || 'Unknown artist', album: tags.album || '', albumArtist: tags.albumArtist || '',
      trackNo: tags.trackNo || 0, art: tags.art || null, duration: await probeDuration(f), added: Date.now(),
      file: new Blob([f], { type: f.type || 'audio/mpeg' }) };
    await dbPut('tracks', t); addTrack(t);
  }
  toast(`Added ${files.length} song${files.length > 1 ? 's' : ''}`); render();
}
function addTrack(t) { S.tracks.set(t.id, t); if (t.art) S.artUrl.set(t.id, URL.createObjectURL(t.art)); }
async function deleteTrack(id) {
  await dbDel('tracks', id); S.tracks.delete(id); S.liked.delete(id); saveLiked();
  for (const p of S.playlists) if (p.ids.includes(id)) { p.ids = p.ids.filter(x => x !== id); await dbPut('playlists', p); }
  const wasCur = S.queue[S.qi] === id; const idx = S.queue.indexOf(id);
  S.queue = S.queue.filter(x => x !== id); if (idx > -1 && idx < S.qi) S.qi--;
  if (wasCur) { audio.pause(); S.qi = Math.min(S.qi, S.queue.length - 1); if (S.queue.length) load(false); else { S.qi = 0; updateUI(); } }
  saveQueue(); render();
}
const saveLiked = () => LS.set('liked', [...S.liked]);
const saveQueue = () => { LS.set('queue', S.queue); LS.set('qi', S.qi); };
function toggleLike(id) { S.liked.has(id) ? S.liked.delete(id) : S.liked.add(id); saveLiked(); toast(S.liked.has(id) ? 'Added to Liked songs' : 'Removed from Liked songs'); updateUI(); render(); }

/* ---------------- Playback ---------------- */
function playList(ids, start = 0, shuffle = false) {
  ids = ids.filter(id => S.tracks.has(id)); if (!ids.length) return;
  S.orig = null; S.queue = [...ids]; S.qi = start; S.shuffle = shuffle; LS.set('shuffle', shuffle);
  if (shuffle) { S.orig = [...ids]; const first = shuffle && start === 0 ? Math.floor(Math.random() * ids.length) : start; const c = S.queue.splice(first, 1)[0]; shuffleArr(S.queue); S.queue.unshift(c); S.qi = 0; }
  load(true);
}
function shuffleArr(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function load(autoplay, startAt = 0) {
  const t = cur(); if (!t) return;
  if (curUrl) URL.revokeObjectURL(curUrl);
  curUrl = URL.createObjectURL(t.file); audio.src = curUrl;
  if (startAt) audio.addEventListener('loadedmetadata', () => { audio.currentTime = startAt; }, { once: true });
  if (autoplay) { audio.play().catch(() => {}); countPlay(t.id); }
  S.lyrics = null; if (S.showLyrics) loadLyrics();
  saveQueue(); setMediaSession(t); updateUI(); tint(t.id); render();
}
function countPlay(id) {
  S.plays[id] = (S.plays[id] || 0) + 1; LS.set('plays', S.plays);
  S.recent = [id, ...S.recent.filter(x => x !== id)].slice(0, 30); LS.set('recent', S.recent);
}
function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === 'one') { audio.currentTime = 0; audio.play(); return; }
  if (S.qi < S.queue.length - 1) S.qi++;
  else if (S.repeat === 'all' || !auto) S.qi = 0;
  else { audio.pause(); audio.currentTime = 0; return; }
  load(true);
}
function prev() { if (audio.currentTime > 3 || S.qi === 0) { audio.currentTime = 0; return; } S.qi--; load(true); }
function togglePlay() { if (!cur()) return; if (audio.paused) { if (!audio.src) load(true); else audio.play(); } else audio.pause(); }
function playNext(id) { if (!S.queue.length) return playList([id]); S.queue.splice(S.qi + 1, 0, id); saveQueue(); toast('Playing next'); }
function addToQueue(id) { if (!S.queue.length) return playList([id]); S.queue.push(id); saveQueue(); toast('Added to queue'); }
function toggleShuffle() {
  S.shuffle = !S.shuffle; LS.set('shuffle', S.shuffle);
  const id = S.queue[S.qi];
  if (S.shuffle) { S.orig = [...S.queue]; const rest = S.queue.slice(S.qi + 1); S.queue = [...S.queue.slice(0, S.qi + 1), ...shuffleArr(rest)]; }
  else if (S.orig) { S.queue = S.orig; S.qi = Math.max(0, S.queue.indexOf(id)); S.orig = null; }
  saveQueue(); toast(S.shuffle ? 'Shuffle on' : 'Shuffle off'); updateUI(); renderQueue();
}
function cycleRepeat() { S.repeat = { off: 'all', all: 'one', one: 'off' }[S.repeat]; LS.set('repeat', S.repeat); toast({ off: 'Repeat off', all: 'Repeat all', one: 'Repeat one' }[S.repeat]); updateUI(); }

audio.addEventListener('ended', () => { if (S.sleepEnd) { S.sleepEnd = false; toast('Sleep timer: paused'); return; } next(true); });
audio.addEventListener('play', updateUI);
audio.addEventListener('pause', updateUI);
audio.addEventListener('loadedmetadata', updateUI);
let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime;
  if (!seeking) $('#seek').value = d ? (c / d) * 1000 : 0;
  $('#tCur').textContent = fmt(c); $('#miniProg div').style.width = d ? (c / d * 100) + '%' : 0;
  syncLyrics(c);
  if (Date.now() - lastSave > 4000) { lastSave = Date.now(); LS.set('pos', c); }
  if ('setPositionState' in (navigator.mediaSession || {}) && d) try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(c, d), playbackRate: 1 }); } catch {}
});

function setMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album,
    artwork: art(t.id) ? [{ src: art(t.id), sizes: '512x512', type: t.art.type }] : [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
  const h = { play: () => audio.play(), pause: () => audio.pause(), previoustrack: prev, nexttrack: () => next(),
    seekto: e => { audio.currentTime = e.seekTime; }, seekbackward: () => { audio.currentTime -= 10; }, seekforward: () => { audio.currentTime += 10; } };
  for (const [k, f] of Object.entries(h)) try { navigator.mediaSession.setActionHandler(k, f); } catch {}
}

/* ---------------- Lyrics (LRCLIB) ---------------- */
async function loadLyrics() {
  const t = cur(); const box = $('#lyricsBox'); if (!t) return;
  const cache = LS.get('lyr.' + t.id, null);
  if (cache) { S.lyrics = cache; return drawLyrics(); }
  box.className = 'plain'; box.innerHTML = '<p>Fetching lyrics…</p>';
  const id = t.id;
  try {
    const q = new URLSearchParams({ artist_name: t.artist, track_name: t.title });
    if (t.album) q.set('album_name', t.album); if (t.duration) q.set('duration', Math.round(t.duration));
    let r = await fetch('https://lrclib.net/api/get?' + q); let j = r.ok ? await r.json() : null;
    if (!j || (!j.syncedLyrics && !j.plainLyrics)) {
      r = await fetch('https://lrclib.net/api/search?' + new URLSearchParams({ q: `${t.artist} ${t.title}` }));
      const arr = r.ok ? await r.json() : []; j = arr.find(x => x.syncedLyrics) || arr[0] || null;
    }
    if (cur()?.id !== id) return;
    S.lyrics = j ? (j.syncedLyrics ? { synced: parseLrc(j.syncedLyrics) } : j.plainLyrics ? { plain: j.plainLyrics } : { none: true }) : { none: true };
    if (!S.lyrics.none) LS.set('lyr.' + id, S.lyrics);
  } catch { if (cur()?.id === id) S.lyrics = { error: true }; }
  drawLyrics();
}
function parseLrc(txt) {
  const out = [];
  for (const line of txt.split('\n')) {
    const tags = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)]; const text = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of tags) out.push({ t: +m[1] * 60 + +m[2], text: text || '♪' });
  }
  return out.sort((a, b) => a.t - b.t);
}
function drawLyrics() {
  const box = $('#lyricsBox'), L = S.lyrics; lyricIdx = -1;
  if (!L) return;
  if (L.synced) { box.className = ''; box.innerHTML = L.synced.map((l, i) => `<p data-i="${i}">${esc(l.text)}</p>`).join(''); }
  else if (L.plain) { box.className = 'plain'; box.innerHTML = L.plain.split('\n').map(l => `<p>${esc(l) || '&nbsp;'}</p>`).join(''); }
  else box.className = 'plain', box.innerHTML = `<p>${L.error ? 'Couldn’t reach the lyrics service. Check your connection.' : 'No lyrics found for this song.'}</p>`;
  $('#offsetRow').classList.toggle('hidden', !L.synced); showOffset();
  syncLyrics(audio.currentTime);
}
let lyricIdx = -1;
function syncLyrics(c) {
  if (!S.showLyrics || !S.lyrics?.synced) return;
  const off = S.offsets[cur()?.id] || 0, L = S.lyrics.synced; let i = -1;
  for (let k = 0; k < L.length; k++) { if (L[k].t + off <= c) i = k; else break; }
  if (i === lyricIdx) return; lyricIdx = i;
  const box = $('#lyricsBox'); box.querySelector('p.cur')?.classList.remove('cur');
  const p = box.querySelector(`p[data-i="${i}"]`);
  if (p) { p.classList.add('cur'); box.scrollTo({ top: p.offsetTop - box.clientHeight / 2 + p.clientHeight / 2, behavior: 'smooth' }); }
}
function showOffset() { $('#offVal').textContent = `Offset ${(S.offsets[cur()?.id] || 0).toFixed(1)}s`; }
function bumpOffset(d) { const id = cur()?.id; if (!id) return; S.offsets[id] = Math.round(((S.offsets[id] || 0) + d) * 10) / 10; LS.set('offsets', S.offsets); showOffset(); lyricIdx = -2; syncLyrics(audio.currentTime); }

/* ---------------- Sleep timer ---------------- */
function sleepMenu() {
  const set = (min) => { clearTimeout(S.sleepTimer); S.sleepTimer = null; S.sleepEnd = false;
    if (min === 'end') { S.sleepEnd = true; toast('Will pause after this song'); }
    else if (min) { S.sleepTimer = setTimeout(() => { audio.pause(); S.sleepTimer = null; updateUI(); }, min * 60000); toast(`Sleep in ${min} min`); }
    else toast('Sleep timer off'); updateUI(); };
  menu('Sleep timer', '', [[ '15 minutes', () => set(15)], ['30 minutes', () => set(30)], ['45 minutes', () => set(45)], ['1 hour', () => set(60)], ['End of song', () => set('end')], ['Off', () => set(0)]]);
}

/* ---------------- UI: player ---------------- */
function updateUI() {
  const t = cur(); $('#mini').classList.toggle('hidden', !t);
  const playing = !audio.paused;
  $('#miniPlay').textContent = playing ? '⏸' : '▶'; $('#playBtn').textContent = playing ? '⏸' : '▶';
  if (t) {
    const a = art(t.id) || 'icon-512.png';
    $('#miniArt').src = a; $('#bigArt').src = a;
    $('#miniTitle').textContent = $('#pTitle').textContent = t.title;
    $('#miniArtist').textContent = $('#pArtist').textContent = t.artist;
    $('#likeBtn').textContent = S.liked.has(t.id) ? '♥' : '♡'; $('#likeBtn').classList.toggle('on', S.liked.has(t.id));
    $('#tDur').textContent = fmt(audio.duration || t.duration);
  }
  $('#shuffleBtn').classList.toggle('on', S.shuffle);
  $('#repeatBtn').classList.toggle('on', S.repeat !== 'off'); $('#repeatBtn').textContent = S.repeat === 'one' ? '↻¹' : '↻';
  $('#sleepBtn').classList.toggle('on', !!(S.sleepTimer || S.sleepEnd));
  $('#lyricsBtn').classList.toggle('on', S.showLyrics);
  document.querySelectorAll('.row[data-id]').forEach(r => r.classList.toggle('playing', r.dataset.id === t?.id));
}
function tint(id) {
  const u = art(id); if (!u) return $('#player').style.setProperty('--tint', '#2a1840');
  const img = new Image(); img.onload = () => { const c = document.createElement('canvas'); c.width = c.height = 8; const x = c.getContext('2d'); x.drawImage(img, 0, 0, 8, 8);
    const d = x.getImageData(0, 0, 8, 8).data; let r = 0, g = 0, b = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i+1]; b += d[i+2]; }
    const n = d.length / 4, k = 0.55; $('#player').style.setProperty('--tint', `rgb(${r/n*k|0},${g/n*k|0},${b/n*k|0})`); }; img.src = u;
}
let seeking = false;
$('#seek').addEventListener('input', () => { seeking = true; $('#tCur').textContent = fmt($('#seek').value / 1000 * (audio.duration || 0)); });
$('#seek').addEventListener('change', () => { if (audio.duration) audio.currentTime = $('#seek').value / 1000 * audio.duration; seeking = false; });
$('#playBtn').onclick = $('#miniPlay').onclick = e => { e.stopPropagation(); togglePlay(); };
$('#miniNext').onclick = e => { e.stopPropagation(); next(); };
$('#nextBtn').onclick = () => next(); $('#prevBtn').onclick = prev;
$('#shuffleBtn').onclick = toggleShuffle; $('#repeatBtn').onclick = cycleRepeat;
$('#likeBtn').onclick = () => cur() && toggleLike(cur().id);
$('#mini').onclick = () => $('#player').classList.add('open');
$('#closePlayer').onclick = () => $('#player').classList.remove('open');
$('#lyricsBtn').onclick = () => { S.showLyrics = !S.showLyrics; $('#artWrap').classList.toggle('hidden', S.showLyrics); $('#lyricsBox').classList.toggle('hidden', !S.showLyrics);
  if (!S.showLyrics) $('#offsetRow').classList.add('hidden'); else if (!S.lyrics) loadLyrics(); else drawLyrics(); updateUI(); };
$('#lyricsBox').onclick = e => { const p = e.target.closest('p[data-i]'); if (p && S.lyrics?.synced) audio.currentTime = Math.max(0, S.lyrics.synced[p.dataset.i].t + (S.offsets[cur().id] || 0)); };
$('#offMinus').onclick = () => bumpOffset(-0.5); $('#offPlus').onclick = () => bumpOffset(0.5);
$('#sleepBtn').onclick = sleepMenu;
$('#queueBtn').onclick = () => { renderQueue(); $('#queueSheet').classList.add('open'); };
$('#closeQueue').onclick = () => $('#queueSheet').classList.remove('open');
// swipe down to close sheets
for (const sh of document.querySelectorAll('.sheet')) {
  let y0 = null; sh.addEventListener('touchstart', e => { if (e.target.closest('#lyricsBox,#queueList,input')) return; y0 = e.touches[0].clientY; }, { passive: true });
  sh.addEventListener('touchend', e => { if (y0 != null && e.changedTouches[0].clientY - y0 > 90) sh.classList.remove('open'); y0 = null; });
}

/* ---------------- UI: queue ---------------- */
function renderQueue() {
  const el = $('#queueList'); if (!S.queue.length) { el.innerHTML = '<div class="empty">Queue is empty</div>'; return; }
  el.innerHTML = S.queue.map((id, i) => { const t = S.tracks.get(id); if (!t) return '';
    const ctl = i > S.qi ? `<button class="mv" data-a="up" data-i="${i}">↑</button><button class="mv" data-a="down" data-i="${i}">↓</button><button class="mv" data-a="rm" data-i="${i}">✕</button>` : '';
    return `<div class="row qrow ${i === S.qi ? 'playing' : ''}" style="${i < S.qi ? 'opacity:.45' : ''}">${thumb(t)}<div class="txt" data-a="go" data-i="${i}"><div>${esc(t.title)}</div><div class="sub">${esc(t.artist)}</div></div>${ctl}</div>`; }).join('');
  el.querySelector('.playing')?.scrollIntoView({ block: 'center' });
}
$('#queueList').onclick = e => {
  const b = e.target.closest('[data-a]'); if (!b) return; const i = +b.dataset.i, a = b.dataset.a;
  if (a === 'go') { S.qi = i; load(true); }
  else if (a === 'rm') S.queue.splice(i, 1);
  else if (a === 'up' && i - 1 > S.qi) [S.queue[i-1], S.queue[i]] = [S.queue[i], S.queue[i-1]];
  else if (a === 'down' && i + 1 < S.queue.length) [S.queue[i+1], S.queue[i]] = [S.queue[i], S.queue[i+1]];
  saveQueue(); renderQueue();
};

/* ---------------- Menus ---------------- */
function menu(title, sub, items) {
  $('#menuCard').innerHTML = `<div class="mh"><b>${esc(title)}</b>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>` +
    items.map(([label, , cls], i) => `<button data-i="${i}" class="${cls || ''}">${esc(label)}</button>`).join('');
  $('#menu').classList.remove('hidden');
  $('#menuCard').onclick = e => { const b = e.target.closest('button'); if (!b) return; $('#menu').classList.add('hidden'); items[b.dataset.i][1](); };
}
$('#menu').onclick = e => { if (e.target.id === 'menu') $('#menu').classList.add('hidden'); };
function trackMenu(id, playlist) {
  const t = S.tracks.get(id); if (!t) return;
  const items = [['Play next', () => playNext(id)], ['Add to queue', () => addToQueue(id)], ['Add to playlist', () => playlistPicker([id])],
    [S.liked.has(id) ? 'Remove from Liked songs' : 'Add to Liked songs', () => toggleLike(id)]];
  if (t.album) items.push(['Go to album', () => go('library', { type: 'album', key: albumKey(t) })]);
  items.push(['Go to artist', () => go('library', { type: 'artist', key: t.artist })]);
  if (playlist) items.push(['Remove from this playlist', async () => { playlist.ids = playlist.ids.filter(x => x !== id); await dbPut('playlists', playlist); render(); }]);
  items.push(['Delete from this iPhone', () => menu(`Delete “${t.title}”?`, 'This removes the song file from the app.', [['Delete', () => deleteTrack(id), 'danger'], ['Cancel', () => {}]]), 'danger']);
  menu(t.title, t.artist, items);
}
function playlistPicker(ids) {
  menu('Add to playlist', '', [['+ New playlist', async () => { const p = await newPlaylist(); if (p) addIds(p, ids); }],
    ...S.playlists.map(p => [p.name, () => addIds(p, ids)])]);
}
async function addIds(p, ids) { p.ids.push(...ids.filter(i => !p.ids.includes(i))); await dbPut('playlists', p); toast(`Added to ${p.name}`); render(); }
async function newPlaylist() {
  const name = prompt('Playlist name'); if (!name?.trim()) return null;
  const p = { id: uid(), name: name.trim(), ids: [], created: Date.now() }; await dbPut('playlists', p); S.playlists.push(p); render(); return p;
}

/* ---------------- Views ---------------- */
const thumb = (t, cls = '') => art(t.id) ? `<img class="${cls}" src="${art(t.id)}" alt="" loading="lazy">` : `<div class="ph ${cls}">♪</div>`;
const songRow = (t, ctx) => `<div class="row" data-id="${t.id}" data-ctx="${ctx}">${thumb(t)}<div class="txt"><div>${esc(t.title)}</div><div class="sub">${esc(t.artist)}${t.album ? ' · ' + esc(t.album) : ''}</div></div><button class="more" data-more="${t.id}">⋯</button></div>`;
const allSongs = () => [...S.tracks.values()].sort((a, b) => a.title.localeCompare(b.title));
function albums() {
  const m = new Map();
  for (const t of S.tracks.values()) { if (!t.album) continue; const k = albumKey(t); if (!m.has(k)) m.set(k, { key: k, name: t.album, artist: t.albumArtist || t.artist, ids: [] }); m.get(k).ids.push(t.id); }
  for (const a of m.values()) a.ids.sort((x, y) => (S.tracks.get(x).trackNo || 0) - (S.tracks.get(y).trackNo || 0));
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
}
function artists() {
  const m = new Map(); for (const t of S.tracks.values()) { if (!m.has(t.artist)) m.set(t.artist, []); m.get(t.artist).push(t.id); }
  return [...m.entries()].map(([name, ids]) => ({ name, ids })).sort((a, b) => a.name.localeCompare(b.name));
}
const coverOf = ids => { const id = ids.find(i => art(i)); return id ? `<img src="${art(id)}" alt="" loading="lazy">` : '<div class="ph">♪</div>'; };
const card = (label, sub, ids, act) => `<button class="card" data-card='${esc(JSON.stringify(act))}'>${coverOf(ids)}<div class="t">${esc(label)}</div><div class="sub t">${esc(sub)}</div></button>`;
// Lists rendered in the current view, keyed by context, so taps know what queue to build
let lists = {};

function go(tab, sub = null) { S.tab = tab; S.sub = sub; document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab)); render(); window.scrollTo(0, 0); }

function render() {
  lists = {}; const v = $('#view'); const tracks = allSongs();
  const title = $('#title');
  if (S.sub) return renderSub(v, title);
  if (S.tab === 'home') {
    title.textContent = greeting();
    if (!tracks.length) { v.innerHTML = `<div class="empty"><b>Your music, on your iPhone</b>Tap <i>+ Add music</i> to pick songs from the Files app (iCloud Drive, On My iPhone, etc.). They stay in the app and play offline.</div>`; return; }
    const recent = S.recent.filter(id => S.tracks.has(id)).slice(0, 12);
    const top = Object.entries(S.plays).filter(([id]) => S.tracks.has(id)).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id]) => id);
    const added = [...S.tracks.values()].sort((a, b) => b.added - a.added).slice(0, 12).map(t => t.id);
    lists.top = top; lists.added = added;
    v.innerHTML = `<div class="chips"><button class="pill on" data-act="shuffleAll">⤨ Shuffle all</button><button class="pill" data-act="liked">♥ Liked songs</button>
      <button class="pill" data-act="newpl">+ Playlist</button></div>
      ${recent.length ? `<h2>Listen again</h2><div class="shelf">${recent.map(id => { const t = S.tracks.get(id); return card(t.title, t.artist, [id], { play: id }); }).join('')}</div>` : ''}
      ${top.length ? `<h2>Your top songs</h2>${top.slice(0, 5).map(id => songRow(S.tracks.get(id), 'top')).join('')}` : ''}
      <h2>Recently added</h2><div class="shelf">${added.map(id => { const t = S.tracks.get(id); return card(t.title, t.artist, [id], { play: id }); }).join('')}</div>
      ${albums().length ? `<h2>Albums</h2><div class="shelf">${albums().slice(0, 12).map(a => card(a.name, a.artist, a.ids, { sub: { type: 'album', key: a.key } })).join('')}</div>` : ''}
      <h2>Artists</h2><div class="shelf">${artists().slice(0, 12).map(a => card(a.name, `${a.ids.length} song${a.ids.length > 1 ? 's' : ''}`, a.ids, { sub: { type: 'artist', key: a.name } })).join('')}</div>`;
  } else if (S.tab === 'search') {
    title.textContent = 'Search';
    v.innerHTML = `<input class="search" id="q" type="search" placeholder="Songs, artists and albums" value="${esc(S.query)}" autocomplete="off"><div id="results"></div>`;
    const q = $('#q'); q.oninput = () => { S.query = q.value; drawResults(); }; drawResults();
  } else {
    title.textContent = 'Library';
    const tabs = [['songs', 'Songs'], ['albums', 'Albums'], ['artists', 'Artists'], ['playlists', 'Playlists']];
    let body = '';
    if (S.libTab === 'songs') { lists.songs = tracks.map(t => t.id); body = tracks.length ? playBar('songs') + tracks.map(t => songRow(t, 'songs')).join('') : emptyLib(); }
    else if (S.libTab === 'albums') body = albums().map(a => listItem(a.name, a.artist, a.ids, { type: 'album', key: a.key })).join('') || emptyLib();
    else if (S.libTab === 'artists') body = artists().map(a => listItem(a.name, `${a.ids.length} songs`, a.ids, { type: 'artist', key: a.name })).join('') || emptyLib();
    else body = `<button class="row" data-act="newpl"><div class="ph">+</div><div class="txt"><div>New playlist</div></div></button>` +
      listItem('Liked songs', `${[...S.liked].filter(i => S.tracks.has(i)).length} songs`, [...S.liked], { type: 'liked' }) +
      S.playlists.map(p => listItem(p.name, `${p.ids.length} songs`, p.ids, { type: 'playlist', key: p.id })).join('');
    v.innerHTML = `<div class="chips">${tabs.map(([k, l]) => `<button class="pill ${S.libTab === k ? 'on' : ''}" data-lib="${k}">${l}</button>`).join('')}</div><div style="height:8px"></div>${body}`;
  }
  updateUI();
}
const emptyLib = () => `<div class="empty"><b>Nothing here yet</b>Tap + Add music to import songs.</div>`;
const listItem = (name, sub, ids, subRoute) => `<button class="row" data-card='${esc(JSON.stringify({ sub: subRoute }))}'>${coverOf(ids)}<div class="txt"><div>${esc(name)}</div><div class="sub">${esc(sub)}</div></div></button>`;
const playBar = ctx => `<div class="chips" style="margin:6px 0 8px"><button class="pill on" data-playall="${ctx}">▶ Play</button><button class="pill" data-shuf="${ctx}">⤨ Shuffle</button></div>`;
function greeting() { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; }
function drawResults() {
  const q = S.query.trim().toLowerCase(), r = $('#results'); lists = {};
  if (!q) { r.innerHTML = `<div class="empty">Search the songs on this iPhone.</div>`; return; }
  const songs = allSongs().filter(t => [t.title, t.artist, t.album].some(x => x?.toLowerCase().includes(q)));
  const al = albums().filter(a => a.name.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q));
  const ar = artists().filter(a => a.name.toLowerCase().includes(q));
  lists.res = songs.map(t => t.id);
  r.innerHTML = (ar.length ? `<h2>Artists</h2>${ar.slice(0, 5).map(a => listItem(a.name, `${a.ids.length} songs`, a.ids, { type: 'artist', key: a.name })).join('')}` : '') +
    (al.length ? `<h2>Albums</h2>${al.slice(0, 5).map(a => listItem(a.name, a.artist, a.ids, { type: 'album', key: a.key })).join('')}` : '') +
    (songs.length ? `<h2>Songs</h2>${songs.map(t => songRow(t, 'res')).join('')}` : '') ||
    `<div class="empty">Nothing matches “${esc(S.query)}”.</div>`;
  updateUI();
}
function renderSub(v, title) {
  const s = S.sub; let name = '', sub = '', ids = [], pl = null;
  if (s.type === 'album') { const a = albums().find(x => x.key === s.key); if (a) ({ name, ids } = a), sub = a.artist; }
  else if (s.type === 'artist') { const a = artists().find(x => x.name === s.key); name = s.key; ids = a ? a.ids : []; sub = `${ids.length} songs`; }
  else if (s.type === 'liked') { name = 'Liked songs'; ids = [...S.liked].filter(i => S.tracks.has(i)).reverse(); sub = `${ids.length} songs`; }
  else if (s.type === 'playlist') { pl = S.playlists.find(p => p.id === s.key); if (pl) { name = pl.name; ids = pl.ids.filter(i => S.tracks.has(i)); sub = `${ids.length} songs`; } }
  lists.sub = ids; S.subPlaylist = pl;
  title.innerHTML = `<button id="back" style="font-size:28px;font-weight:800">‹ </button>`; $('#back').onclick = () => { S.sub = null; render(); };
  v.innerHTML = `<div style="display:flex;gap:14px;align-items:flex-end;margin:6px 0 12px"><div class="card" style="flex:0 0 120px">${coverOf(ids).replace('<img', '<img style="width:120px;height:120px"').replace('class="ph"', 'class="ph" style="width:120px;height:120px"')}</div>
    <div><div style="font-size:22px;font-weight:800">${esc(name)}</div><div class="sub">${esc(sub)}</div></div></div>
    ${ids.length ? playBar('sub') : ''}
    ${pl ? `<div class="chips" style="margin-bottom:8px"><button class="pill" data-act="renamepl">Rename</button><button class="pill" data-act="delpl" style="color:#ff5470">Delete playlist</button></div>` : ''}
    ${ids.map(id => songRow(S.tracks.get(id), 'sub')).join('') || '<div class="empty">No songs yet. Use ⋯ on any song → Add to playlist.</div>'}`;
  updateUI();
}

$('#view').addEventListener('click', async e => {
  const more = e.target.closest('[data-more]'); if (more) return trackMenu(more.dataset.more, S.sub?.type === 'playlist' ? S.subPlaylist : null);
  const row = e.target.closest('.row[data-id]'); if (row) { const l = lists[row.dataset.ctx] || [row.dataset.id]; return playList(l, Math.max(0, l.indexOf(row.dataset.id))); }
  const c = e.target.closest('[data-card]'); if (c) { const a = JSON.parse(c.dataset.card); if (a.play) { const l = lists.added?.includes(a.play) ? lists.added : [a.play]; return playList(l, l.indexOf(a.play)); } return go(S.tab, a.sub); }
  const lib = e.target.closest('[data-lib]'); if (lib) { S.libTab = lib.dataset.lib; return render(); }
  const pa = e.target.closest('[data-playall]'); if (pa) return playList(lists[pa.dataset.playall], 0);
  const sh = e.target.closest('[data-shuf]'); if (sh) return playList(lists[sh.dataset.shuf], 0, true);
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'shuffleAll') playList(allSongs().map(t => t.id), 0, true);
  else if (act === 'liked') go('library', { type: 'liked' });
  else if (act === 'newpl') newPlaylist();
  else if (act === 'renamepl') { const p = S.subPlaylist, n = prompt('Rename playlist', p.name); if (n?.trim()) { p.name = n.trim(); await dbPut('playlists', p); render(); } }
  else if (act === 'delpl') { const p = S.subPlaylist; menu(`Delete “${p.name}”?`, 'Songs stay in your library.', [['Delete playlist', async () => { await dbDel('playlists', p.id); S.playlists = S.playlists.filter(x => x !== p); S.sub = null; render(); }, 'danger'], ['Cancel', () => {}]]); }
});
// long-press a song row for its menu
let lpTimer; $('#view').addEventListener('touchstart', e => { const r = e.target.closest('.row[data-id]'); if (!r) return; lpTimer = setTimeout(() => { lpTimer = 'fired'; trackMenu(r.dataset.id, S.sub?.type === 'playlist' ? S.subPlaylist : null); }, 550); }, { passive: true });
$('#view').addEventListener('touchmove', () => clearTimeout(lpTimer), { passive: true });
$('#view').addEventListener('touchend', e => { if (lpTimer === 'fired') e.preventDefault(); clearTimeout(lpTimer); lpTimer = null; });

$('#tabs').onclick = e => { const b = e.target.closest('button'); if (b) go(b.dataset.tab); };
$('#importBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => { importFiles(e.target.files); e.target.value = ''; };

/* ---------------- Boot ---------------- */
(async () => {
  await openDB();
  for (const t of await dbAll('tracks')) addTrack(t);
  S.playlists = (await dbAll('playlists')).sort((a, b) => a.created - b.created);
  S.queue = S.queue.filter(id => S.tracks.has(id)); if (S.qi >= S.queue.length) S.qi = 0;
  render();
  if (cur()) load(false, LS.get('pos', 0));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
