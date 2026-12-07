// Hilfsfunktionen und Server-Schnittstelle

// Von unterwegs (öffentliche Adresse) ohne Anmeldung: zur Passwort-Seite
const nativeFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const r = await nativeFetch(...args);
  if (r.status === 401 && r.headers.get('X-BB-Login')) location.href = '/login';
  return r;
};

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtDuration(sec) {
  const min = Math.round((sec || 0) / 60);
  return min >= 60 ? `${Math.floor(min / 60)} Std. ${min % 60} Min.` : `${min} Min.`;
}

const PALETTE = [
  ['#2C3E50', '#F2D16B'], ['#C8102E', '#111111'], ['#8FB8DE', '#1B2A41'], ['#EDE4D3', '#3B2F2F'],
  ['#1F4E8C', '#F5F1E6'], ['#151515', '#E9E9E9'], ['#D9D4C7', '#2B2B2B'], ['#B8312F', '#FBE9D8'],
  ['#D94F2B', '#10131A'], ['#F3C6CF', '#4B1E2A'], ['#4E7D5B', '#F4F1E8'], ['#2B2B2B', '#C9A227'],
  ['#A44A3F', '#F5E6C8'], ['#5B3A73', '#F1E3F7'], ['#F2B705', '#1A1A1A'], ['#2E5D8A', '#E8EEF4'],
];

