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

/** Stand des Covers je Album (vom Server). Ein Cover wird nur neu geladen, wenn sich das Bild selbst geändert hat. */
let coverVersions = new Map();
export const setCoverVersions = (albums) => { coverVersions = new Map(albums.map((a) => [a.id, a.cv])); };

/** Bildadresse eines Albums: Spotify-Bild oder eigenes Cover vom Server ('' wenn keins). */
export function coverSrc(album, size = 300) {
  if (album.image) return size > 300 && album.imageLarge ? album.imageLarge : album.image;
  const id = String(album.id || '');
  if (!id || id.includes(':') || album.cover === false) return '';
  return `/api/cover/${encodeURIComponent(id)}?s=${size}&v=${encodeURIComponent(coverVersions.get(id) || album.cv || 0)}`;
}

/** Cover als Farbfläche mit Titel; das echte Bild legt sich darüber, wenn es existiert. */
export function coverHtml(album, size = 300, opts = {}) {
  const [bg, fg] = colorsFor(album.id || album.title);
  const src = opts.noImage ? '' : coverSrc(album, size);
  const img = src ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : '';
  return `<div class="cover" style="background:${bg};color:${fg}">
    <span class="ph-artist">${esc(album.artist)}</span><span class="ph-title">${esc(album.title)}</span>${img}</div>`;
}

/** Leitfarbe eines Covers (Entwurf „Coverfarben“, Jürgen 19.12.): häufigster bunter Farbton, sonst Durchschnitt. null, wenn das Bild nicht lesbar ist. */
const colorCache = new Map();
export function coverColor(src) {
  if (!src) return Promise.resolve(null);
  if (colorCache.has(src)) return colorCache.get(src);
  const p = new Promise((res) => {
    const img = new Image();
    if (/^https?:/.test(src) && !src.startsWith(location.origin)) img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = c.height = 32;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0, 32, 32);
        const d = g.getImageData(0, 0, 32, 32).data;
        const buckets = new Map(); let ar = 0, ag = 0, ab = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], gg = d[i + 1], b = d[i + 2];
          ar += r; ag += gg; ab += b; n++;
          const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), l = (mx + mn) / 510;
          if (l < 0.08 || l > 0.94) continue;
          const w = 0.3 + (mx ? (mx - mn) / mx : 0);
          const key = ((r >> 5) << 6) | ((gg >> 5) << 3) | (b >> 5);
          const e = buckets.get(key) || { w: 0, r: 0, g: 0, b: 0 };
          e.w += w; e.r += r * w; e.g += gg * w; e.b += b * w; buckets.set(key, e);
        }
        let best = null;
        for (const e of buckets.values()) if (!best || e.w > best.w) best = e;
        res(best && best.w > n * 0.05 ? [best.r / best.w, best.g / best.w, best.b / best.w].map(Math.round) : [ar / n, ag / n, ab / n].map(Math.round));
      } catch { res(null); }
    };
    img.onerror = () => res(null);
    img.src = src;
  });
  colorCache.set(src, p);
  return p;
}

/** Farbe als CSS-Werte plus gut lesbare Schriftfarbe darauf. */
export function tintOf(rgb) {
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const dark = lum > 0.2; // helle Farbe → dunkle Schrift
  const soft = rgb.map((v) => Math.round(dark ? v + (255 - v) * 0.5 : v * 0.62));
  return { cv: `rgb(${rgb.join(', ')})`, ink: dark ? '#1E1916' : '#FFF8F0', soft: `rgb(${soft.join(', ')})` };
}

/** Hex-Farbe (#RRGGBB) als [r, g, b]. */
export const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };

export function initials(name) {
  const parts = String(name || '?').replace(/^(The|Die|Der|Das) /i, '').split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}

export const badges = (formats) => `<div class="badges">${(formats || []).map((f) => `<span class="badge ${esc(f)}">${esc(f)}</span>`).join('')}</div>`;

// Früher lagen diese Antworten im localStorage. Der fasst nur 5 MB: War er voll, ließen sich weder die
// Spotify-Bibliothek noch die Anmeldung speichern, und die App fragte Spotify jede Minute von vorn ab.
try { for (const k of Object.keys(localStorage)) if (k.startsWith('bb.sc.')) localStorage.removeItem(k); } catch { /* privat */ }
// Seite „Verbindungen“: Anfragen an Spotify und Tidal mitzählen und gesammelt an den Server melden. Gemeldet werden
// nur Dienst, Bereich, Ergebnis und Dauer, nie Adressen, Suchbegriffe oder Anmeldedaten.
let conn = [], connTimer = 0;
function deviceName() {
  const ua = globalThis.navigator?.userAgent || '';
  if (window.webkit?.messageHandlers?.spotifyMac) return 'Mac-App';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  return /Macintosh/.test(ua) ? 'Browser am Mac' : 'Browser';
}
export function report(service, area, status, ms, hold = null, wait = 0) {
  conn.push({ at: Date.now(), service, area, status, ms, hold, wait });
  if (conn.length > 400) conn.shift();
  if (connTimer) return;
  connTimer = setTimeout(sendReports, 15000);
  connTimer.unref?.();
}
export async function sendReports(leaving = false) {
  clearTimeout(connTimer); connTimer = 0;
  if (!conn.length) return;
  const batch = conn;
  conn = [];
  const body = JSON.stringify({ device: deviceName(), events: batch.map(({ at, ...e }) => ({ ...e, ago: Date.now() - at })) });
  const url = '/api/verbindungen/melden';
  if (leaving === true && navigator.sendBeacon?.(url, body)) return;
  try { if (!(await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: timeout(10) })).ok) throw 0; }
  catch { conn = [...batch, ...conn].slice(-400); } // Server kurz weg: beim nächsten Mal mitschicken
}
window.addEventListener('pagehide', () => sendReports(true));

