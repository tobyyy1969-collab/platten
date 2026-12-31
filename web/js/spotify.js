// Spotify-Anbindung: Anmeldung (PKCE, ohne Geheimnis auf dem Server), Web API,
// Wiedergabe im Browser (Web Playback SDK, Mac) oder über Spotify Connect (iPhone).
// Regeln im Spotify-Entwicklermodus (Stand 2026): nur HTTPS, Suche höchstens 10 Treffer,
// keine Sammelabfragen (/albums?ids=), Speichern über /me/library, Playlist-Inhalte über /items.

import { report as reportConn, shared, sharedGet, sharedPut } from './lib.js';

const API = 'https://api.spotify.com/v1';
const AUTH = 'https://accounts.spotify.com';
const SCOPES = [
  'streaming', 'user-read-private', 'user-read-email',
  'user-library-read', 'user-library-modify',
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'playlist-read-private', 'playlist-read-collaborative', 'playlist-modify-private', 'playlist-modify-public',
].join(' ');
const SERVER_SCOPES = 'playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public user-read-private';
const K = { token: 'bb.spotify.token', verifier: 'bb.spotify.verifier', sverifier: 'bb.spotify.sverifier', albums: 'bb.spotify.albums', device: 'bb.spotify.device', back: 'bb.spotify.back' };

let clientId = '';
let token = null; // { access, refresh, expires }
let profile = null;

const listeners = new Set();
const emit = (what) => listeners.forEach((fn) => fn(what));
export const on = (fn) => listeners.add(fn);

const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* voll oder privat */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* egal */ } },
};

// ---------------------------------------------------------------- Konfiguration
export const redirectUri = () => `${location.origin}/callback`;
export const secureOk = () => window.isSecureContext && (location.protocol === 'https:' || location.hostname === '127.0.0.1');
export const configured = () => !!clientId;
export const isConnected = () => !!token?.refresh;
export const user = () => profile;

/** Beim Start aufrufen. Erledigt auch die Rückkehr von der Spotify-Anmeldung (/callback?code=…). */
export async function init(id) {
  clientId = id || '';
  token = ls.get(K.token);
  if (location.pathname === '/callback') {
    const params = new URLSearchParams(location.search);
    const back = ls.get(K.back) || '#/alben';
    history.replaceState(null, '', '/' + back);
    if (params.get('state') === 'server') {
      // Zweite Anmeldung nur für den Server (Spiegel): Code und Prüfschlüssel gehen an den Server,
      // der sie selbst eintauscht. Die Anmeldung im Browser bleibt davon unberührt.
      const verifier = ls.get(K.sverifier);
      ls.del(K.sverifier);
      if (!params.get('code')) { serverLoginResult = { error: 'Spotify-Anmeldung für den Server abgebrochen.' }; }
      else {
        const r = await fetch('/api/spotify-server', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: params.get('code'), verifier, redirect_uri: redirectUri() }) });
        const d = await r.json().catch(() => ({}));
        serverLoginResult = r.ok ? { ok: true, user: d.user } : { error: d.detail || 'Spotify-Anmeldung für den Server hat nicht geklappt.' };
      }
    } else if (params.get('code')) await exchangeCode(params.get('code'));
    else if (params.get('error')) throw new Error(params.get('error') === 'access_denied' ? 'Spotify-Anmeldung abgebrochen' : 'Spotify-Anmeldung fehlgeschlagen: ' + params.get('error'));
  }
  if (isConnected()) {
    profile = ls.get('bb.spotify.me');
    me().then((p) => { profile = p; ls.set('bb.spotify.me', p); emit('auth'); }).catch(() => {});
  }
}

// ---------------------------------------------------------------- Anmeldung
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function login() {
  if (!clientId) throw new Error('Auf dem Server ist noch keine Spotify-Client-ID eingetragen.');
  if (!secureOk()) throw new Error('Spotify braucht die sichere Adresse (https://…ts.net).');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  ls.set(K.verifier, verifier);
  ls.set(K.back, location.hash || '#/alben');
  const q = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri(),
    code_challenge_method: 'S256', code_challenge: challenge, scope: SCOPES,
  });
  location.href = `${AUTH}/authorize?${q}`;
}

/** Ergebnis der Server-Anmeldung nach der Rückkehr von Spotify (einmal abholen). */
let serverLoginResult = null;
export function takeServerLoginResult() { const r = serverLoginResult; serverLoginResult = null; return r; }

/** Eigene Spotify-Anmeldung für den Server, damit er Spiegel auch ohne offenen Browser auffrischt. */
export async function serverLogin(back) {
  if (!clientId) throw new Error('Auf dem Server ist noch keine Spotify-Client-ID eingetragen.');
  if (!secureOk()) throw new Error('Spotify braucht die sichere Adresse (https://…ts.net).');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  ls.set(K.sverifier, verifier);
  ls.set(K.back, back || location.hash || '#/playlists');
  const q = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri(), state: 'server',
    code_challenge_method: 'S256', code_challenge: challenge, scope: SERVER_SCOPES, show_dialog: 'true',
  });
  location.href = `${AUTH}/authorize?${q}`;
}

async function tokenRequest(body) {
  const session = token;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  let r, d;
  try {
    r = await fetch(`${AUTH}/api/token`, {
      signal: ctl.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, ...body }),
    });
    d = await r.json().catch(() => ({}));
  } catch { throw Object.assign(new Error('Keine Verbindung zur Spotify-Anmeldung.'), { network: true }); }
  finally { clearTimeout(timer); }
  if (token !== session) throw new Error('Spotify-Anmeldung hat gewechselt.');
  if (r.ok && (!d?.access_token || !(d.expires_in > 0))) throw new Error('Ungültige Spotify-Anmeldeantwort.');
  if (!r.ok) {
    const e = new Error(d.error_description || d.error || 'Spotify-Anmeldung fehlgeschlagen');
    e.code = d.error;
    e.network = r.status >= 500;
    throw e;
  }
  token = { access: d.access_token, refresh: d.refresh_token || token?.refresh, expires: Date.now() + (d.expires_in - 60) * 1000 };
  ls.set(K.token, token);
  emit('auth');
}

async function exchangeCode(code) {
  const verifier = ls.get(K.verifier);
  ls.del(K.verifier);
  await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: verifier });
}