export function colorsFor(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

let libVersion = '0';
export const setVersion = (v) => { libVersion = v; };

/** Bildadresse eines Albums: Spotify-Bild oder eigenes Cover vom Server ('' wenn keins). */
export function coverSrc(album, size = 300) {
  if (album.image) return size > 300 && album.imageLarge ? album.imageLarge : album.image;
  const id = String(album.id || '');
  if (!id || id.includes(':') || album.cover === false) return '';
  return `/api/cover/${encodeURIComponent(id)}?s=${size}&v=${encodeURIComponent(libVersion)}`;
}

/** Cover als Farbfläche mit Titel; das echte Bild legt sich darüber, wenn es existiert. */
export function coverHtml(album, size = 300, opts = {}) {
  const [bg, fg] = colorsFor(album.id || album.title);
  const src = opts.noImage ? '' : coverSrc(album, size);
  const img = src ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : '';
  return `<div class="cover" style="background:${bg};color:${fg}">
    <span class="ph-artist">${esc(album.artist)}</span><span class="ph-title">${esc(album.title)}</span>${img}</div>`;
}

export function initials(name) {
  const parts = String(name || '?').replace(/^(The|Die|Der|Das) /i, '').split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}

export const badges = (formats) => `<div class="badges">${(formats || []).map((f) => `<span class="badge ${esc(f)}">${esc(f)}</span>`).join('')}</div>`;

/** Antwort von Spotify/Tidal merken: erst im Browser, dann auf dem Server (für alle Geräte), sonst neu holen. */
export async function shared(key, days, fetcher, { local = true } = {}) {
  const lk = 'bb.sc.' + key;
  if (local) {
    try { const hit = JSON.parse(localStorage.getItem(lk)); if (hit && Date.now() - hit.at < days * 864e5) return hit.v; } catch { /* egal */ }
  }
  try {
    const r = await fetch(`/api/shared/${encodeURIComponent(key)}?days=${days}`);
    if (r.ok) { const v = await r.json(); if (local) try { localStorage.setItem(lk, JSON.stringify({ at: Date.now(), v })); } catch { /* voll */ } return v; }
  } catch { /* Server nicht erreichbar: direkt fragen */ }
  const v = await fetcher();
  if (local) try { localStorage.setItem(lk, JSON.stringify({ at: Date.now(), v })); } catch { /* voll */ }
  fetch(`/api/shared/${encodeURIComponent(key)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }).catch(() => {});
  return v;
}

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

export const api = {
  status: () => get('/api/status'),
  albums: () => get('/api/albums'),
  album: (id) => get(`/api/album/${encodeURIComponent(id)}`),
  artist: (name) => get(`/api/artist?name=${encodeURIComponent(name)}`),
  search: (q) => get(`/api/search?q=${encodeURIComponent(q)}`),
  scan: (full = false) => fetch(`/api/scan?full=${full}`, { method: 'POST' }).then((r) => r.json()),
  streamUrl: (id) => `/api/stream/${id}`,
  kinds: () => get('/api/kinds'),
  artistInfo: (name) => get(`/api/info/artist?name=${encodeURIComponent(name)}`),
  mbPreview: (id, fixes) => get(`/api/album/${encodeURIComponent(id)}/mb${fixes ? '?fixes=1' : ''}`),
  mbApply: (id, coverOnly) => fetch(`/api/album/${encodeURIComponent(id)}/mb${coverOnly ? '?titles=false&year=false' : ''}`, { method: 'POST' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  mbUndo: (id) => fetch(`/api/album/${encodeURIComponent(id)}/mb`, { method: 'DELETE' }).then((r) => r.json()),
  albumInfo: (artist, title) => get(`/api/info/album?${new URLSearchParams({ artist, title })}`),
  categories: () => get('/api/categories'),
  addCategory: (name, parent) => fetch('/api/categories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent }) }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  renameCategory: (id, name) => fetch(`/api/categories/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  deleteCategory: (id) => fetch(`/api/categories/${id}`, { method: 'DELETE' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  setCategory: (aid, cat) => fetch(`/api/album/${encodeURIComponent(aid)}/category${cat ? `?cat=${cat}` : ''}`, { method: 'PUT' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  setKind: (id, kind) => fetch(`/api/kinds/${encodeURIComponent(id)}?kind=${encodeURIComponent(kind || '')}`, { method: 'PUT' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
  albumTags: (id) => get(`/api/album/${encodeURIComponent(id)}/tags`),
  albumRelated: (id) => get(`/api/album/${encodeURIComponent(id)}/related`),
  setCover: (id, job, embed) => fetch(`/api/album/${encodeURIComponent(id)}/cover?embed=${!!embed}`, job.blob
    ? { method: 'POST', headers: { 'Content-Type': job.blob.type || 'image/jpeg' }, body: job.blob }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job) })
    .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  writeTags: (tracks) => fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tracks }) })
    .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  lyrics: (p) => get(`/api/lyrics?${new URLSearchParams(Object.entries(p).filter(([, v]) => v !== '' && v != null))}`),
  lyricsDe: (artist, title) => get(`/api/lyrics/de?${new URLSearchParams({ artist, title })}`),
};

/* Einstellungen liegen im Browser und zusätzlich auf dem Server, damit jedes Gerät (und ein neuer Mac)
   dieselben hat. Beim Start gewinnt der Server. Spotify-/Tidal-Anmeldungen bleiben nur im Browser. */
export const SYNCED = ['sort', 'filter', 'source', 'volume', 'rg', 'rgPre', 'xfade', 'xfAlbum', 'theme', 'stageMode', 'stageAuto', 'lyricsDe'];
const pending = {};
let pendingTimer;
function pushSettings() {
  const body = { ...pending };
  for (const k of Object.keys(pending)) delete pending[k];
  fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
    .catch(() => Object.assign(pending, body, { ...pending }));
}
addEventListener('pagehide', () => { if (Object.keys(pending).length) { clearTimeout(pendingTimer); pushSettings(); } });

export const store = {
  get(key, def) { try { const v = localStorage.getItem('bb.' + key); return v === null ? def : JSON.parse(v); } catch { return def; } },
  set(key, val) {
    try { localStorage.setItem('bb.' + key, JSON.stringify(val)); } catch { /* privat */ }
    if (SYNCED.includes(key)) {
      pending[key] = val ?? null;
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(pushSettings, 800);
    }
  },
};

/** Beim Start: Einstellungen vom Server holen (höchstens 2,5 s warten, sonst die des Browsers nehmen). */
async function loadServerSettings() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch('/api/settings', { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) return;
    const server = await r.json();
    const missing = {};
    for (const k of SYNCED) {
      if (k in server) { try { localStorage.setItem('bb.' + k, JSON.stringify(server[k])); } catch { /* privat */ } }
      else { const v = store.get(k, undefined); if (v !== undefined) missing[k] = v; }
    }
    // Erstes Gerät nach dem Update: seine bisherigen Einstellungen auf den Server bringen
    if (Object.keys(missing).length) { Object.assign(pending, missing); pushSettings(); }
    const th = server.theme;
    if (th === 'light' || th === 'dark') document.documentElement.dataset.theme = th;
  } catch { /* Server nicht erreichbar: Einstellungen des Browsers */ } finally { clearTimeout(t); }
}
await loadServerSettings();

export const collator = new Intl.Collator('de', { sensitivity: 'base', numeric: true });

/** Sortiername: "The Beatles" unter B, "Die Ärzte" unter Ä. */
export const sortName = (s) => String(s || '').replace(/^(The|Die|Der|Das) /i, '');
