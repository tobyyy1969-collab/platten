// Tidal-Anbindung: Anmeldung (PKCE, ohne Geheimnis auf dem Server) und Katalog (openapi.tidal.com/v2, JSON:API).
// Tidals Regeln (Developer Terms, Stand 2024): fremde Apps dürfen über das SDK nur 30-Sekunden-Hörproben
// abspielen; ganze Lieder nur über den eingebetteten Tidal-Player (embed.tidal.com) und nur für Abonnenten.
// Deshalb spielt BulldogBeats Tidal über diesen Player bzw. „In Tidal öffnen“, nicht über die eigene Warteschlange.

import { report, shared } from './lib.js';

const API = 'https://openapi.tidal.com/v2';
const LOGIN = 'https://login.tidal.com/authorize';
const TOKEN = 'https://auth.tidal.com/v1/oauth2/token';
const SCOPES = 'user.read collection.read playlists.read search.read';
const COUNTRY = 'DE';
const K = { token: 'bb.tidal.token', verifier: 'bb.tidal.verifier', back: 'bb.tidal.back', state: 'bb.tidal.state' };

let clientId = '';
let token = null; // { access, refresh, expires, user }

const listeners = new Set();
const emit = (what) => listeners.forEach((fn) => fn(what));
export const on = (fn) => listeners.add(fn);

const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* voll oder privat */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* egal */ } },
};

export const redirectUri = () => `${location.origin}/tidal-callback`;
export const secureOk = () => window.isSecureContext && (location.protocol === 'https:' || location.hostname === '127.0.0.1');
export const configured = () => !!clientId;
export const isConnected = () => !!token?.refresh;

/** Beim Start aufrufen. Erledigt auch die Rückkehr von der Tidal-Anmeldung (/tidal-callback?code=…). */
export async function init(id) {
  clientId = id || '';
  token = ls.get(K.token);
  if (location.pathname === '/tidal-callback') {
    const params = new URLSearchParams(location.search);
    const back = ls.get(K.back) || '#/alben';
    history.replaceState(null, '', '/' + back);
    const state = ls.get(K.state);
    ls.del(K.state);
    if (params.get('code')) {
      if (state && params.get('state') !== state) throw new Error('Tidal-Anmeldung: Antwort passt nicht zur Anfrage. Bitte noch einmal verbinden.');
      await exchangeCode(params.get('code'));
    } else if (params.get('error')) {
      throw new Error(params.get('error') === 'access_denied' ? 'Tidal-Anmeldung abgebrochen' : 'Tidal-Anmeldung fehlgeschlagen: ' + (params.get('error_description') || params.get('error')));
    }
  }
}

// ---------------------------------------------------------------- Anmeldung
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function login() {
  if (!clientId) throw new Error('Auf dem Server ist noch keine Tidal-Client-ID eingetragen.');
  if (!secureOk()) throw new Error('Tidal braucht die sichere Adresse (https://…ts.net).');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  ls.set(K.verifier, verifier);
  ls.set(K.state, state);
  ls.set(K.back, location.hash || '#/alben');
  // Leerzeichen als %20, nicht als „+“: Tidals Anmeldeseite liest „+“ sonst als Teil des Scope-Namens (Fehler 11102).
  const q = Object.entries({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri(), scope: SCOPES,
    code_challenge_method: 'S256', code_challenge: challenge, state,
  }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  location.href = `${LOGIN}?${q}`;
}

async function tokenRequest(body) {
  const r = await fetch(TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, ...body }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(d.error_description || d.error || 'Tidal-Anmeldung fehlgeschlagen');
    e.code = d.error;
    throw e;
  }
  token = {
    access: d.access_token, refresh: d.refresh_token || token?.refresh,
    expires: Date.now() + ((d.expires_in || 3600) - 60) * 1000,
    user: d.user_id ?? d.user?.userId ?? token?.user ?? null,
  };
  ls.set(K.token, token);
  emit('auth');
}

async function exchangeCode(code) {
  const verifier = ls.get(K.verifier);
  ls.del(K.verifier);
  await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: verifier });
}

let refreshing = null;
async function accessToken() {
  if (!token) throw new Error('Nicht mit Tidal verbunden');
  if (Date.now() < token.expires) return token.access;
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh })
    .catch((e) => { if (e.code === 'invalid_grant') logout(); throw e; })
    .finally(() => { refreshing = null; });
  await refreshing;
  return token.access;
}

export function logout() {
  token = null;
  for (const k of Object.values(K)) ls.del(k);
  for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith('bb.td.')) ls.del(k); }
  emit('auth');
}