const sharedMem = new Map(); // Schlüssel → { at, v } bzw. laufende Abfrage { p }
const SHARED_MAX = 300;

/** Auf dem Server gemerkte Antwort (für alle Geräte) oder undefined. */
export async function sharedGet(key, days) {
  try {
    const r = await fetch(`/api/shared/${encodeURIComponent(key)}?days=${days}`, { signal: timeout(10) });
    return r.ok ? await r.json() : undefined;
  } catch { return undefined; }
}
export const sharedPut = (key, v) => fetch(`/api/shared/${encodeURIComponent(key)}`,
  { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }).catch(() => {});

/** Antwort von Spotify/Tidal merken: erst in der offenen App, dann auf dem Server (für alle Geräte), sonst neu holen. */
export async function shared(key, days, fetcher, { local = true } = {}) {
  const hit = sharedMem.get(key);
  if (hit?.p) return hit.p; // dieselbe Frage läuft schon
  if (local && hit && Date.now() - hit.at < days * 864e5) return hit.v;
  const p = (async () => {
    let v = await sharedGet(key, days);
    if (v === undefined) { v = await fetcher(); sharedPut(key, v); }
    return v;
  })();
  sharedMem.set(key, { p });
  try {
    const v = await p;
    sharedMem.delete(key);
    if (local) sharedMem.set(key, { at: Date.now(), v });
    if (sharedMem.size > SHARED_MAX) for (const [k, e] of sharedMem) { if (!e.p) { sharedMem.delete(k); break; } }
    return v;
  } catch (e) { sharedMem.delete(key); throw e; }
}

/** Abbruch nach `sec` Sekunden, damit eine tote Verbindung (z. B. NordVPN) die App nicht endlos warten lässt. */
function timeout(sec) {
  const c = new AbortController();
  setTimeout(() => c.abort(), sec * 1000);
  return c.signal;
}

async function get(url, sec = 180) {
  let r;
  try { r = await fetch(url, { signal: timeout(sec) }); }
  catch (e) { throw new Error(e.name === 'AbortError' ? 'Der Server antwortet nicht.' : 'Keine Verbindung zum Server.'); }
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// Nachschlagen im Internet (MusicBrainz, Liedtexte) kann lange dauern, und Browser halten über die einfache
// Adresse nur 6 Verbindungen zum Server offen. Höchstens 3 davon dürfen auf solche Antworten warten, sonst
// wartet auch das nächste Lied. Die neueste Frage kommt zuerst dran, dieselbe Frage läuft nur einmal.
const slowRunning = new Map(), slowQueue = [];
let slowActive = 0;
function slowNext() {
  while (slowActive < 3 && slowQueue.length) {
    const job = slowQueue.pop();
    slowActive++;
    get(job.url).then(job.ok, job.fail).finally(() => { slowActive--; slowRunning.delete(job.url); slowNext(); });
  }
}
function slow(url) {
  if (!slowRunning.has(url)) {
    slowRunning.set(url, new Promise((ok, fail) => { slowQueue.push({ url, ok, fail }); }));
    slowNext();
  }
  return slowRunning.get(url);
}

/** Angaben zum Interpreten; Gefundenes bleibt, solange die App offen ist (jedes Lied fragt danach). */
const artistInfos = new Map();
async function artistInfo(name) {
  if (artistInfos.has(name)) return artistInfos.get(name);
  const d = await slow(`/api/info/artist?name=${encodeURIComponent(name)}`);
  if (d.found && !d.partial) { artistInfos.set(name, d); if (artistInfos.size > 100) artistInfos.delete(artistInfos.keys().next().value); }
  return d;
}

async function send(method, url, body) {
  const r = await fetch(url, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.detail || `Fehler ${r.status}`); e.status = r.status; throw e; }
  return d;
}

