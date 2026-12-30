// Spotify-Anbindung: Anmeldung (PKCE, ohne Geheimnis auf dem Server), Web API,
// Wiedergabe im Browser (Web Playback SDK, Mac) oder über Spotify Connect (iPhone).
// Regeln im Spotify-Entwicklermodus (Stand 2026): nur HTTPS, Suche höchstens 10 Treffer,
// keine Sammelabfragen (/albums?ids=), Speichern über /me/library, Playlist-Inhalte über /items.

import { shared, sharedGet, sharedPut } from './lib.js';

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
  const r = await fetch(`${AUTH}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, ...body }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(d.error_description || d.error || 'Spotify-Anmeldung fehlgeschlagen');
    e.code = d.error;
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
  token = null; profile = null; library = null;
  for (const k of Object.values(K)) ls.del(k);
  ls.del('bb.spotify.me');
  sdkPlayer?.disconnect();
  sdkPlayer = null; deviceId = null;
  emit('auth');
}

// ---------------------------------------------------------------- Web API
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Verlangt Spotify eine Pause (429), warten alle Anfragen gemeinsam. Weiterfragen verlängert die Sperre nur.
let pauseUntil = ls.get('bb.spotify.pause') || 0;
function pauseFor(sec) {
  pauseUntil = Math.max(pauseUntil, Date.now() + sec * 1000);
  if (sec > 30) ls.set('bb.spotify.pause', pauseUntil); // auch nach dem Neuladen der Seite noch einhalten
}
function pauseError(wait) {
  const e = new Error(`Spotify bremst gerade, weil zu viele Anfragen kamen. In etwa ${Math.max(1, Math.round(wait / 60))} Minuten geht es wieder.`);
  e.status = 429;
  e.wait = wait;
  return e;
}

/** once: bei 429 nicht selbst warten und wiederholen, sondern melden (e.wait). Für Titelstarts, siehe play(). */
export async function call(path, { method = 'GET', body, query, once = false } = {}) {
  const url = new URL(path.startsWith('http') ? path : API + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  const control = path.startsWith('/me/player'); // Abspielen und Pause sollen es immer versuchen
  for (let attempt = 0; attempt < 4; attempt++) {
    const hold = pauseUntil - Date.now();
    if (hold > 0 && !control) {
      if (hold > 30000) throw pauseError(hold / 1000);
      await sleep(hold + Math.random() * 300);
    }
    // Nie endlos warten: eine Anfrage, die nach 20 s keine Antwort hat, wird neu gestellt.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let r;
    try {
      r = await fetch(url, {
        method, signal: ctl.signal,
        headers: { Authorization: 'Bearer ' + await accessToken(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      clearTimeout(timer);
      if (attempt === 3 || method !== 'GET') throw new Error(err.name === 'AbortError' ? 'Spotify antwortet nicht (Zeitüberschreitung).' : 'Keine Verbindung zu Spotify.');
      await sleep(500 * (attempt + 1));
      continue;
    }
    clearTimeout(timer);
    if (r.status === 429) {
      // Tageskontingent aufgebraucht (seit Juli 2026 eigens gekennzeichnet) oder nur zu schnell?
      const quota = JSON.stringify(await r.json().catch(() => '')).includes('QUOTA_EXCEEDED');
      const wait = parseInt(r.headers.get('Retry-After'), 10) || (quota ? 600 : 2 * (attempt + 1));
      pauseFor(wait);
      if (wait > 30 || once) throw pauseError(wait);
      if (control) await sleep(wait * 1000);
      continue;
    }
    if (r.status >= 500 && method === 'GET' && attempt < 3) { await sleep(700 * (attempt + 1)); continue; }
    if (r.status === 401 && attempt === 0) { token.expires = 0; continue; }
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
let library = null; // { at, albums, total }: auch dann da, wenn der Browser-Speicher voll ist
const cachedLibrary = () => (library ??= ls.get(K.albums));
export const cachedAlbums = () => cachedLibrary()?.albums ?? [];
export const cachedAt = () => cachedLibrary()?.at ?? 0;

/** Die übrigen Seiten einer Liste, mehrere gleichzeitig statt nacheinander. `page` ist die erste Seite. */
async function restPages(page, { max = Infinity, onPage } = {}) {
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
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, async () => {
    while (i < urls.length) { const k = i++; const d = await call(urls[k]); parts[k] = d?.items ?? []; onPage?.(d); }
  }));
  return parts.flat();
}

export async function savedAlbums(onProgress) {
  const d = await call('/me/albums', { query: { limit: 50, offset: 0, market: 'from_token' } });
  const conv = (items) => items.filter((it) => it?.album).map((it) => toAlbum(it.album, it.added_at));
  const head = conv(d.items ?? []);
  const old = cachedLibrary();
  // Neueste zuerst: gleiche Anzahl und gleiche erste Seite heißt, es hat sich nichts geändert
  if (old?.total != null && old.total === d.total && head.every((a, i) => old.albums[i]?.id === a.id && old.albums[i]?.added === a.added)) {
    library = { ...old, at: Date.now() };
  } else {
    let n = d.items?.length ?? 0;
    onProgress?.(n, d.total);
    const rest = await restPages(d, { onPage: (p) => { n += p?.items?.length ?? 0; onProgress?.(n, d.total); } });
    library = { at: Date.now(), albums: [...head, ...conv(rest)], total: d.total };
  }
  ls.set(K.albums, library);
  return library.albums;
}

export const album = (spotifyId) => shared('sp:album:' + spotifyId, 30, () => albumLive(spotifyId), { local: false });

/** Album-Suche (für eigene Alben, die nicht in der Spotify-Bibliothek sind), gemerkt. */
export const findAlbums = (q) => shared('sp:find:' + norm(q), 7, () => search(q, 'album', 10));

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
  sdkReady ??= new Promise((resolve, reject) => {
    window.onSpotifyWebPlaybackSDKReady = resolve;
    const s = document.createElement('script');
    s.src = 'https://sdk.scdn.co/spotify-player.js';
    s.onerror = () => reject(new Error('Der Spotify-Player konnte nicht geladen werden.'));
    document.head.appendChild(s);
  });
  return sdkReady;
}

export async function ensurePlayer(volume = 1) {
  if (mode === 'connect') return null;
  if (deviceId) return deviceId;
  await loadSdk();
  if (!sdkPlayer) {
    sdkPlayer = new window.Spotify.Player({ name: 'BulldogBeats', getOAuthToken: (cb) => accessToken().then(cb).catch(() => {}), volume });
    sdkPlayer.addListener('player_state_changed', onSdkState);
    sdkPlayer.addListener('initialization_error', ({ message }) => {
      mode = 'connect';
      emit({ type: 'error', message: `Dieser Browser kann Spotify nicht selbst abspielen, BulldogBeats steuert stattdessen deine Spotify-App. (${message})` });
    });
    sdkPlayer.addListener('authentication_error', ({ message }) => emit({ type: 'error', message: 'Spotify-Anmeldung: ' + message }));
    sdkPlayer.addListener('account_error', () => emit({ type: 'error', message: 'Für die Wiedergabe ist Spotify Premium nötig.' }));
    sdkPlayer.addListener('playback_error', ({ message }) => emit({ type: 'error', message: 'Spotify: ' + message }));
    sdkPlayer.addListener('not_ready', ({ device_id }) => { if (device_id === deviceId) deviceId = null; });
  }
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Der Spotify-Player antwortet nicht.')), 15000);
    sdkPlayer.addListener('ready', ({ device_id }) => { clearTimeout(t); deviceId = device_id; resolve(device_id); });
  });
  if (!(await sdkPlayer.connect())) throw new Error('Der Spotify-Player konnte sich nicht verbinden.');
  return ready;
}

/** Direkt aus einem Klick heraus aufrufen (Autoplay-Regeln der Browser). */
export function activate() { try { sdkPlayer?.activateElement?.(); } catch { /* egal */ } }

function onSdkState(state) {
  if (!state || !currentUri || held || (starting && state.paused)) return;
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
  let refused = 0;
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
          sdkPlayer?.disconnect(); deviceId = null; lastState = null;
          continue;
        }
        throw why;
      }
      if (e.status === 404 && mode === 'connect' && deviceSeen) { deviceSeen = 0; continue; } // Gerät ist weg: neu suchen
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

async function sendStart(uris, volume, wanted, album) {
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
    return mode === 'connect' ? undefined : sdkPlayer?.pause();
  }
  return mode === 'connect' ? remote('/me/player/pause') : sdkPlayer?.pause();
}
export function resume() {
  wantPaused = false;
  if (held) { const h = held; held = null; return play(h.uris, h.volume, h.albumId).catch((e) => emit({ type: 'error', message: e.message })); }
  return mode === 'connect' ? remote('/me/player/play') : sdkPlayer?.resume();
}
export function seek(sec) { return mode === 'connect' ? remote('/me/player/seek', { position_ms: Math.round(sec * 1000) }) : sdkPlayer?.seek(Math.round(sec * 1000)); }
export function setVolume(v) { if (mode !== 'connect') sdkPlayer?.setVolume(v); }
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
/** Interpret und seine Alben bei Spotify, eine Woche im Browser gemerkt (spart Anfragen; Spotify bremst sonst). */
export function artistWithAlbums(name) {
  return shared('sp:artist:' + norm(name), 7, async () => {
    const ar = await artistByName(name);
    const albums = ar ? await artistAlbums(ar.id) : [];
    return { ar, albums, at: Date.now() };
  });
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

export async function artistByName(name) {
  const d = await search(`artist:${name}`, 'artist', 10);
  const items = (d?.artists?.items ?? []).filter(Boolean);
  const hit = items.find((a) => norm(a.name) === norm(name));
  return hit ? { id: hit.id, name: hit.name, image: image(hit.images, 640), genres: hit.genres ?? [] } : null;
}

export async function artistAlbums(id, max = 100) {
  const d = await call(`/artists/${id}/albums`, { query: { include_groups: 'album,compilation', limit: 10, market: 'from_token' } });
  return [...(d?.items ?? []), ...await restPages(d, { max })].filter(Boolean).map((a) => toAlbum(a));
}