// ---------------------------------------------------------------- Web API (JSON:API)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, query = {}) {
  const url = new URL(path.startsWith('http') ? path : API + path);
  if (!url.searchParams.has('countryCode')) url.searchParams.set('countryCode', COUNTRY);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  for (let attempt = 0; attempt < 4; attempt++) {
    const bearer = await accessToken();
    const asked = Date.now();
    const r = await fetch(url, { headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/vnd.api+json' } })
      .catch((e) => { report('tidal', '', 0, Date.now() - asked); throw e; });
    report('tidal', '', r.status, Date.now() - asked, ...(r.status === 429 ? ['all', parseInt(r.headers.get('Retry-After') || '2', 10)] : []));
    if (r.status === 429) {
      const wait = parseInt(r.headers.get('Retry-After') || '2', 10);
      if (wait > 30) throw Object.assign(new Error('Tidal bremst gerade, weil zu viele Anfragen kamen. Bitte später noch einmal.'), { status: 429 });
      await sleep(wait * 1000);
      continue;
    }
    if (r.status === 401 && attempt === 0 && token) { token.expires = 0; continue; }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = d.errors?.[0]?.detail || d.errors?.[0]?.title || `Fehler ${r.status}`;
      throw Object.assign(new Error('Tidal: ' + msg), { status: r.status });
    }
    return d;
  }
  throw new Error('Tidal antwortet gerade nicht.');
}

/** Alle Seiten einer Liste holen (links.next), samt mitgelieferter Objekte. */
async function callAll(path, query = {}, max = 300) {
  let d = await call(path, query);
  const data = [...(d.data || [])];
  const included = [...(d.included || [])];
  while (d.links?.next && data.length < max) {
    d = await call(d.links.next.startsWith('http') ? d.links.next : API + d.links.next.replace(/^\/v2/, ''));
    data.push(...(d.data || []));
    included.push(...(d.included || []));
  }
  return { data, included };
}

const index = (included) => {
  const m = new Map();
  for (const x of included || []) m.set(`${x.type}:${x.id}`, x);
  return m;
};
const rel = (obj, name) => {
  const d = obj?.relationships?.[name]?.data;
  return Array.isArray(d) ? d : d ? [d] : [];
};

/** ISO-Dauer (PT3M25S) in Sekunden. */
export function seconds(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(iso || '');
  if (!m) return typeof iso === 'number' ? iso : 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}

function pickImage(artwork, size) {
  const files = (artwork?.attributes?.files || []).filter((f) => f.href);
  if (!files.length) return '';
  files.sort((a, b) => (a.meta?.width || 0) - (b.meta?.width || 0));
  return (files.find((f) => (f.meta?.width || 0) >= size) || files[files.length - 1]).href;
}

const shareLink = (attrs, kind, id) => (attrs?.externalLinks || []).find((l) => l.href)?.href || `https://tidal.com/browse/${kind}/${id}`;

/** Album aus einer JSON:API-Antwort in das BulldogBeats-Format bringen. */
function toAlbum(a, inc) {
  const at = a.attributes || {};
  const artists = rel(a, 'artists').map((r) => inc.get(`artists:${r.id}`)?.attributes?.name).filter(Boolean);
  const art = rel(a, 'coverArt').map((r) => inc.get(`artworks:${r.id}`))[0];
  return {
    id: 'td:' + a.id, tidalId: a.id, title: at.title + (at.version ? ` (${at.version})` : ''),
    artist: artists.join(', ') || '', year: at.releaseDate ? +at.releaseDate.slice(0, 4) : null,
    image: pickImage(art, 300), imageLarge: pickImage(art, 640), count: at.numberOfItems || null,
    type: at.type || at.albumType || 'ALBUM', url: shareLink(at, 'album', a.id), formats: ['Tidal'],
    quality: (at.mediaTags || []).includes('HIRES_LOSSLESS') ? 'Hi-Res' : (at.mediaTags || []).includes('LOSSLESS') ? 'CD-Qualität' : '',
  };
}

/** Mehrere Alben mit Interpret und Cover nachladen (je 20 auf einmal). */
async function albumsById(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 20) {
    const part = ids.slice(i, i + 20);
    const d = await call('/albums', { 'filter[id]': part.join(','), include: 'artists,coverArt' });
    const inc = index(d.included);
    const byId = new Map((d.data || []).map((a) => [a.id, toAlbum(a, inc)]));
    out.push(...part.map((id) => byId.get(id)).filter(Boolean));
  }
  return out;
}

/** Suche: erst die Suchergebnisse anlegen (/searchResults?filter[query]=…), die Treffer stehen in den Beziehungen. */
async function searchRaw(q, include) {
  const d = await call('/searchResults', { 'filter[query]': q, include });
  const res = Array.isArray(d.data) ? d.data[0] : d.data;
  const inc = index(d.included);
  const ids = (name) => rel(res, name).map((x) => x.id);
  return { ids, inc };
}

/** Suche: Alben und Interpreten. */
export async function search(q) {
  const { ids, inc: ainc } = await searchRaw(q, 'albums,artists');
  const albums = await albumsById(ids('albums').slice(0, 12));
  const artists = ids('artists').map((id) => ainc.get(`artists:${id}`)).filter(Boolean)
    .map((x) => ({ id: x.id, name: x.attributes?.name })).filter((x) => x.name).slice(0, 8);
  return { albums, artists };
}