let refreshing = null;
export async function accessToken() {
  if (!token) throw new Error('Nicht mit Spotify verbunden');
  if (Date.now() < token.expires) return token.access;
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh })
    .catch((e) => { if (e.code === 'invalid_grant') logout(); throw e; })
    .finally(() => { refreshing = null; });
  await refreshing;
  return token.access;
}

export function logout() {
  librarySession++;
  token = null; profile = null; library = null;
  for (const k of Object.values(K)) ls.del(k);
  ls.del('bb.spotify.me');
  resetPlayer();
  emit('auth');
}

// ---------------------------------------------------------------- Web API
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Verlangt Spotify eine Pause (429), gilt sie für den betroffenen Bereich: Ein aufgebrauchtes Kontingent
// (QUOTA_EXCEEDED) führt Spotify je Gruppe von Abfragen. Ist es bei Interpretenalben leer, gehen Suche, Playlists und
// Abspielen weiter. Nur „zu schnell“ (ohne Grundangabe) hält alles kurz an. Weiterfragen verlängert die Sperre nur.
const AREAS = { player: 'Abspielen', search: 'Suche', artists: 'Interpreten', albums: 'Alben', playlists: 'Playlists', tracks: 'Titel', me: 'Bibliothek' };
function areaOf(path) {
  const p = path.replace(API, '').split('?')[0];
  if (p.startsWith('/me/player')) return 'player';
  if (/^\/(me|users\/[^/]+)\/playlists/.test(p)) return 'playlists';
  const a = p.split('/')[1];
  return AREAS[a] ? a : 'me';
}
let pauses = ls.get('bb.spotify.pauses') || {}; // Bereich (oder „all“) → Uhrzeit, bis zu der Pause ist
ls.del('bb.spotify.pause');
const holdOf = (area) => Math.max(pauses.all || 0, pauses[area] || 0) - Date.now();
function pauseFor(area, sec) {
  pauses[area] = Math.max(pauses[area] || 0, Date.now() + sec * 1000);
  if (sec > 30) ls.set('bb.spotify.pauses', pauses); // auch nach dem Neuladen der Seite noch einhalten
}
// Mitzählen, wofür heute Anfragen draufgehen. Spotify nennt seine Grenzen nicht; die Zahlen stehen in der Meldung.
function count(area) {
  const day = new Date().toDateString();
  let c = ls.get('bb.spotify.count');
  if (c?.day !== day) c = { day, n: {} };
  c.n[area] = (c.n[area] || 0) + 1;
  ls.set('bb.spotify.count', c);
}
function pauseError(wait, area) {
  const n = Object.entries(ls.get('bb.spotify.count')?.n || {}).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${AREAS[k]} ${v}`).join(', ');
  const e = new Error(`Spotify bremst gerade (${AREAS[area]}), weil zu viele Anfragen kamen. In etwa ${Math.max(1, Math.round(wait / 60))} Minuten geht es wieder. Anfragen heute auf diesem Gerät: ${n}.`);
  e.status = 429;
  e.wait = wait;
  return e;
}

/** once: bei 429 nicht selbst warten und wiederholen, sondern gleich melden (e.wait). Für Titelstarts und Interpretenseiten. */
export async function call(path, { method = 'GET', body, query, once = false } = {}) {
  const url = new URL(path.startsWith('http') ? path : API + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  const area = areaOf(path);
  // Verzögerte Steuerbefehle könnten inzwischen einen anderen Titel treffen.
  const failFast = once || (area === 'player' && method !== 'GET');
  let renewed = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const hold = holdOf(area);
    if (hold > 0) {
      if (hold > 30000 || failFast) throw pauseError(hold / 1000, area);
      await sleep(hold + Math.random() * 300);
    }
    // Nie endlos warten: eine Anfrage, die nach 20 s keine Antwort hat, wird neu gestellt.
    let bearer;
    try { bearer = await accessToken(); } catch (e) {
      if (!e.network || attempt >= (method === 'GET' ? 3 : 1)) throw e;
      await sleep(500 * (attempt + 1));
      continue;
    }
    count(area);
    const asked = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let r;
    try {
      r = await fetch(url, {
        method, signal: ctl.signal,
        headers: { Authorization: 'Bearer ' + bearer, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      clearTimeout(timer);
      reportConn('spotify', area, 0, Date.now() - asked);
      if (attempt === 3 || method !== 'GET') throw new Error(err.name === 'AbortError' ? 'Spotify antwortet nicht (Zeitüberschreitung).' : 'Keine Verbindung zu Spotify.');
      await sleep(500 * (attempt + 1));
      continue;
    }
    clearTimeout(timer);
    if (r.status !== 429) reportConn('spotify', area, r.status, Date.now() - asked);
    else {
      // Tageskontingent aufgebraucht (seit Juli 2026 eigens gekennzeichnet) oder nur zu schnell?
      const quota = JSON.stringify(await r.json().catch(() => '')).includes('QUOTA_EXCEEDED');
      const wait = parseInt(r.headers.get('Retry-After'), 10) || (quota ? (area === 'player' ? 60 : 600) : 2 * (attempt + 1)); // ohne Angabe geschätzt, beim Abspielen kurz
      pauseFor(quota ? area : 'all', wait);
      reportConn('spotify', area, 429, Date.now() - asked, quota ? area : 'all', wait);
      if (wait > 30 || failFast) throw pauseError(wait, area);
      if (attempt === 3) throw pauseError(wait, area);
      continue;
    }
    if (r.status >= 500 && method === 'GET' && attempt < 3) { await sleep(700 * (attempt + 1)); continue; }
    if (r.status === 401 && !renewed && token && attempt < 3) {
      renewed = true;
      if (token.access === bearer) token.expires = 0;
      continue;
    }
    if (r.status === 204 || r.status === 202) return null;
    const d = await r.json().catch(() => null);
    if (!r.ok) {
      const e = new Error(d?.error?.message || `Spotify antwortet mit ${r.status}`);
      e.status = r.status;
      e.reason = d?.error?.reason;
      throw e;
    }
    return d;
  }
  throw new Error('Spotify ist gerade überlastet. Bitte gleich noch einmal versuchen.');
}

/** Erst den neuen Pfad versuchen, bei 403/404 den alten (Spotify stellt gerade um). */
async function callEither(paths, opts) {
  let last;
  for (const p of paths) {
    try { return await call(p, opts); } catch (e) { last = e; if (![403, 404, 405].includes(e.status)) throw e; }
  }
  throw last;
}

export const me = () => call('/me');

// ---------------------------------------------------------------- Umwandeln
export function image(images, size = 300) {
  if (!images?.length) return '';
  const sorted = images.slice().sort((a, b) => (a.width || 0) - (b.width || 0));
  return (sorted.find((i) => (i.width || 0) >= size) || sorted[sorted.length - 1]).url;
}
const joinArtists = (arr) => (arr ?? []).map((a) => a.name).join(', ');

export function toAlbum(sa, addedAt) {
  return {
    id: 'sp:' + sa.id,
    title: sa.name,
    artist: joinArtists(sa.artists),
    year: parseInt(sa.release_date, 10) || null,
    formats: ['Spotify'],
    tracks: sa.total_tracks,
    added: addedAt ? Date.parse(addedAt) / 1000 : 0,
    compilation: sa.album_type === 'compilation',
    image: image(sa.images, 300),
    imageLarge: image(sa.images, 640),
    spotify: { id: sa.id, uri: sa.uri },
  };
}

export function toTrack(t, album) {
  return {
    id: 'sp:' + t.id,
    source: 'spotify',
    format: 'Spotify',
    uri: t.uri,
    title: t.name,
    artist: joinArtists(t.artists),
    mainArtist: t.artists?.[0]?.name,
    albumArtist: album?.artist ?? joinArtists(t.album?.artists),
    album: album?.title ?? t.album?.name,
    album_id: album?.id ?? (t.album ? 'sp:' + t.album.id : null),
    image: album?.image ?? image(t.album?.images, 300),
    imageLarge: album?.imageLarge ?? image(t.album?.images, 640),
    duration: (t.duration_ms || 0) / 1000,
    track: t.track_number,
    disc: t.disc_number,
    year: parseInt(t.album?.release_date, 10) || album?.year || null,
  };
}

// ---------------------------------------------------------------- Bibliothek
let librarySession = 0;
let library = null; // { at, albums, total }: auch dann da, wenn der Browser-Speicher voll ist
const cachedLibrary = () => (library ??= ls.get(K.albums));
export const cachedAlbums = () => cachedLibrary()?.albums ?? [];
export const cachedAt = () => cachedLibrary()?.at ?? 0;

/** Die übrigen Seiten einer Liste, mehrere gleichzeitig statt nacheinander. `page` ist die erste Seite. */
async function restPages(page, { max = Infinity, onPage, workers = 4 } = {}) {
  if (!page?.next) return [];
  const first = new URL(page.next);
  const limit = +first.searchParams.get('limit') || page.items?.length;
  const offset = +first.searchParams.get('offset');
  const urls = [];
  if (limit && offset && page.total) {
    for (let o = offset; o < Math.min(page.total, max); o += limit) { const u = new URL(first); u.searchParams.set('offset', o); urls.push(u.href); }
  } else { // unbekannte Blätterung: der Reihe nach
    const out = [];
    let next = page.next;
    while (next && out.length < max) { const d = await call(next); out.push(...(d?.items ?? [])); onPage?.(d); next = d?.next; }
    return out;
  }
  const parts = new Array(urls.length);
  let i = 0, stopped = false;
  await Promise.all(Array.from({ length: Math.min(workers, urls.length) }, async () => {
    try {
      while (!stopped && i < urls.length) {
        const k = i++;
        const d = await call(urls[k]);
        if (stopped) return;
        onPage?.(d);
        parts[k] = d?.items ?? [];
      }
    } catch (e) { stopped = true; throw e; }
  }));
  return parts.flat();
}

export async function savedAlbums(onProgress, addedUri = '') {
  const session = librarySession;
  const d = await call('/me/albums', { query: { limit: 50, offset: 0, market: 'from_token' } });
  const check = (page) => {
    if (session !== librarySession) throw new Error('Spotify-Anmeldung hat gewechselt.');
    if (!Array.isArray(page?.items) || !Number.isInteger(d?.total)) throw new Error('Spotify hat keine gültige Albumliste geliefert.');
  };
  check(d);
  const conv = (items) => items.filter((it) => it?.album).map((it) => toAlbum(it.album, it.added_at));
  const head = conv(d.items);
  const old = cachedLibrary();
  const matches = (a, i) => old.albums[i]?.id === a.id && old.albums[i]?.added === a.added;
  const complete = old && old.total === old.albums.length && head.length === Math.min(50, d.total);
  const now = Date.now();
  if (old && !addedUri && old.total === d.total && d.items.length === Math.min(50, d.total) && head.every(matches)) {
    // Gleiche Liste: weder mehrere MB schreiben noch die Ansicht neu aufbauen.
    library = { ...old, at: now };
    return library.albums;
  }
  // Nur nach eigenem Speichern, mit bekannter URI und exakt verschobenem Seitenanfang.
  // Nach sieben Tagen beim nächsten Hinzufügen wieder alle Seiten prüfen.
  if (complete && addedUri && old.total >= 50 && d.total === old.total + 1 &&
      now - old.fullAt < 7 * 86400e3 && head[0].spotify.uri === addedUri &&
      !old.albums.some(a => a.id === head[0].id) && head.slice(1).every(matches)) {
    library = { ...old, at: now, albums: [...head, ...old.albums.slice(49)], total: d.total };
  } else {
    let n = d.items.length;
    onProgress?.(n, d.total);
    const rest = await restPages(d, { workers: 2, onPage: (page) => {
      check(page);
      n += page.items.length;
      onProgress?.(n, d.total);
    } });
    check(d);
    // Kleine Abweichungen kommen vor (Spotify zählt entfernte Alben mit, nennt eins doppelt): kein Grund, nichts zu zeigen
    if (d.total - n >= 50) throw new Error('Spotify hat nicht alle Seiten geliefert.');
    const albums = [...new Map([...head, ...conv(rest)].map((a) => [a.id, a])).values()];
    library = { at: now, fullAt: now, albums, total: d.total };
  }
  ls.set(K.albums, library);
  return library.albums;
}

export const album = (spotifyId) => shared('sp:album:' + spotifyId, 180, () => albumLive(spotifyId), { local: false });

/** Album-Suche (für eigene Alben, die nicht in der Spotify-Bibliothek sind), gemerkt. */
export const findAlbums = (q) => shared('sp:find:' + norm(q), 60, () => search(q, 'album', 10));

async function albumLive(spotifyId) {
  const a = await call(`/albums/${spotifyId}`, { query: { market: 'from_token' } });
  const alb = toAlbum(a);
  alb.genre = (a.genres || [])[0] || '';
  alb.label = a.label;
  const items = [...(a.tracks?.items ?? []), ...await restPages(a.tracks)];
  alb.trackList = items.map((t) => toTrack(t, alb));
  return alb;
}

export const search = (q, type = 'album,track,artist', limit = 10) => call('/search', { query: { q, type, limit, market: 'from_token' } });

/** Album in der Spotify-Bibliothek speichern (oder entfernen). Neuer Weg: /me/library?uris=…, alter: /me/albums?ids=… */
export async function saveAlbum(uri, saved = true) {
  const method = saved ? 'PUT' : 'DELETE';
  try {
    await call('/me/library', { method, query: { uris: uri } });
  } catch (e) {
    if (![403, 404, 405].includes(e.status)) throw e;
    await call('/me/albums', { method, query: { ids: uri.split(':').pop() } });
  }
}

// ---------------------------------------------------------------- Playlists
export async function playlists() {
  const d = await call('/me/playlists', { query: { limit: 50 } });
  const out = [...(d.items ?? []), ...await restPages(d)].filter(Boolean);
  return out.map((p) => ({
    id: p.id, name: p.name, owner: p.owner?.display_name, ownerId: p.owner?.id,
    count: p.items?.total ?? p.tracks?.total ?? 0, image: image(p.images, 300), uri: p.uri, snapshot: p.snapshot_id,
    mine: p.owner?.id === profile?.id || p.collaborative,
  }));
}

export async function playlist(id) {
  const p = await call(`/playlists/${id}`, { query: { market: 'from_token' } });
  let page = p.items?.items ? p.items : p.tracks;
  if (!page?.items) page = await callEither([`/playlists/${id}/items`, `/playlists/${id}/tracks`], { query: { limit: 100, market: 'from_token' } });
  // Lange Playlists: Spotify nennt zu jedem Stand eine Kennung (snapshot_id). Ist sie unverändert, kommen
  // die Titel vom eigenen Server statt in vielen Seiten von Spotify.
  const long = !!page.next && !!p.snapshot_id;
  const saved = long ? await sharedGet('sp:pl:' + id, 60) : null;
  let tracks = saved && saved.snapshot === p.snapshot_id ? saved.tracks : null;
  if (!tracks) {
    const items = [...(page.items ?? []), ...await restPages(page)];
    tracks = items.map((it) => it?.item || it?.track).filter((t) => t && t.type === 'track' && t.uri && !t.is_local).map((t) => toTrack(t));
    if (long) sharedPut('sp:pl:' + id, { snapshot: p.snapshot_id, tracks });
  }
  const meId = (profile || await me().catch(() => null))?.id;
  return { id: p.id, name: p.name, description: p.description, image: image(p.images, 640), owner: p.owner?.display_name, uri: p.uri, tracks,
    mine: (!!meId && p.owner?.id === meId) || !!p.collaborative };
}

export async function createPlaylist(name) {
  const body = { name, public: false, description: 'Angelegt in BulldogBeats' };
  try {
    return await call('/me/playlists', { method: 'POST', body });
  } catch (e) {
    if (![403, 404, 405].includes(e.status)) throw e;
    const meId = (profile || await me()).id;
    return call(`/users/${encodeURIComponent(meId)}/playlists`, { method: 'POST', body });
  }
}

export async function addToPlaylist(id, uris) {
  for (let i = 0; i < uris.length; i += 100) {
    await callEither([`/playlists/${id}/items`, `/playlists/${id}/tracks`], { method: 'POST', body: { uris: uris.slice(i, i + 100) } });
  }
}

/** Einen Titel an Stelle position (0 = Anfang) einfügen. */
export async function insertInPlaylist(id, uri, position) {
  await callEither([`/playlists/${id}/items`, `/playlists/${id}/tracks`], { method: 'POST', body: { uris: [uri], position } });
}

/** Titel an Stelle position gegen eine andere Version tauschen: neue Version dort einfügen, alte entfernen. */
export async function replaceInPlaylist(id, oldUri, newUri, position) {
  if (oldUri === newUri) return;
  await callEither([`/playlists/${id}/items`, `/playlists/${id}/tracks`], { method: 'POST', body: { uris: [newUri], position } });
  await removeFromPlaylist(id, oldUri);
}

/** Titel aus einer Playlist entfernen (Spotify entfernt dabei alle Vorkommen dieses Titels). */
export async function removeFromPlaylist(id, uri) {
  try {
    await call(`/playlists/${id}/items`, { method: 'DELETE', body: { items: [{ uri }] } });
  } catch (e) {
    if (![403, 404, 405].includes(e.status)) throw e;
    await call(`/playlists/${id}/tracks`, { method: 'DELETE', body: { tracks: [{ uri }] } });
  }
}

/** Playlist löschen. Spotify kennt kein endgültiges Löschen: Die Playlist verlässt die Bibliothek
 *  (wie in der Spotify-App) und lässt sich durch erneutes Folgen zurückholen. */
export async function deletePlaylist(id) {
  try {
    await call('/me/library', { method: 'DELETE', query: { uris: `spotify:playlist:${id}` } });
  } catch (e) {
    if (![403, 404, 405].includes(e.status)) throw e;
    await call(`/playlists/${id}/followers`, { method: 'DELETE' });
  }
}

export async function restorePlaylist(id) {
  try {
    await call('/me/library', { method: 'PUT', query: { uris: `spotify:playlist:${id}` } });
  } catch (e) {
    if (![403, 404, 405].includes(e.status)) throw e;
    await call(`/playlists/${id}/followers`, { method: 'PUT' });
  }
}

export const renamePlaylist = (id, name) => call(`/playlists/${id}`, { method: 'PUT', body: { name } });

// ---------------------------------------------------------------- Abgleich lokal ↔ Spotify
export function norm(s) {
  return String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\s*[([][^)\]]*(remaster|deluxe|edition|version|expanded|anniversary|bonus|mono|stereo|reissue|special|collector|explicit)[^)\]]*[)\]]/g, '')
    .replace(/\s+-\s+.*(remaster|deluxe|edition|version|anniversary).*$/g, '')
    .replace(/&/g, ' and ').replace(/^(the|die|der|das)\s+/g, '')
    .replace(/[^a-z0-9ß]+/g, ' ').trim();
}
export const albumKey = (artist, title) => norm(String(artist).split(',')[0]) + '|' + norm(title);

// ---------------------------------------------------------------- Wiedergabe
const isTouchDevice = () => /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// In der Mac-App von BulldogBeats kann ersatzweise die Spotify-App auf dem Mac spielen (AppleScript, siehe macapp/). Das
// kostet keine Anfrage bei Spotify. Nur während einer Sperre des Abspielens, denn Spotify drängt sich bei jedem Titelstart
// in den Vordergrund (Jürgen 30.12.2026); sonst spielt BulldogBeats selbst.
const macBridge = window.webkit?.messageHandlers?.spotifyMac;
let macOff = !macBridge; // Spotify-App fehlt oder darf nicht gesteuert werden
let mode = isTouchDevice() ? 'connect' : 'browser';
export const playbackMode = () => mode;

let sdkPlayer = null, deviceId = null, sdkReady = null;
let currentUri = null, runUris = [], lastState = null, started = false, endedFired = false;
// Titelstart im Browser-Player: Während er läuft, zählen Meldungen zum alten Titel nicht. Sonst galt dessen
// Anhalten als Titelende, und die App sprang bei schnellem Weiterklicken von selbst noch ein Lied weiter.
let starting = false, settled = false;
let askNo = 0, lastAsk = 0, startRun = Promise.resolve(); // nur der zuletzt gewünschte Titel wird gestartet
let held = null, wantPaused = false; // Pause gedrückt, bevor der Titel gestartet war
// Spotify lehnt „spiele genau diesen Titel“ manchmal ab (403 „Restriction violated“, gemeldet 30.12.2026),
// nimmt denselben Titel aber als Teil seines Albums an. viaAlbumUntil: so lange gleich diesen Weg nehmen.
let viaAlbumUntil = 0, inAlbum = false, seen = false;
let kicked = false; // Browser-Player: neuer Titel einmal angestoßen (gegen stummes Abspielen, Jürgen 22.12.)

function loadSdk() {
  if (window.Spotify?.Player) return Promise.resolve();
  sdkReady ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error('Der Spotify-Player konnte nicht geladen werden.'));
    };
    const timer = setTimeout(fail, 15000);
    window.onSpotifyWebPlaybackSDKReady = () => { clearTimeout(timer); resolve(); };
    script.src = 'https://sdk.scdn.co/spotify-player.js';
    script.onerror = fail;
    document.head.appendChild(script);
  }).finally(() => { sdkReady = null; });
  return sdkReady;
}

let connecting = null;
function resetPlayer() {
  const old = sdkPlayer;
  sdkPlayer = null;
  deviceId = null;
  lastState = null;
  old?.disconnect();
}

export async function ensurePlayer(volume = 1) {
  if (mode !== 'browser') return null;
  if (connecting) return connecting;
  if (deviceId) return deviceId;
  connecting = connectPlayer(volume).finally(() => { connecting = null; });
  return connecting;
}

async function connectPlayer(volume) {
  await loadSdk();
  if (!token) throw new Error('Nicht mit Spotify verbunden');
  resetPlayer();
  let timer, fail, readyId;
  const ready = new Promise((resolve, reject) => {
    fail = reject;
    readyId = resolve;
  });
  const player = new window.Spotify.Player({
    name: 'BulldogBeats', volume,
    getOAuthToken: (cb) => accessToken().then(cb).catch(e => report(e.message)),
  });
  sdkPlayer = player;
  function report(message) {
    if (player !== sdkPlayer) return;
    deviceId = null;
    fail(new Error(message));
    emit({ type: 'error', message });
  }
  const listen = (event, fn) => player.addListener(event, data => {
    if (player === sdkPlayer) fn(data);
  });
  listen('player_state_changed', onSdkState);
  listen('initialization_error', ({ message }) => {
    mode = 'connect';
    report(`Dieser Browser kann Spotify nicht selbst abspielen, BulldogBeats steuert stattdessen deine Spotify-App. (${message})`);
  });
  listen('authentication_error', ({ message }) => {
    if (token) token.expires = 0;
    report('Spotify-Anmeldung: ' + message);
  });
  listen('account_error', () => report('Für die Wiedergabe ist Spotify Premium nötig.'));
  listen('playback_error', ({ message }) => emit({ type: 'error', message: 'Spotify: ' + message }));
  listen('not_ready', ({ device_id }) => { if (device_id === deviceId) deviceId = null; });
  listen('ready', ({ device_id }) => { deviceId = device_id; readyId(device_id); });
  try {
    timer = setTimeout(() => fail(new Error('Der Spotify-Player antwortet nicht.')), 15000);
    Promise.resolve().then(() => player.connect()).then(ok => {
      if (!ok) fail(new Error('Der Spotify-Player konnte sich nicht verbinden.'));
    }).catch(fail);
    return await ready;
  } catch (e) {
    if (player === sdkPlayer) resetPlayer();
    throw e;
  } finally { clearTimeout(timer); }
}

/** Direkt aus einem Klick heraus aufrufen (Autoplay-Regeln der Browser). */
export function activate() { try { sdkPlayer?.activateElement?.(); } catch { /* egal */ } }

function onSdkState(state) {
  if (mode !== 'browser' || !state || !currentUri || held || (starting && state.paused)) return;
  if (!state.paused) settled = true;
  lastState = { pos: state.position / 1000, dur: state.duration / 1000, paused: state.paused, uri: state.track_window?.current_track?.uri };
  emit('state');
  // Firefox/Safari: Nach einem Titelwechsel lief die Zeit manchmal weiter, aber man hörte nichts, bis man
  // Pause und wieder Abspielen drückte. Darum den neuen Titel einmal von selbst „anstoßen“, sobald er läuft.
  const now = state.track_window?.current_track;
  if (!kicked && !state.paused && (now?.uri === currentUri || now?.linked_from?.uri === currentUri)) {
    kicked = true;
    const uri = currentUri;
    setTimeout(() => { if (currentUri === uri && lastState && !lastState.paused) sdkPlayer?.resume(); }, 400);
  }
  // Über das Album gestartet, spielt Spotify danach dessen nächstes Lied: Das ist für uns das Titelende.
  const isOurs = now?.uri === currentUri || now?.linked_from?.uri === currentUri;
  if (isOurs) seen = true;
  else if (inAlbum && seen && now && !starting && !endedFired) { endedFired = true; emit('ended'); return; }
  const prev = state.track_window?.previous_tracks ?? [];
  const cur = state.track_window?.current_track;
  const finished = state.paused && state.position === 0 &&
    (prev.some((t) => t.uri === currentUri || t.linked_from?.uri === currentUri) || (cur && cur.uri !== currentUri && !cur.linked_from));
  if (finished && settled && !endedFired) { endedFired = true; emit('ended'); }
}

// Spotify Connect: die Spotify-App auf einem Gerät fernsteuern (iPhone)
export async function devices() {
  const d = await call('/me/player/devices');
  return (d?.devices ?? []).filter((x) => !x.is_restricted);
}
export const chosenDevice = () => ls.get(K.device);
export function chooseDevice(dev) { ls.set(K.device, { id: dev.id, name: dev.name, type: dev.type }); emit('device'); }

let deviceSeen = 0; // wann das gewählte Gerät zuletzt geantwortet hat
async function connectDevice() {
  const saved = chosenDevice();
  // Eben noch da: nicht bei jedem Titelwechsel erneut nach allen Geräten fragen
  if (saved?.id && Date.now() - deviceSeen < 10 * 60e3) return saved.id;
  const list = await devices();
  const dev = list.find((x) => x.id === saved?.id) || list.find((x) => x.name === saved?.name)
    || list.find((x) => x.is_active) || list.find((x) => /smartphone|tablet/i.test(x.type)) || list[0];
  if (!dev) {
    const e = new Error('Keine Spotify-App gefunden. Öffne kurz die Spotify-App auf diesem Gerät und tippe dann noch einmal auf Abspielen.');
    e.noDevice = true;
    throw e;
  }
  if (dev.id !== saved?.id) chooseDevice(dev);
  return dev.id;
}

/** uris: aktueller Titel und (bei Spotify Connect) die folgenden Spotify-Titel, damit die App auch bei gesperrtem iPhone weiterspielt.
 *  Jeder Start kostet eine Anfrage bei Spotify. Darum startet der erste Klick sofort, bei schnell folgenden Klicks aber
 *  nur noch der letzte; und es läuft immer nur ein Start, damit sich zwei nicht überholen. */
export async function play(uris, volume, albumId) {
  uris = [].concat(uris);
  const no = ++askNo;
  const quick = Date.now() - lastAsk < 800;
  lastAsk = Date.now();
  currentUri = uris[0];
  endedFired = false;
  started = false;
  starting = true;
  settled = false;
  seen = false;
  held = null;
  wantPaused = false;
  const wanted = () => no === askNo;
  if (quick) await sleep(350);
  if (wanted()) await startRun;
  if (!wanted()) return;
  const run = start(uris, volume, wanted, albumId);
  startRun = run.catch(() => {});
  try { await run; } finally { if (wanted()) starting = false; }
}

/** Einen Titel starten. Bremst Spotify kurz (429), warten und es noch einmal versuchen, aber nur, solange er noch gewünscht ist. */
const isRestricted = (e) => e.status === 403 && /restriction/i.test(`${e.message} ${e.reason || ''}`);

async function start(uris, volume, wanted, albumId) {
  const album = /^sp:[A-Za-z0-9]+$/.test(albumId || '') ? `spotify:album:${albumId.slice(3)}` : '';
  let useAlbum = !!album && Date.now() < viaAlbumUntil;
  let refused = 0, reconnected = false;
  for (let attempt = 0; wanted(); attempt++) {
    if (wantPaused) { held = { uris, volume, albumId }; return; }
    try {
      await sendStart(uris, volume, wanted, useAlbum ? album : '');
      if (useAlbum && refused === 1) viaAlbumUntil = Date.now() + 30 * 60e3;
      break;
    } catch (e) {
      if (isRestricted(e)) {
        refused++;
        if (refused === 1 && album) { useAlbum = !useAlbum; continue; } // den anderen Weg versuchen
        const why = await refusedError(uris[0]);
        if (why.unplayable || !wanted()) throw why; // liegt am Lied: neu anmelden hilft nicht
        if (refused <= 2 && mode === 'browser') { // Spotify-Player neu anmelden, dann noch einmal
          refused = 2; useAlbum = false; viaAlbumUntil = 0;
          resetPlayer();
          continue;
        }
        throw why;
      }
      if (e.status === 404 && mode === 'browser' && !reconnected && wanted()) {
        reconnected = true;
        resetPlayer();
        continue;
      }
      if (e.status === 404 && mode === 'connect' && deviceSeen && attempt < 3) { deviceSeen = 0; continue; } // Gerät ist weg: neu suchen
      if (e.status === 429 && e.wait > 30 && mode === 'browser' && !macOff) continue; // die Spotify-App übernimmt
      if (e.status !== 429 || e.wait > 30 || attempt >= 3) throw e;
      if (wanted()) emit({ type: 'error', message: `Spotify bremst kurz. Das Lied startet in ${Math.ceil(e.wait)} Sekunden.` });
      await sleep(e.wait * 1000);
    }
  }
  if (wanted() && wantPaused) pause(true);
}

/** Verständliche Meldung, wenn Spotify einen Titel gar nicht starten will. */
async function refusedError(uri) {
  const t = await call(`/tracks/${uri.split(':').pop()}`, { query: { market: 'from_token' }, once: true }).catch(() => null);
  const name = t?.name ? `„${t.name}“` : 'dieses Lied';
  const gone = t?.is_playable === false;
  const e = new Error(gone
    ? `Spotify bietet ${name} gerade nicht zum Abspielen an. In eigenen Playlists findest du mit ⇄ eine andere Version.`
    : `Spotify lehnt es gerade ab, ${name} zu starten (Restriction violated).`);
  e.refused = true;
  e.unplayable = gone;
  return e;
}

// ---- Spotify-App auf dem Mac
let macUri = null;    // was die App wirklich spielt (Spotify tauscht manche Titel gegen eine gleichwertige Aufnahme)
let macAt = 0;        // wann lastState gelesen wurde
let macLost = false;  // in der Spotify-App wurde von Hand etwas anderes gestartet
let macTimer = null;

async function mac(cmd, args = {}) {
  let t;
  const r = await Promise.race([
    macBridge.postMessage({ cmd, ...args }),
    new Promise((_, no) => { t = setTimeout(() => no(new Error('Die Spotify-App antwortet nicht.')), 15000); }),
  ]).finally(() => clearTimeout(t));
  if (r?.error) { const e = new Error(r.error); e.mac = r.code; throw e; }
  return r;
}
const macDo = (cmd, args) => mac(cmd, args).catch((e) => emit({ type: 'error', message: e.message }));

async function macStart(volume, wanted) {
  const want = currentUri;
  const before = await mac('state');
  if (!wanted()) return;
  await mac('play', { uri: want, volume: Math.round((volume ?? 1) * 100) });
  for (let i = 0; i < 30 && wanted(); i++) {
    const st = await mac('state');
    if (!st.paused && (st.uri === want || st.uri !== before.uri)) {
      macUri = st.uri;
      macLost = false;
      lastState = st;
      macAt = Date.now();
      return;
    }
    await sleep(200);
  }
  if (!wanted()) return;
  const e = new Error('Die Spotify-App startet dieses Lied nicht. In eigenen Playlists findest du mit ⇄ eine andere Version.');
  e.refused = true;
  throw e;
}

async function macPosition() {
  if (!currentUri || macLost) return lastState;
  const no = askNo, old = lastState, since = (Date.now() - macAt) / 1000;
  let st;
  try { st = await mac('state'); } catch { return old; }
  if (no !== askNo || starting || held) return null;
  const nearEnd = old && !old.paused && old.dur && old.pos + since > old.dur - 4;
  const end = () => { if (no === askNo && !endedFired) { endedFired = true; emit('ended'); } };
  if (st.uri !== macUri || (st.paused && st.pos < 1 && nearEnd)) {
    if (nearEnd) end();
    else if (st.uri !== macUri) { macLost = true; lastState = { ...old, paused: true }; }
    else lastState = st;
    return lastState;
  }
  // Kurz vor Schluss selbst weiterschalten, damit Spotify nicht erst ein fremdes Lied anspielt
  clearTimeout(macTimer);
  const left = st.dur - st.pos;
  if (!st.paused && st.dur && left < 1.6) macTimer = setTimeout(() => { if (lastState && !lastState.paused) end(); }, Math.max(0, left - 0.15) * 1000);
  lastState = st;
  macAt = Date.now();
  return st;
}

/** Vor jedem Titelstart: Ist das Abspielen länger gesperrt, übernimmt die Spotify-App; danach spielt BulldogBeats wieder selbst. */
async function pickMode() {
  if (mode === 'connect' || !macBridge) return;
  const next = !macOff && holdOf('player') > (mode === 'mac' ? 0 : 30e3) ? 'mac' : 'browser';
  if (next === mode) return;
  if (mode === 'mac') { clearTimeout(macTimer); if (!macLost) await mac('pause').catch(() => {}); }
  else {
    await sdkPlayer?.pause().catch(() => {});
    emit({ type: 'error', message: 'Spotify bremst gerade das Abspielen. Solange spielt die Spotify-App auf diesem Mac.' });
  }
  lastState = null;
  mode = next;
}

async function sendStart(uris, volume, wanted, album) {
  await pickMode();
  if (!wanted()) return;
  if (mode === 'mac') {
    try { await macStart(volume, wanted); return; } catch (e) {
      if (!['missing', 'denied'].includes(e.mac)) throw e;
      macOff = true;
      mode = 'browser';
      if (e.mac === 'denied') emit({ type: 'error', message: e.message });
    }
  }
  if (mode === 'connect') {
    const id = await connectDevice();
    if (!wanted()) return;
    runUris = album ? uris.slice(0, 1) : uris.slice(0, 50);
    lastState = { pos: 0, dur: 0, paused: false, uri: currentUri };
    await call('/me/player/play', { method: 'PUT', query: { device_id: id }, body: album ? { context_uri: album, offset: { uri: currentUri } } : { uris: runUris }, once: true });
    deviceSeen = Date.now();
    return;
  }
  kicked = false;
  inAlbum = !!album;
  const id = await ensurePlayer(volume);
  // Läuft noch ein Spotify-Titel, ihn erst anhalten: direkt darüber gestartet blieb der neue Titel teils stumm.
  if (lastState && !lastState.paused) { try { await sdkPlayer?.pause(); lastState.paused = true; } catch { /* egal */ } }
  if (!wanted()) return;
  runUris = [currentUri];
  settled = false;
  await call('/me/player/play', { method: 'PUT', query: { device_id: id }, body: album ? { context_uri: album, offset: { uri: currentUri } } : { uris: runUris }, once: true });
}

const remote = (path, query, method = 'PUT') => call(path, { method, query: { ...query, device_id: chosenDevice()?.id } }).catch((e) => emit({ type: 'error', message: 'Spotify: ' + e.message }));

export function pause(now = false) {
  if (starting && !now) { // greift, sobald der Start durch ist; der vorige Titel verstummt sofort
    wantPaused = true;
    if (mode === 'mac') return macDo('pause');
    return mode === 'connect' ? undefined : sdkPlayer?.pause();
  }
  if (mode === 'mac') { clearTimeout(macTimer); if (lastState) lastState = { ...lastState, paused: true }; return macLost ? undefined : macDo('pause'); }
  return mode === 'connect' ? remote('/me/player/pause') : sdkPlayer?.pause();
}
export function resume() {
  wantPaused = false;
  if (held) { const h = held; held = null; return play(h.uris, h.volume, h.albumId).catch((e) => emit({ type: 'error', message: e.message })); }
  if (mode === 'mac') return macLost ? play([currentUri]).catch((e) => emit({ type: 'error', message: e.message })) : macDo('resume');
  return mode === 'connect' ? remote('/me/player/play') : sdkPlayer?.resume();
}
export function seek(sec) {
  if (mode === 'mac') { clearTimeout(macTimer); if (lastState) lastState = { ...lastState, pos: sec }; macAt = Date.now(); return macDo('seek', { sec }); }
  return mode === 'connect' ? remote('/me/player/seek', { position_ms: Math.round(sec * 1000) }) : sdkPlayer?.seek(Math.round(sec * 1000));
}
export function setVolume(v) {
  if (mode === 'mac') macDo('volume', { volume: Math.round(v * 100) });
  else if (mode !== 'connect') sdkPlayer?.setVolume(v);
}
export function stop() {
  const wasPlaying = lastState && !lastState.paused;
  askNo++; // einen noch wartenden Start verwerfen
  starting = false; held = null;
  currentUri = null; runUris = [];
  if (wasPlaying) pause();
}
export const paused = () => (lastState ? lastState.paused : true);

/** Aktueller Stand; bei Spotify Connect wird hier auch das Titelende erkannt. */
export async function position() {
  if (starting || held) return null; // der Stand gehört noch zum vorigen Titel
  if (mode === 'mac') return macPosition();
  if (mode === 'browser') {
    const s = await sdkPlayer?.getCurrentState();
    if (s) lastState = { pos: s.position / 1000, dur: s.duration / 1000, paused: s.paused, uri: s.track_window?.current_track?.uri };
    return lastState;
  }
  if (!currentUri) return null;
  let d;
  // Netz kurz weg oder Spotify bremst: das ist kein Titelende (sonst spränge die App zum nächsten Lied)
  try { d = await call('/me/player'); } catch { return lastState; }
  const uri = d?.item?.uri;
  const st = { pos: (d?.progress_ms || 0) / 1000, dur: (d?.item?.duration_ms || 0) / 1000, paused: !d?.is_playing, uri };
  if (uri === currentUri && d?.is_playing) started = true;
  if (started && uri && uri !== currentUri && runUris.includes(uri)) {
    currentUri = uri;
    emit({ type: 'remote-track', uri, pos: st.pos, dur: st.dur });
  } else if (started && !endedFired && (!d || (uri !== currentUri && !runUris.includes(uri)) || (!d.is_playing && st.pos === 0))) {
    endedFired = true;
    emit('ended');
  }
  lastState = st;
  return st;
}

// ---------------------------------------------------------------- Interpreten
/** Interpreten bei Spotify über den Namen finden (genauer Treffer, sonst null). */
const artistRuns = new Map();
const fullAt = 30 * 864e5;
/** Interpret und seine Alben bei Spotify, je Aufruf höchstens eine Seite. Ohne `previous` kommt der gemerkte Stand (auf
 *  dem Server) oder die erste Seite; mit `previous` die nächste Seite bzw. bei alten Listen neue Alben dazu. Bekannte
 *  Alben gehen dabei nie verloren. Gemerkt wird nur der Offset, keine fremde URL für angemeldete Aufrufe. */
export async function artistWithAlbums(name, previous = null) {
  const key = 'sp:artist:' + norm(name);
  if (artistRuns.has(key)) return artistRuns.get(key);
  const run = (async () => {
    const saved = previous || await sharedGet(key, 3650);
    if (!previous && saved) return saved;
    const pics = saved ? null : await sharedGet('sp:pics:' + norm(name), 30);
    const ar = saved?.ar || pics?.ar || await artistByName(name, true);
    const out = { ar, albums: [], at: Date.now() };
    if (ar) {
      const known = saved?.albums ?? [];
      const offset = saved?.partial && Number.isSafeInteger(saved.offset) && saved.offset > 0 &&
        Date.now() - saved.at < fullAt ? saved.offset : 0;
      const query = { include_groups: 'album,compilation', limit: 10, offset, market: 'from_token' };
      let d;
      try { d = await call(`/artists/${encodeURIComponent(ar.id)}/albums`, { query, once: true }); } catch (e) {
        if (e.status !== 429 || saved) throw e;
        // Interpretenalben gesperrt: wenigstens die Treffer der Albumsuche zeigen (eigener Bereich)
        const f = await call('/search', { query: { q: `artist:"${name}"`, type: 'album', limit: 10, market: 'from_token' }, once: true });
        out.albums = (f?.albums?.items ?? []).filter((x) => x?.artists?.some((y) => y.id === ar.id)).map((a) => toAlbum(a));
        if (!out.albums.length) throw e;
        Object.assign(out, { partial: true, at: 0 });
        sharedPut(key, out);
        return out;
      }
      if (!Array.isArray(d?.items) || (d.next && !d.items.length))
        throw new Error('Spotify hat keine gültige Albumliste geliefert.');
      const page = d.items.filter(Boolean).map((a) => toAlbum(a));
      out.albums = [...new Map([...known, ...page].map((a) => [a.id, a])).values()];
      // War die Liste schon vollständig, genügt die neueste Seite, um neue Alben zu ergänzen
      out.partial = Boolean(d.next) && !(known.length && !saved.partial);
      if (out.partial) out.offset = offset + d.items.length;
    }
    sharedPut(key, out);
    return out;
  })();
  artistRuns.set(key, run);
  try { return await run; } finally { artistRuns.delete(key); }
}

/** Foto und einige Alben für die Bildershow: höchstens 2 Anfragen statt der ganzen Diskografie (bis zu 11). */
export async function artistPics(name) {
  const full = await sharedGet('sp:artist:' + norm(name), 30);
  if (full) return full;
  return shared('sp:pics:' + norm(name), 30, async () => {
    const ar = await artistByName(name);
    return { ar, albums: ar ? await artistAlbums(ar.id, 10) : [] };
  });
}

export async function artistByName(name, once = false) {
  const d = await call('/search', { query: { q: `artist:${name}`, type: 'artist', limit: 10, market: 'from_token' }, once });
  const items = (d?.artists?.items ?? []).filter(Boolean);
  const hit = items.find((a) => norm(a.name) === norm(name));
  return hit ? { id: hit.id, name: hit.name, image: image(hit.images, 640), genres: hit.genres ?? [] } : null;
}

export async function artistAlbums(id, max = 100) {
  const d = await call(`/artists/${id}/albums`, { query: { include_groups: 'album,compilation', limit: 10, market: 'from_token' } });
  return [...(d?.items ?? []), ...await restPages(d, { max })].filter(Boolean).map((a) => toAlbum(a));
}