export const api = {
  status: () => get('/api/status', 10),
  albums: () => get('/api/albums', 30),
  album: (id) => get(`/api/album/${encodeURIComponent(id)}`),
  artist: (name) => get(`/api/artist?name=${encodeURIComponent(name)}`),
  search: (q) => get(`/api/search?q=${encodeURIComponent(q)}`),
  folders: () => get('/api/folders'),
  folderList: (path) => get(`/api/folders/list?path=${encodeURIComponent(path || '')}`),
  saveFolders: (folders) => fetch('/api/folders', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folders }) }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  albumCredits: (id) => slow(`/api/album/${encodeURIComponent(id)}/credits`),
  song: (p) => slow(`/api/song?${new URLSearchParams(p)}`),
  work: (id) => slow(`/api/work/${encodeURIComponent(id)}`),
  person: (name, mbid) => get(`/api/person?${new URLSearchParams({ name, ...(mbid ? { mbid } : {}) })}`),
  people: (p) => get(`/api/people?${new URLSearchParams(p)}`),
  scan: (full = false) => fetch(`/api/scan?full=${full}`, { method: 'POST' }).then((r) => r.json()),
  streamUrl: (id) => `/api/stream/${id}`,
  kinds: () => get('/api/kinds', 15),
  newReleases: () => get('/api/neu', 30),
  newNames: (names) => send('PUT', '/api/neu/interpreten', { names }),
  artistInfo,
  mbPreview: (id, fixes) => get(`/api/album/${encodeURIComponent(id)}/mb${fixes ? '?fixes=1' : ''}`),
  mbApply: (id, coverOnly) => fetch(`/api/album/${encodeURIComponent(id)}/mb${coverOnly ? '?titles=false&year=false' : ''}`, { method: 'POST' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  mbUndo: (id) => fetch(`/api/album/${encodeURIComponent(id)}/mb`, { method: 'DELETE' }).then((r) => r.json()),
  albumInfo: (artist, title) => slow(`/api/info/album?${new URLSearchParams({ artist, title })}`),
  categories: () => get('/api/categories', 15),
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
  setTagged: (id, done) => fetch(`/api/album/${encodeURIComponent(id)}/tagged?done=${!!done}`, { method: 'PUT' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  writeTags: (tracks, mark = true) => fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tracks, mark }) })
    .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  lyrics: (p) => slow(`/api/lyrics?${new URLSearchParams(Object.entries(p).filter(([, v]) => v !== '' && v != null))}`),
  plLocal: (pid) => get(`/api/playlist-local/${encodeURIComponent(pid)}`),
  plLocalAdd: (pid, body) => fetch(`/api/playlist-local/${encodeURIComponent(pid)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  plLocalDel: (pid, entry) => fetch(`/api/playlist-local/${encodeURIComponent(pid)}/${entry}`, { method: 'DELETE' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
  sq: () => get('/api/spotify-quelle'),
  sqIds: () => get('/api/spotify-quelle/ids'),
  sqCopy: (tid) => fetch(`/api/spotify-quelle/${tid}`, { method: 'POST' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  sqRemove: (q) => fetch(`/api/spotify-quelle?${new URLSearchParams(q)}`, { method: 'DELETE' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  sqFormat: (fmt) => fetch(`/api/spotify-quelle/format?fmt=${fmt}`, { method: 'PUT' }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.detail || r.status); return d; }),
  // Playlists ordnen und spiegeln
  plOrg: () => get('/api/pl/org'),
  plFolderAdd: (name, parent) => send('POST', '/api/pl/folders', { name, parent }),
  plFolderPut: (id, body) => send('PUT', `/api/pl/folders/${id}`, body),
  plFolderDel: (id) => send('DELETE', `/api/pl/folders/${id}`),
  plFolderOrder: (parent, ids) => send('PUT', '/api/pl/folder-order', { parent, ids }),
  plMeta: (pid, body) => send('PUT', `/api/pl/meta/${encodeURIComponent(pid)}`, body),
  plOrder: (folder, ids) => send('PUT', '/api/pl/order', { folder, ids }),
  plTrash: (pid, info) => send('POST', `/api/pl/trash/${encodeURIComponent(pid)}`, info),
  plTrashDel: (pid, restored = true) => send('DELETE', `/api/pl/trash/${encodeURIComponent(pid)}?restored=${restored}`),
  spServerDel: () => send('DELETE', '/api/spotify-server'),
  mirrorAdd: (body) => send('POST', '/api/mirrors', body),
  mirrorRun: (id) => send('POST', `/api/mirrors/${id}/run`),
  mirrorPut: (id, body) => send('PUT', `/api/mirrors/${id}`, body),
  mirrorDel: (id) => send('DELETE', `/api/mirrors/${id}`),
  lyricsDe: (artist, title) => slow(`/api/lyrics/de?${new URLSearchParams({ artist, title })}`),
};

/* Einstellungen liegen im Browser und zusätzlich auf dem Server, damit jedes Gerät (und ein neuer Mac)
   dieselben hat. Beim Start gewinnt der Server. Spotify-/Tidal-Anmeldungen bleiben nur im Browser. */
export const SYNCED = ['sort', 'filter', 'source', 'volume', 'rg', 'rgPre', 'xfade', 'xfAlbum', 'theme', 'stageMode', 'stageAuto', 'lyricsDe', 'cols', 'plSort', 'plView', 'tagMarks', 'searchScope', 'sortBy'];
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

/** Beim Start: Einstellungen vom Server holen (höchstens 1,5 s warten, sonst die des Browsers nehmen). */
async function loadServerSettings() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 1500);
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