export function norm(s) {
  return String(s || '').toLocaleLowerCase('de').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/^(the|die) /, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Album zu Interpret und Titel suchen (für die Albumseite). */
export function findAlbum(artist, title) {
  return shared('td:find:' + norm(artist) + '|' + norm(title), 7, () => findAlbumLive(artist, title));
}

async function findAlbumLive(artist, title) {
  const { ids } = await searchRaw(`${artist} ${title}`.trim(), 'albums');
  const list = await albumsById(ids('albums').slice(0, 10));
  const nt = norm(title).replace(/ (remaster(ed)?|deluxe|edition|version).*$/, '');
  const na = norm(String(artist).split(',')[0]);
  const ok = (a) => !artist || a.artist.split(', ').some((n) => norm(n) === na);
  return list.find((a) => ok(a) && norm(a.title) === norm(title)) || list.find((a) => ok(a) && norm(a.title).startsWith(nt)) || null;
}

/** Interpret und seine Alben bei Tidal, eine Woche im Browser gemerkt. */
export function artistWithAlbums(name) {
  return shared('td:artist:' + norm(name), 7, () => artistWithAlbumsLive(name));
}

async function artistWithAlbumsLive(name) {
  const { ids, inc } = await searchRaw(name, 'artists');
  const n = norm(name);
  const ar = ids('artists').map((id) => inc.get(`artists:${id}`)).find((x) => norm(x?.attributes?.name) === n);
  let albums = [];
  if (ar) {
    const r = await callAll(`/artists/${ar.id}/relationships/albums`, {}, 200);
    albums = await albumsById(r.data.map((x) => x.id));
  }
  return { ar: ar ? { id: ar.id, name: ar.attributes.name } : null, albums, at: Date.now() };
}

/** Ein Album mit Titelliste. */
export async function album(id) {
  const [a] = await albumsById([id]);
  if (!a) throw new Error('Dieses Album gibt es bei Tidal nicht (mehr).');
  const r = await callAll(`/albums/${id}/relationships/items`, { include: 'items' }, 400);
  const inc = index(r.included);
  a.tracks = r.data.map((x, i) => {
    const t = inc.get(`${x.type}:${x.id}`)?.attributes || {};
    return { id: x.id, n: x.meta?.trackNumber || i + 1, disc: x.meta?.volumeNumber || 1, title: (t.title || '') + (t.version ? ` (${t.version})` : ''), duration: seconds(t.duration) };
  });
  return a;
}

/** Deine Playlists bei Tidal (eigene und gemerkte). */
export async function playlists() {
  let r;
  try {
    r = await callAll('/userCollectionPlaylists/me/relationships/items', { include: 'items' }, 500);
  } catch (e) {
    if (e.status !== 404 && e.status !== 400) throw e;
    r = await callAll('/playlists', { 'filter[owners.id]': token?.user || 'me' }, 500);
    r.included = r.data;
  }
  const inc = index(r.included);
  const list = r.data.map((x) => inc.get(`playlists:${x.id}`) || x).filter((x) => x.attributes);
  return list.map((p) => ({ id: p.id, name: p.attributes.name, count: p.attributes.numberOfItems ?? null, description: p.attributes.description || '', url: shareLink(p.attributes, 'playlist', p.id) }));
}

/** Eine Playlist mit Titeln (Titel, Interpret, Album). */
export async function playlist(id) {
  const [p, r] = await Promise.all([call(`/playlists/${id}`, { include: 'coverArt' }), callAll(`/playlists/${id}/relationships/items`, { include: 'items' }, 500)]);
  const pinc = index(p.included);
  const at = p.data?.attributes || {};
  const inc = index(r.included);
  const trackIds = r.data.filter((x) => x.type === 'tracks').map((x) => x.id);
  const extra = new Map();
  for (let i = 0; i < trackIds.length; i += 20) {
    const d = await call('/tracks', { 'filter[id]': trackIds.slice(i, i + 20).join(','), include: 'artists,albums' }).catch(() => null);
    if (!d) continue;
    const ti = index(d.included);
    for (const t of d.data || []) {
      extra.set(t.id, {
        artist: rel(t, 'artists').map((x) => ti.get(`artists:${x.id}`)?.attributes?.name).filter(Boolean).join(', '),
        album: rel(t, 'albums').map((x) => ti.get(`albums:${x.id}`)?.attributes?.title).filter(Boolean)[0] || '',
        albumId: rel(t, 'albums')[0]?.id || null,
      });
    }
  }
  const tracks = r.data.filter((x) => x.type === 'tracks').map((x) => {
    const t = inc.get(`tracks:${x.id}`)?.attributes || {};
    return { id: x.id, title: t.title || '', duration: seconds(t.duration), ...(extra.get(x.id) || {}) };
  });
  const art = rel(p.data, 'coverArt').map((x) => pinc.get(`artworks:${x.id}`))[0];
  return { id, name: at.name || 'Playlist', description: at.description || '', image: pickImage(art, 640), url: shareLink(at, 'playlist', id), tracks };
}

/** Abspielen in Tidal selbst (ganze Lieder): Webplayer bzw. auf dem iPhone die Tidal-App, und die Mac-App. */
export const listenUrl = (kind, id) => `https://listen.tidal.com/${kind}/${encodeURIComponent(id)}`;
export const appUrl = (kind, id) => `tidal://${kind}/${encodeURIComponent(id)}`;
