// BulldogBeats – Oberfläche
import { api, badges, collator, coverColor, coverHtml, coverSrc, esc, hexRgb, tintOf, fmtDuration, fmtTime, initials, colorsFor, setVersion, shared, sortName, store } from './lib.js';
import { Player, IOS, soundSupported } from './player.js';
import * as spotify from './spotify.js';
import * as tidal from './tidal.js';
import * as importer from './importer.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const content = $('#content');
const player = new Player($('#audio'));
const VA = 'Verschiedene Interpreten';
const CHUNK = 270;
const mobile = () => matchMedia('(max-width: 820px)').matches;
const nf = new Intl.NumberFormat('de-DE');

const lib = { local: [], albums: [], byId: new Map(), byKey: new Map(), version: null };
const prefs = { sort: store.get('sort', 'artist'), filter: store.get('filter', 'Alle'), source: store.get('source', {}), cols: store.get('cols', 11), tags: store.get('tagFilter', 'alle'), marks: store.get('tagMarks', true) };
const COLS_MIN = 10, COLS_MAX = 20;
/** Cover pro Reihe in der Übersicht (Mac): setzt die CSS-Variable und die Füllung des Schiebereglers. */
function applyCols(n, input) {
  n = Math.min(COLS_MAX, Math.max(COLS_MIN, Math.round(Number(n) || 11)));
  content.style.setProperty('--cols', n);
  if (input) {
    input.style.setProperty('--p', `${((n - COLS_MIN) / (COLS_MAX - COLS_MIN)) * 100}%`);
    const out = input.parentElement.querySelector('output');
    if (out) out.textContent = n;
  }
  return n;
}
const memory = new Map(); // Scrollposition und geladene Menge je Ansicht
let current = { key: '', view: '' };

// ---------------------------------------------------------------- Meldungen und Auswahlfenster

let toastTimer;
function toast(msg, ms = 6000) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; el.setAttribute('role', 'status'); document.body.append(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function closeSheet() { $('.sheet-back')?.remove(); }
function sheet(title, html, bind) {
  closeSheet();
  const back = document.createElement('div');
  back.className = 'sheet-back';
  back.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="row" style="justify-content:space-between"><h3>${esc(title)}</h3>
    <button class="icon-btn" data-close-sheet aria-label="Schließen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div class="sheet-body">${html}</div></div>`;
  back.addEventListener('click', (e) => { if (e.target === back || e.target.closest('[data-close-sheet]')) closeSheet(); });
  document.body.append(back);
  bind?.(back);
  return back;
}

// ---------------------------------------------------------------- Bibliothek (Server + Spotify)

/** Album-Arten: eigene Ansichten für Solo-Alben, Sampler und Soundtracks. */
const KIND_VIEWS = { solo: 'solo', sampler: 'sampler', soundtracks: 'soundtrack' };
const KIND_TITLE = { solo: 'Solo-Alben', sampler: 'Sampler', soundtracks: 'Soundtracks' };
const KIND_LABEL = { solo: 'Album', sampler: 'Sampler', soundtrack: 'Soundtrack', single: 'Einzeltitel' };
const LIB_VIEWS = ['alben', 'interpreten', 'jahre', 'kat', ...Object.keys(KIND_VIEWS)];
const ALBUM_VIEWS = ['alben', 'kat', ...Object.keys(KIND_VIEWS)];
/** Mehrfachauswahl in der Albenübersicht: ausgewählte Album-IDs (null = aus) und Filtertext. */
let pick = null, pickQuery = '';
const PARENT_VIEW = { solo: 'solo', sampler: 'sampler', soundtrack: 'soundtracks' };
let cats = [], catOf = {};
const catById = (id) => cats.find((c) => String(c.id) === String(id));
async function loadCats() {
  const d = await api.categories().catch(() => null);
  if (!d) return;
  cats = d.cats; catOf = d.albums;
  renderNavCats();
}
/** Eigene Unterkategorien in der Seitenleiste unter Solo-Alben, Sampler, Soundtracks. */
/** Eingeklappte Gruppen in der Seitenleiste (z. B. die Unterkategorien unter „Sampler“), gemerkt im Browser. */
let navFolded = new Set(store.get('navFolded', []));

function renderNavCats() {
  $$('.nav-link.cat').forEach((a) => a.remove());
  $$('.nav-fold').forEach((x) => x.remove());
  const r = parseHash();
  const activeCat = r.view === 'kat' ? catById(r.arg) : null;
  for (const [kind, view] of Object.entries(PARENT_VIEW)) {
    const head = $(`.nav-link[data-nav="${view}"]`);
    if (!head) continue;
    const subs = cats.filter((x) => x.parent === kind);
    head.classList.toggle('has-subs', subs.length > 0);
    if (!subs.length) continue;
    // Gruppe mit der gerade geöffneten Kategorie bleibt sichtbar
    const folded = navFolded.has(kind) && activeCat?.parent !== kind;
    const t = document.createElement('span');
    t.className = 'nav-fold'; t.setAttribute('role', 'button'); t.tabIndex = 0;
    t.setAttribute('aria-expanded', String(!folded));
    t.setAttribute('aria-label', `${folded ? 'Unterkategorien zeigen' : 'Unterkategorien einklappen'}: ${head.textContent.trim()}`);
    t.title = folded ? 'Unterkategorien zeigen' : 'Unterkategorien einklappen';
    t.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
    const toggle = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (navFolded.has(kind)) navFolded.delete(kind); else navFolded.add(kind);
      store.set('navFolded', [...navFolded]);
      renderNavCats();
      $(`.nav-link[data-nav="${view}"] .nav-fold`)?.focus();
    };
    t.addEventListener('click', toggle);
    t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') toggle(e); });
    head.append(t);
    if (folded) continue;
    let after = head;
    for (const c of subs) {
      const a = document.createElement('a');
      a.className = 'nav-link sub cat'; a.href = `#/kat/${c.id}`; a.dataset.nav = `kat:${c.id}`; a.textContent = c.name;
      after.after(a); after = a;
    }
  }
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.nav === (r.view === 'kat' ? `kat:${r.arg}` : r.view)));
}
const SOUNDTRACK = /soundtrack|filmmusik|\bo\.?s\.?t\b|original (motion picture|score|film|cast|tv|television)|music from (and inspired by )?(the )?(motion picture|film|movie|series|tv)|\bscore\b|musical/i;
let kindOver = {}, kindsLoaded = false;
const spKind = (a) => (SOUNDTRACK.test(a.title) ? 'soundtrack' : a.compilation || isVA(a.artist) ? 'sampler' : 'solo');

const isVA = (n) => n === VA || /^(various( artists)?|verschiedene( interpreten)?|va|diverse)$/i.test(String(n).trim());
const keyOf = (a) => (isVA(a.artist) ? 'va|' + spotify.norm(a.title) : spotify.albumKey(a.artist, a.title));

/** Eigene Alben und die in Spotify gespeicherten zusammenführen: dasselbe Album erscheint nur einmal. */
function merge() {
  const out = lib.local.map((a) => ({ ...a }));
  const byKey = new Map(out.map((a) => [keyOf(a), a]));
  for (const s of spotify.isConnected() ? spotify.cachedAlbums() : []) {
    const k = keyOf(s);
    const hit = byKey.get(k);
    if (hit) {
      if (hit.spotify) continue;
      hit.spotify = s.spotify;
      hit.formats = [...hit.formats, 'Spotify'];
      if (!hit.cover) { hit.image = s.image; hit.imageLarge = s.imageLarge; }
    } else {
      const c = { ...s, artists: s.artist, artist: isVA(s.artist) ? VA : s.artist.split(', ')[0] };
      out.push(c);
      byKey.set(k, c);
    }
  }
  for (const a of out) { a.kind = kindOver[a.id] || (a.id.startsWith('sp:') ? spKind(a) : a.kind || 'solo'); a.cat = catOf[a.id] || null; }
  lib.albums = out;
  lib.byId = new Map(out.map((a) => [a.id, a]));
  lib.byKey = byKey;
}

async function loadLibrary() {
  if (!kindsLoaded) { [kindOver] = await Promise.all([api.kinds().catch(() => ({})), loadCats()]); kindsLoaded = true; }
  const d = await api.albums();
  if (d.version === lib.version) return false;
  lib.version = d.version;
  setVersion(d.version);
  lib.local = d.albums;
  merge();
  return true;
}

const formatsInLibrary = () => ['FLAC', 'MP3', 'Spotify'].filter((f) => lib.albums.some((a) => a.formats.includes(f)));

function filtered(kind, cat) {
  const f = formatsInLibrary().includes(prefs.filter) ? prefs.filter : 'Alle';
  const list = f === 'Alle' ? lib.albums : lib.albums.filter((a) => a.formats.includes(f));
  if (cat) return list.filter((a) => String(a.cat) === String(cat));
  // Alben mit eigener Unterkategorie (z. B. Solo Deutsch) stehen nur dort, nicht noch einmal unter der Hauptart
  return kind ? list.filter((a) => a.kind === kind && !catById(a.cat)) : list;
}

const SORTS = {
  artist: { label: 'Interpret', fn: (a, b) => collator.compare(sortName(a.artist), sortName(b.artist)) || (a.year || 0) - (b.year || 0) || collator.compare(a.title, b.title) },
  title: { label: 'Titel', fn: (a, b) => collator.compare(a.title, b.title) },
  year: { label: 'Jahr', fn: (a, b) => (a.year || 9999) - (b.year || 9999) || collator.compare(sortName(a.artist), sortName(b.artist)) },
  added: { label: 'Neu hinzugefügt', fn: (a, b) => (b.added || 0) - (a.added || 0) },
};

/** Tag-Status eines Albums: fertig (im Tag-Editor gespeichert oder von Hand markiert), Lücken (Angaben fehlen) oder offen. */
const GAP_LABEL = { cover: 'Cover', year: 'Jahr', genre: 'Genre', track: 'Titelnummern', artist: 'Interpret' };
const gapText = (a) => (a.gaps || []).map((g) => GAP_LABEL[g] || g).join(', ');
const tagState = (a) => (!isLocal(a) ? null : a.tagged ? 'done' : a.gaps?.length ? 'gaps' : 'open');
const fmtDay = (t) => new Date(t * 1000).toLocaleDateString('de-DE');
const TAG_FILTERS = {
  alle: { label: 'Alle', fn: () => true },
  offen: { label: 'Noch nicht fertig', fn: (a) => ['open', 'gaps'].includes(tagState(a)) },
  luecken: { label: 'Mit Lücken', fn: (a) => tagState(a) === 'gaps' },
  fertig: { label: 'Fertig getaggt', fn: (a) => tagState(a) === 'done' },
};
function tagMark(a) {
  if (!prefs.marks) return '';
  const st = tagState(a);
  if (st === 'done') return `<span class="tagmark done" title="Fertig getaggt (${fmtDay(a.tagged)})${a.gaps?.length ? ` – fehlt noch: ${esc(gapText(a))}` : ''}" aria-label="Fertig getaggt"></span>`;
  // Kein Ausrufezeichen für noch nicht getaggte Alben (Jürgen 19.12.) – nur das Häkchen bleibt.
  return '';
}

/** Gespeicherte Spotify-Alben im Hintergrund neu holen (höchstens alle 30 Minuten, außer `force`). */
let syncing = null, syncNote = '';
function syncSpotify(force = false) {
  if (!spotify.isConnected() || syncing) return syncing;
  if (!force && Date.now() - spotify.cachedAt() < 30 * 60e3) return null;
  syncing = spotify.savedAlbums((n, total) => { syncNote = `${nf.format(n)} von ${nf.format(total || n)}`; renderSources(); })
    .then(() => { merge(); if (LIB_VIEWS.includes(current.view)) route(); })
    .catch((e) => toast('Spotify-Bibliothek: ' + e.message))
    .finally(() => { syncing = null; syncNote = ''; renderSources(); });
  return syncing;
}

const spAlbums = new Map();
function spAlbum(id) {
  if (!spAlbums.has(id)) spAlbums.set(id, spotify.album(id).catch((e) => { spAlbums.delete(id); throw e; }));
  return spAlbums.get(id);
}

/** Ein eigenes Album, das nicht in der Spotify-Bibliothek gespeichert ist, bei Spotify suchen. */
async function findOnSpotify(a) {
  const q = isVA(a.artist) ? `album:${a.title}` : `album:${a.title} artist:${a.artist}`;
  const res = await spotify.findAlbums(q).catch(() => null);
  const k = keyOf(a);
  const hit = (res?.albums?.items ?? []).filter(Boolean).find((s) => keyOf(spotify.toAlbum(s)) === k);
  return hit ? spotify.toAlbum(hit) : null;
}

// ---------------------------------------------------------------- Router

function parseHash() {
  const h = location.hash.slice(1) || '/alben';
  const [path, qs] = h.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { view: parts[0] || 'alben', arg: parts.slice(1).join('/'), params: new URLSearchParams(qs || ''), key: h };
}

/** Coverfarben: Seite bzw. Player in der Farbe des Covers einfärben (Jürgen 19.12.). */
async function albumTint(album, el, key) {
  const rgb = (await coverColor(coverSrc(album, 300))) || hexRgb(colorsFor(album.id || album.title)[0]);
  if (!rgb || (key && current.key !== key)) return;
  const t = tintOf(rgb);
  el.style.setProperty('--cv', t.cv);
  el.style.setProperty('--cv-ink', t.ink);
  el.style.setProperty('--cv-soft', t.soft);
  el.classList.add('tinted');
}
function clearTint() {
  content.classList.remove('tinted');
  content.style.removeProperty('--cv');
  content.style.removeProperty('--cv-ink');
  content.style.removeProperty('--cv-soft');
}

async function route() {
  if (current.key) memory.set(current.key, { top: content.scrollTop, count: content.dataset.count | 0 });
  closeSheet();
  clearTint();
  const r = parseHash();
  current = { key: r.key, view: r.view, arg: r.arg };
  if (!ALBUM_VIEWS.includes(r.view)) pick = null;
  document.body.classList.toggle('view-player', r.view === 'wiedergabe');
  const top = [...LIB_VIEWS, 'suche', 'playlists', 'offline', 'klang', 'aufraeumen', 'musikordner', 'spotifyordner'];
  $('#back').hidden = top.includes(r.view) || r.view === 'wiedergabe';
  const navKey = ['album', 'interpret', 'tidal'].includes(r.view) ? null : ['playlist', 'tidalliste', 'import'].includes(r.view) ? 'playlists' : r.view === 'kat' ? `kat:${r.arg}` : r.view;
  if (r.view === 'kat' && !$(`.nav-link[data-nav="kat:${r.arg}"]`)) renderNavCats();
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.nav === navKey));
  const tab = { alben: 'alben', kat: 'alben', solo: 'alben', sampler: 'alben', soundtracks: 'alben', interpreten: 'alben', jahre: 'alben', album: 'alben', interpret: 'alben', tidal: 'alben', suche: 'suche', playlists: 'playlists', playlist: 'playlists', tidalliste: 'playlists', import: 'playlists', offline: 'offline', klang: 'offline', aufraeumen: 'offline', musikordner: 'offline', spotifyordner: 'offline' }[r.view];
  $$('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  if (r.view !== 'suche' && document.activeElement !== $('#search')) $('#search').value = '';

  const views = { alben: viewLibrary, kat: viewLibrary, solo: viewLibrary, sampler: viewLibrary, soundtracks: viewLibrary, interpreten: viewLibrary, jahre: viewLibrary, album: viewAlbum, interpret: viewArtist, suche: viewSearch, wiedergabe: viewPlayer, playlists: viewPlaylists, playlist: viewPlaylist, import: viewImport, offline: viewOffline, tidal: viewTidalAlbum, tidalliste: viewTidalPlaylist, tags: viewTags, klang: viewSound, aufraeumen: viewCleanup, musikordner: viewFolders, spotifyordner: viewSpotifyFolder };
  const mem = memory.get(r.key);
  try {
    await (views[r.view] || viewLibrary)(r, mem);
  } catch (e) {
    console.error(e);
    if (current.key !== r.key) return;
    content.innerHTML = `<div class="empty"><strong>Das hat nicht geklappt.</strong><br>${esc(e.message)}</div>`;
  }
  if (current.key === r.key) content.scrollTop = mem ? mem.top : 0;
}

// ---------------------------------------------------------------- Übersicht (Alben, Interpreten, Jahre)

let tagCounts = {};
function libraryHeader(view, arg) {
  const tabs = [['alben', 'Alben'], ['interpreten', 'Interpreten'], ['jahre', 'Jahre']];
  const albumView = ALBUM_VIEWS.includes(view);
  const cat = view === 'kat' ? catById(arg) : null;
  const parentView = cat ? PARENT_VIEW[cat.parent] : view;
  const kindChips = albumView ? `<div class="chips"><span class="label">Art:</span>${[['alben', 'Alle'], ...Object.entries(KIND_TITLE)].map(([k, l]) => `<button class="chip" data-go="#/${k}" aria-pressed="${parentView === k}">${l}</button>`).join('')}</div>` : '';
  const subs = KIND_VIEWS[parentView] ? cats.filter((c) => c.parent === KIND_VIEWS[parentView]) : [];
  const manage = albumView && cats.length ? '<button class="chip cat-manage" data-manage-cats title="Kategorien umbenennen oder löschen">Kategorien verwalten …</button>' : '';
  const catChips = subs.length ? `<div class="chips"><span class="label">Kategorie:</span><button class="chip" data-go="#/${parentView}" aria-pressed="${!cat}">Ohne Unterkategorie</button>${subs.map((c) => `<button class="chip" data-go="#/kat/${c.id}" aria-pressed="${cat?.id === c.id}">${esc(c.name)}</button>`).join('')}${manage}</div>`
    : manage ? `<div class="chips">${manage}</div>` : '';
  const catTools = cat ? `<div class="row cat-tools" style="gap:10px"><button class="btn" data-cat-rename>Umbenennen</button><button class="btn danger" data-cat-delete>Kategorie „${esc(cat.name)}“ löschen</button></div>` : '';
  const sortChips = albumView ? `<div class="chips"><span class="label">Sortieren:</span>${Object.entries(SORTS).map(([k, s]) => `<button class="chip" data-sort="${k}" aria-pressed="${prefs.sort === k}">${s.label}</button>`).join('')}</div>` : '';
  const fs = formatsInLibrary();
  const active = fs.includes(prefs.filter) ? prefs.filter : 'Alle';
  const filters = fs.length > 1 ? `<div class="chips"><span class="label">Quelle:</span>${['Alle', ...fs].map((f) => `<button class="chip" data-filter="${f}" aria-pressed="${active === f}">${f}</button>`).join('')}</div>` : '';
  const hasLocal = albumView && lib.local.length;
  const tagChips = hasLocal ? `<div class="chips"><span class="label">Tags:</span>${Object.entries(TAG_FILTERS).map(([k, f]) => `<button class="chip" data-tagf="${k}" aria-pressed="${prefs.tags === k}">${f.label}${k === 'alle' ? '' : ` <span class="chip-n">${nf.format(tagCounts[k] || 0)}</span>`}</button>`).join('')}<button class="chip" data-marks aria-pressed="${prefs.marks}" title="Häkchen und Ausrufezeichen an den Covern zeigen">Markierungen</button></div>` : '';
  return `<div class="stack" style="gap:16px;margin-bottom:24px">
    <div class="row" style="gap:24px;align-items:flex-end">
      <h1 class="page">${mobile() ? 'Bibliothek' : cat ? esc(cat.name) : KIND_TITLE[view] || tabs.find((t) => t[0] === view)?.[1] || 'Alben'}</h1>
      <div class="seg" role="group" aria-label="Ansicht">${tabs.map(([k, l]) => `<button data-go="#/${k}" aria-pressed="${view === k || (k === 'alben' && albumView)}">${l}</button>`).join('')}</div>
    </div>
    ${kindChips}${catChips}${catTools}${tagChips}
    <div class="row" style="gap:18px">${sortChips}${filters}${albumView ? `<button class="chip pick-toggle" data-pick aria-pressed="${!!pick}">${pick ? 'Mehrfachauswahl beenden' : 'Mehrere Alben bearbeiten'}</button>` : ''}${mobile() ? '' : `<label class="cols-slider" title="Wie viele Cover nebeneinander stehen">
      <span class="label">Pro Reihe:</span><input type="range" min="${COLS_MIN}" max="${COLS_MAX}" step="1" value="${prefs.cols}" data-cols aria-label="Cover pro Reihe"><output>${prefs.cols}</output></label>`}</div>
  </div>`;
}

function bindHeader() {
  $$('[data-go]', content).forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.go; }));
  $$('[data-sort]', content).forEach((b) => b.addEventListener('click', () => { prefs.sort = b.dataset.sort; store.set('sort', prefs.sort); memory.delete(current.key); route(); }));
  $$('[data-filter]', content).forEach((b) => b.addEventListener('click', () => { prefs.filter = b.dataset.filter; store.set('filter', prefs.filter); memory.clear(); route(); }));
  $$('[data-tagf]', content).forEach((b) => b.addEventListener('click', () => { prefs.tags = b.dataset.tagf; store.set('tagFilter', prefs.tags); memory.delete(current.key); route(); }));
  content.querySelector('[data-marks]')?.addEventListener('click', () => { prefs.marks = !prefs.marks; store.set('tagMarks', prefs.marks); memory.delete(current.key); route(); });
  content.querySelector('[data-pick]')?.addEventListener('click', () => { pick = pick ? null : new Set(); pickQuery = ''; memory.delete(current.key); route(); });
  content.querySelector('[data-manage-cats]')?.addEventListener('click', () => manageCatsDialog());
  const cur = current.view === 'kat' ? catById(current.arg) : null;
  if (cur) {
    content.querySelector('[data-cat-delete]')?.addEventListener('click', () => deleteCatAsk(cur));
    content.querySelector('[data-cat-rename]')?.addEventListener('click', () => manageCatsDialog(cur.id));
  }
  const cols = content.querySelector('[data-cols]');
  if (cols) {
    applyCols(prefs.cols, cols);
    cols.addEventListener('input', () => { prefs.cols = applyCols(cols.value, cols); });
    cols.addEventListener('change', () => store.set('cols', prefs.cols));
  }
}

/** Titel, die gerade in einer Liste stehen (für das Titel-Menü „+“). */
const rowTracks = new Map();
const remember = (t) => rowTracks.set(String(t.id), t);
const menuBtn = (id) => `<span class="tmenu" role="button" tabindex="0" data-tmenu="${esc(id)}" aria-label="Zur Playlist oder Warteschlange" title="Zur Playlist oder Warteschlange">+</span>`;

/** Spotify-Adresse eines Titels; eigene Dateien werden bei Spotify gesucht. */
async function spotifyUriFor(t) {
  if (t.uri) return t.uri;
  const artist = String(t.artist || '').split(', ')[0];
  const res = await spotify.search(`track:${t.title} artist:${artist}`, 'track', 10).catch(() => null);
  const items = (res?.tracks?.items ?? []).filter(Boolean);
  const nt = spotify.norm(t.title), na = spotify.norm(artist);
  const byArtist = items.filter((x) => (x.artists ?? []).some((a) => spotify.norm(a.name) === na));
  const hit = byArtist.find((x) => spotify.norm(x.name) === nt) || byArtist.find((x) => spotify.norm(x.name).startsWith(nt));
  return hit?.uri || null;
}

/** Spotify-Ordner: welche eigenen Titel schon als Kopie für die Spotify-App bereitliegen. */
const sq = { enabled: false, ids: new Set() };
async function loadSq() {
  try { const d = await api.sqIds(); sq.enabled = d.enabled; sq.ids = new Set(d.ids); } catch { /* älterer Server */ }
}
async function sqCopy(t) {
  const d = await api.sqCopy(t.id);
  sq.ids.add(+t.id);
  return d;
}

function trackMenu(t) {
  const canPl = spotify.isConnected();
  const own = isOwnTrack(t);
  sheet(t.title, `
    ${own ? `<button class="sheet-item" data-m="own"${canPl ? '' : ' disabled'}><b>Zur Playlist …</b><span class="muted">${canPl ? `Deine ${esc(t.format || 'eigene')}-Datei, spielt in BulldogBeats` : 'Dafür mit Spotify verbinden'}</span></button>` : ''}
    <button class="sheet-item" data-m="playlist"${canPl ? '' : ' disabled'}><b>${own ? 'Spotify-Fassung zur Playlist …' : 'Zur Playlist …'}</b>${canPl ? (own ? '<span class="muted">Sucht den Titel bei Spotify, dann auch in der Spotify-App</span>' : '') : '<span class="muted">Dafür mit Spotify verbinden</span>'}</button>
    ${own && sq.enabled ? (sq.ids.has(+t.id)
      ? `<button class="sheet-item" data-m="sq-del"><b>Aus dem Spotify-Ordner nehmen</b><span class="muted">Löscht nur die Kopie, deine Datei bleibt</span></button>`
      : `<button class="sheet-item" data-m="sq"><b>Für die Spotify-App bereitstellen</b><span class="muted">Kopie in den Spotify-Ordner, dann unter „Lokale Dateien“ in Spotify</span></button>`) : ''}
    <button class="sheet-item" data-m="next"><b>Als Nächstes spielen</b></button>
    <button class="sheet-item" data-m="queue"><b>Zur Warteschlange</b></button>`, (el) => {
    el.querySelector('[data-m=sq]')?.addEventListener('click', async (e) => {
      e.currentTarget.querySelector('b').textContent = 'Wird kopiert …';
      try { await sqCopy(t); closeSheet(); toast(`„${t.title}“ liegt jetzt im Spotify-Ordner. In der Spotify-App am Mac unter „Lokale Dateien“.`); } catch (err) { closeSheet(); toast('Kopieren hat nicht geklappt: ' + err.message); }
    });
    el.querySelector('[data-m=sq-del]')?.addEventListener('click', async () => {
      closeSheet();
      try { await api.sqRemove({ track: t.id }); sq.ids.delete(+t.id); toast(`Kopie von „${t.title}“ ist aus dem Spotify-Ordner entfernt.`); } catch (err) { toast('Entfernen: ' + err.message); }
    });
    el.querySelector('[data-m=next]').onclick = () => { closeSheet(); player.enqueue([t], true); toast(`„${t.title}“ kommt als Nächstes.`); };
    el.querySelector('[data-m=queue]').onclick = () => { closeSheet(); player.enqueue([t], false); toast(`„${t.title}“ steht in der Warteschlange.`); };
    const ownBtn = el.querySelector('[data-m=own]');
    if (ownBtn) ownBtn.onclick = () => addLocalToPlaylistDialog(t);
    el.querySelector('[data-m=playlist]').onclick = async (e) => {
      e.currentTarget.querySelector('b').textContent = 'Suche bei Spotify …';
      const uri = await spotifyUriFor(t);
      if (!uri) { closeSheet(); toast(`„${t.title}“ gibt es bei Spotify nicht, deshalb kann es nicht in eine Spotify-Playlist.`); return; }
      addToPlaylistDialog([uri], t.title);
    };
  });
}

function kindDialog(a, done) {
  const curKind = kindOver[a.id] || '';
  const curCat = catOf[a.id] ? String(catOf[a.id]) : '';
  const main = [['solo', 'Solo-Album', 'Ein Album eines Interpreten'], ['sampler', 'Sampler', 'Zusammenstellung verschiedener Interpreten'],
    ['soundtrack', 'Soundtrack', 'Musik aus Film, Serie oder Musical']];
  const html = main.map(([k, l, d]) => `<button class="sheet-item" data-k="${k}"><b>${l}${k === curKind && !curCat ? ' ✓' : ''}</b><span class="muted">${d}</span></button>
      ${cats.filter((c) => c.parent === k).map((c) => `<button class="sheet-item sub" data-cat="${c.id}"><b>${esc(c.name)}${String(c.id) === curCat ? ' ✓' : ''}</b></button>`).join('')}`).join('')
    + `<button class="sheet-item" data-k=""><b>Automatisch erkennen${!curKind ? ' ✓' : ''}</b><span class="muted">${curKind ? 'Eigene Einordnung entfernen, ' : ''}BulldogBeats entscheidet selbst</span></button>
      <button class="sheet-item" data-new-cat><b>Neue Kategorie anlegen …</b><span class="muted">z. B. eine eigene Reihe unter Sampler</span></button>
      ${cats.length ? '<button class="sheet-item" data-manage-cats><b>Kategorien umbenennen oder löschen …</b></button>' : ''}`;
  const inCat = catById(curCat);
  const removeItem = inCat ? `<button class="sheet-item danger-item" data-uncat><b>Aus „${esc(inCat.name)}“ entfernen</b><span class="muted">Das Album bleibt unter ${KIND_TITLE[PARENT_VIEW[inCat.parent]]}, nur ohne Unterkategorie</span></button>` : '';
  const finish = async (label) => {
    memory.clear();
    merge();
    done();
    toast(`„${a.title}“ steht jetzt unter ${label}.`);
  };
  sheet('Art des Albums', removeItem + html, (el) => {
    el.querySelector('[data-uncat]')?.addEventListener('click', async () => {
      closeSheet();
      try { await api.setCategory(a.id, null); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); return; }
      delete catOf[a.id];
      memory.clear(); merge(); done();
      toast(`„${a.title}“ ist nicht mehr in „${inCat.name}“.`);
    });
    $$('[data-k]', el).forEach((b) => b.addEventListener('click', async () => {
      closeSheet();
      try { await api.setKind(a.id, b.dataset.k); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); return; }
      if (b.dataset.k) kindOver[a.id] = b.dataset.k; else delete kindOver[a.id];
      delete catOf[a.id];
      if (!b.dataset.k) { const d = await api.album(a.id).catch(() => null); if (d) { const x = lib.local.find((y) => y.id === a.id); if (x) x.kind = d.kind; } }
      merge();
      finish({ solo: 'Solo-Alben', sampler: 'Sampler', soundtrack: 'Soundtracks' }[lib.byId.get(a.id)?.kind] || 'Alben');
    }));
    $$('[data-cat]', el).forEach((b) => b.addEventListener('click', async () => {
      closeSheet();
      const c = catById(b.dataset.cat);
      try { await api.setCategory(a.id, c.id); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); return; }
      catOf[a.id] = c.id; kindOver[a.id] = c.parent;
      finish(`„${c.name}“`);
    }));
    el.querySelector('[data-new-cat]').onclick = () => newCatDialog(a, done);
    el.querySelector('[data-manage-cats]')?.addEventListener('click', () => manageCatsDialog());
  });
}

function newCatDialog(a, done) {
  sheet('Neue Kategorie', `<div class="stack cat-form" style="gap:12px">
      <label class="stack" style="gap:4px"><span class="muted" style="font-size:12.5px;font-weight:600">Name</span><input id="cat-name" placeholder="z. B. Kuschelrock" autocomplete="off"></label>
      <div class="stack" style="gap:4px"><span class="muted" style="font-size:12.5px;font-weight:600">Gehört zu</span>
        <div class="seg" role="group">${[['solo', 'Solo-Alben'], ['sampler', 'Sampler'], ['soundtrack', 'Soundtracks']].map(([k, l]) => `<button data-par="${k}" aria-pressed="${k === (lib.byId.get(a?.id)?.kind || 'sampler')}">${l}</button>`).join('')}</div></div>
      <button class="btn primary" data-save>${a ? 'Anlegen und dieses Album zuordnen' : 'Anlegen'}</button>
    </div>`, (el) => {
    const inp = el.querySelector('#cat-name');
    inp.focus();
    $$('[data-par]', el).forEach((b) => { b.onclick = () => $$('[data-par]', el).forEach((x) => x.setAttribute('aria-pressed', x === b)); });
    const save = async () => {
      const name = inp.value.trim();
      if (!name) return inp.focus();
      const parent = el.querySelector('[data-par][aria-pressed="true"]').dataset.par;
      try {
        const c = await api.addCategory(name, parent);
        cats.push(c);
        if (a) { await api.setCategory(a.id, c.id); catOf[a.id] = c.id; kindOver[a.id] = parent; }
        renderNavCats();
        closeSheet(); memory.clear(); merge(); done?.();
        toast(a ? `Kategorie „${name}“ angelegt, „${a.title}“ steht jetzt dort.` : `Kategorie „${name}“ angelegt.`);
      } catch (e) { toast('Das hat nicht geklappt: ' + e.message); }
    };
    el.querySelector('[data-save]').onclick = save;
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  });
}

const catCount = (id) => Object.values(catOf).filter((c) => String(c) === String(id)).length;

/** Kategorie löschen, vorher nachfragen. Die Alben bleiben, nur die Unterkategorie verschwindet. */
async function deleteCatAsk(c, after) {
  const n = catCount(c.id);
  const main = KIND_TITLE[PARENT_VIEW[c.parent]];
  const what = n ? `${nf.format(n)} ${n === 1 ? 'Album steht' : 'Alben stehen'} darin. ${n === 1 ? 'Es bleibt erhalten und steht' : 'Sie bleiben erhalten und stehen'} danach wieder nur unter ${main}.` : 'Es steht kein Album darin.';
  if (!confirm(`Kategorie „${c.name}“ löschen?\n\n${what}\nDie Musikdateien werden nicht verändert.`)) return false;
  try { await api.deleteCategory(c.id); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); return false; }
  const id = String(c.id);
  cats = cats.filter((x) => String(x.id) !== id);
  for (const k of Object.keys(catOf)) if (String(catOf[k]) === id) delete catOf[k];
  renderNavCats(); merge(); memory.clear();
  toast(`Kategorie „${c.name}“ gelöscht.`);
  if (current.view === 'kat' && String(current.arg) === id) location.hash = `#/${PARENT_VIEW[c.parent]}`;
  else route();
  after?.();
  return true;
}

function manageCatsDialog(focusId) {
  const order = ['solo', 'sampler', 'soundtrack'];
  const list = [...cats].sort((x, y) => order.indexOf(x.parent) - order.indexOf(y.parent) || x.name.localeCompare(y.name, 'de'));
  const html = (list.length ? list.map((c) => {
    const n = catCount(c.id);
    return `<div class="cat-row" data-id="${c.id}">
      <input value="${esc(c.name)}" aria-label="Name"><span class="muted">${KIND_TITLE[PARENT_VIEW[c.parent]]} · ${nf.format(n)} ${n === 1 ? 'Album' : 'Alben'}</span>
      <button class="link danger" data-del>Löschen</button></div>`;
  }).join('') : '<p class="muted">Es gibt keine eigenen Kategorien.</p>')
    + '<p class="muted" style="font-size:12.5px;margin:10px 0 0">Namen direkt im Feld ändern. Beim Löschen bleiben die Alben erhalten, sie stehen dann wieder nur unter Solo-Alben, Sampler oder Soundtracks. Einzelne Alben nimmst du über die Art auf der Albumseite oder mit „Mehrere Alben bearbeiten“ aus einer Kategorie.</p>'
    + '<button class="btn" data-new style="margin-top:12px">Neue Kategorie anlegen …</button>';
  sheet('Kategorien verwalten', html, (el) => {
    $$('.cat-row', el).forEach((row) => {
      const id = row.dataset.id;
      const inp = row.querySelector('input');
      if (String(focusId) === id) setTimeout(() => { inp.focus(); inp.select(); }, 0);
      inp.addEventListener('change', async () => {
        const name = inp.value.trim();
        if (!name) { inp.value = catById(id).name; return; }
        try { await api.renameCategory(id, name); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); return; }
        catById(id).name = name; renderNavCats(); memory.clear(); toast('Umbenannt.');
        refreshBehindSheet();
      });
      row.querySelector('[data-del]').onclick = () => deleteCatAsk(catById(id), () => manageCatsDialog());
    });
    el.querySelector('[data-new]').onclick = () => newCatDialog(null, () => route());
  });
}

/** Seite hinter einem offenen Fenster neu zeichnen (z. B. neue Kategorienamen in den Chips). */
function refreshBehindSheet() {
  if (current.view === 'kat' || ALBUM_VIEWS.includes(current.view)) {
    const back = $('.sheet-back');
    back?.remove();
    route();
    if (back) document.body.append(back);
  }
}

// ---------------------------------------------------------------- Mehrere Alben auf einmal bearbeiten

const pickWords = (q) => q.toLocaleLowerCase('de').split(/\s+/).filter(Boolean);
const pickMatch = (a, words) => { const s = `${a.title} ${a.artist} ${a.artists || ''}`.toLocaleLowerCase('de'); return words.every((w) => s.includes(w)); };
const isLocal = (a) => a && (a.formats.includes('FLAC') || a.formats.includes('MP3')) && !String(a.id).startsWith('sp:');

/** Raster mit Auswahlleiste: Filtern (z. B. „Bravo Hits“), alle Treffer auswählen, dann Art/Kategorie oder Tags für alle setzen. */
function pickGrid(grid, sorted) {
  grid.classList.add('picking');
  grid.insertAdjacentHTML('beforebegin', `<div class="pickbar" id="pickbar">
    <div class="pick-row">
      <input id="pick-q" type="search" placeholder="Alben filtern, z. B. Bravo Hits" value="${esc(pickQuery)}" autocomplete="off" aria-label="Alben filtern">
      <button class="btn" data-pick-all></button>
      <button class="link" data-pick-none>Auswahl aufheben</button>
    </div>
    <div class="pick-row">
      <span class="pick-n"></span>
      <button class="btn" data-pick-kind>Art oder Kategorie …</button>
      <button class="btn" data-pick-tags>Album-Interpret und Tags …</button>
      <button class="btn" data-pick-tagged>Tag-Status …</button>
      <button class="btn primary" data-pick-done>Fertig</button>
    </div>
    <span class="muted pick-hint">Cover anklicken zum Auswählen${mobile() ? '' : ', mit gedrückter Umschalttaste einen ganzen Bereich'}.</span>
  </div>`);
  const bar = $('#pickbar');
  let shown = [], io = null, last = null;
  const update = () => {
    const visible = shown.filter((a) => pick.has(a.id)).length;
    bar.querySelector('[data-pick-all]').textContent = visible === shown.length && shown.length ? `Alle ${nf.format(shown.length)} abwählen` : `Alle ${nf.format(shown.length)} auswählen`;
    bar.querySelector('[data-pick-all]').disabled = !shown.length;
    bar.querySelector('.pick-n').textContent = `${nf.format(pick.size)} ${pick.size === 1 ? 'Album' : 'Alben'} ausgewählt`;
    bar.querySelector('[data-pick-kind]').disabled = !pick.size;
    bar.querySelector('[data-pick-tags]').disabled = ![...pick].some((id) => isLocal(lib.byId.get(id)));
    bar.querySelector('[data-pick-tagged]').disabled = ![...pick].some((id) => isLocal(lib.byId.get(id)));
    bar.querySelector('[data-pick-none]').hidden = !pick.size;
  };
  const draw = () => {
    io?.disconnect();
    $$('.sentinel', content).forEach((x) => x.remove());
    grid.innerHTML = '';
    const words = pickWords(pickQuery);
    shown = words.length ? sorted.filter((a) => pickMatch(a, words)) : sorted;
    last = null;
    if (shown.length) io = infiniteGrid(grid, shown, (a) => albumTile(a), 0);
    else grid.innerHTML = '<p class="muted">Kein Album passt zu diesem Filter.</p>';
    update();
  };
  const sync = () => $$('.tile[data-aid]', grid).forEach((t) => t.classList.toggle('picked', pick.has(t.dataset.aid)));
  let timer;
  bar.querySelector('#pick-q').addEventListener('input', (e) => { clearTimeout(timer); timer = setTimeout(() => { pickQuery = e.target.value; draw(); }, 200); });
  bar.querySelector('[data-pick-all]').onclick = () => {
    const all = shown.every((a) => pick.has(a.id));
    shown.forEach((a) => (all ? pick.delete(a.id) : pick.add(a.id)));
    sync(); update();
  };
  bar.querySelector('[data-pick-none]').onclick = () => { pick.clear(); sync(); update(); };
  bar.querySelector('[data-pick-done]').onclick = () => { pick = null; pickQuery = ''; route(); };
  bar.querySelector('[data-pick-kind]').onclick = () => bulkKindDialog([...pick]);
  bar.querySelector('[data-pick-tags]').onclick = () => bulkTagsDialog([...pick]);
  bar.querySelector('[data-pick-tagged]').onclick = () => bulkTaggedDialog([...pick]);
  grid.addEventListener('click', (e) => {
    const t = e.target.closest('.tile[data-aid]');
    if (!t || !pick) return;
    e.preventDefault();
    const id = t.dataset.aid;
    const on = !pick.has(id);
    const i = shown.findIndex((a) => a.id === id);
    if (e.shiftKey && last !== null && i >= 0) {
      const [from, to] = [Math.min(last, i), Math.max(last, i)];
      shown.slice(from, to + 1).forEach((a) => (on ? pick.add(a.id) : pick.delete(a.id)));
      sync();
    } else {
      if (on) pick.add(id); else pick.delete(id);
      t.classList.toggle('picked', on);
    }
    last = i >= 0 ? i : last;
    update();
  });
  draw();
}

/** Arbeitet eine Liste mit wenigen gleichzeitigen Anfragen ab; gibt die Fehlermeldungen zurück. */
async function eachLimited(items, n, fn, progress) {
  let next = 0, done = 0;
  const errors = [];
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const x = items[next++];
      try { await fn(x); } catch (e) { errors.push(`${lib.byId.get(x)?.title || x}: ${e.message}`); }
      progress?.(++done);
    }
  }));
  return errors;
}

async function afterBulk() {
  const [k] = await Promise.all([api.kinds().catch(() => null), loadCats()]);
  if (k) kindOver = k;
  lib.version = null;
  await loadLibrary().catch(() => {});
  merge();
  memory.clear();
}

function bulkKindDialog(ids) {
  const n = ids.length;
  const main = [['solo', 'Solo-Album', 'Ein Album eines Interpreten'], ['sampler', 'Sampler', 'Zusammenstellung verschiedener Interpreten'],
    ['soundtrack', 'Soundtrack', 'Musik aus Film, Serie oder Musical']];
  const html = `<p class="muted" style="margin:0 0 8px;font-size:13px">Gilt für ${nf.format(n)} ${n === 1 ? 'Album' : 'Alben'}. Das ändert nur BulldogBeats, nicht die Musikdateien.</p>`
    + main.map(([k, l, d]) => `<button class="sheet-item" data-k="${k}"><b>${l}</b><span class="muted">${d}</span></button>
      ${cats.filter((c) => c.parent === k).map((c) => `<button class="sheet-item sub" data-cat="${c.id}"><b>${esc(c.name)}</b></button>`).join('')}`).join('')
    + `<button class="sheet-item" data-k=""><b>Automatisch erkennen</b><span class="muted">Eigene Art und Kategorie entfernen, BulldogBeats entscheidet selbst</span></button>
      <button class="sheet-item" data-new-cat><b>Neue Kategorie anlegen …</b><span class="muted">z. B. eine eigene Reihe unter Sampler</span></button>`;
  const inCats = ids.filter((id) => catOf[id]);
  const uncat = inCats.length ? `<button class="sheet-item danger-item" data-uncat><b>Aus der Unterkategorie entfernen</b><span class="muted">${nf.format(inCats.length)} der ausgewählten Alben ${inCats.length === 1 ? 'steht' : 'stehen'} in einer Unterkategorie. Die Art (z. B. Sampler) bleibt.</span></button>` : '';
  const run = async (label, fn) => {
    closeSheet();
    toast(`${label}: 0 von ${nf.format(n)} …`);
    const errors = await eachLimited(ids, 4, fn, (d) => { if (d % 10 === 0 || d === n) toast(`${label}: ${nf.format(d)} von ${nf.format(n)} …`); });
    await afterBulk();
    route();
    toast(errors.length ? `${nf.format(n - errors.length)} Alben geändert, ${errors.length} nicht: ${errors[0]}`
      : label === 'Automatisch' ? `${nf.format(n)} ${n === 1 ? 'Album wird' : 'Alben werden'} wieder automatisch eingeordnet.`
        : `${nf.format(n)} ${n === 1 ? 'Album steht' : 'Alben stehen'} jetzt unter ${label}.`);
  };
  sheet('Art oder Kategorie für die Auswahl', html.replace('</p>', '</p>' + uncat), (el) => {
    el.querySelector('[data-uncat]')?.addEventListener('click', async () => {
      closeSheet();
      const errors = await eachLimited(inCats, 4, (id) => api.setCategory(id, null));
      await afterBulk();
      route();
      toast(errors.length ? `${nf.format(inCats.length - errors.length)} Alben aus der Unterkategorie genommen, ${errors.length} nicht: ${errors[0]}`
        : `${nf.format(inCats.length)} ${inCats.length === 1 ? 'Album ist' : 'Alben sind'} jetzt ohne Unterkategorie.`);
    });
    $$('[data-k]', el).forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.k;
      run(k ? KIND_TITLE[PARENT_VIEW[k]] : 'Automatisch', (id) => api.setKind(id, k));
    }));
    $$('[data-cat]', el).forEach((b) => b.addEventListener('click', () => {
      const c = catById(b.dataset.cat);
      run(`„${c.name}“`, (id) => api.setCategory(id, c.id));
    }));
    el.querySelector('[data-new-cat]').onclick = () => newCatBulk(ids, run);
  });
}

function newCatBulk(ids, run) {
  sheet('Neue Kategorie', `<div class="stack cat-form" style="gap:12px">
      <label class="stack" style="gap:4px"><span class="muted" style="font-size:12.5px;font-weight:600">Name</span><input id="cat-name" placeholder="z. B. Kuschelrock" autocomplete="off"></label>
      <div class="stack" style="gap:4px"><span class="muted" style="font-size:12.5px;font-weight:600">Gehört zu</span>
        <div class="seg" role="group">${[['solo', 'Solo-Alben'], ['sampler', 'Sampler'], ['soundtrack', 'Soundtracks']].map(([k, l]) => `<button data-par="${k}" aria-pressed="${k === 'sampler'}">${l}</button>`).join('')}</div></div>
      <button class="btn primary" data-save>Anlegen und ${nf.format(ids.length)} ${ids.length === 1 ? 'Album' : 'Alben'} zuordnen</button>
    </div>`, (el) => {
    const inp = el.querySelector('#cat-name');
    inp.focus();
    $$('[data-par]', el).forEach((b) => { b.onclick = () => $$('[data-par]', el).forEach((x) => x.setAttribute('aria-pressed', x === b)); });
    const save = async () => {
      const name = inp.value.trim();
      if (!name) return inp.focus();
      const parent = el.querySelector('[data-par][aria-pressed="true"]').dataset.par;
      let c;
      try { c = await api.addCategory(name, parent); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); return; }
      cats.push(c);
      renderNavCats();
      run(`„${name}“`, (id) => api.setCategory(id, c.id));
    };
    el.querySelector('[data-save]').onclick = save;
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  });
}

/** Mehrere Alben auf einmal als fertig getaggt markieren oder wieder auf „noch offen“ setzen (nur App-Datenbank). */
function bulkTaggedDialog(ids) {
  const local = ids.filter((id) => isLocal(lib.byId.get(id)));
  const n = local.length;
  sheet(`Tag-Status für ${nf.format(n)} ${n === 1 ? 'Album' : 'Alben'}`, `<div class="stack" style="gap:12px">
      <button class="btn primary" data-done="1">Als fertig getaggt markieren</button>
      <button class="btn" data-done="0">Markierung entfernen (noch nicht fertig)</button>
      <p class="muted" style="margin:0;font-size:12.5px">Ändert nur die Markierung in BulldogBeats, nicht die Musikdateien.</p>
      <div class="bulk-progress muted" hidden></div>
    </div>`, (el) => {
    $$('[data-done]', el).forEach((b) => b.addEventListener('click', async () => {
      $$('[data-done]', el).forEach((x) => { x.disabled = true; });
      const prog = el.querySelector('.bulk-progress');
      prog.hidden = false;
      const errors = await eachLimited(local, 4, (id) => api.setTagged(id, b.dataset.done === '1'), (d) => { prog.textContent = `${nf.format(d)} von ${nf.format(n)} …`; });
      closeSheet();
      await afterBulk();
      route();
      toast(errors.length ? `${errors.length} Fehler, z. B. ${errors[0]}` : b.dataset.done === '1' ? `${nf.format(n)} ${n === 1 ? 'Album ist' : 'Alben sind'} als fertig markiert.` : `Markierung bei ${nf.format(n)} ${n === 1 ? 'Album' : 'Alben'} entfernt.`);
    }));
  });
}

const BULK_FIELDS = [['albumartist', 'Album-Interpret'], ['genre', 'Genre'], ['year', 'Jahr']];

/** Album-Interpret, Genre, Jahr und Sampler-Kennzeichen für viele Alben in die Dateien schreiben. */
function bulkTagsDialog(ids) {
  const local = ids.filter((id) => isLocal(lib.byId.get(id)));
  const skipped = ids.length - local.length;
  const n = local.length;
  sheet(`Tags für ${nf.format(n)} ${n === 1 ? 'Album' : 'Alben'}`, `<div class="stack bulk-tags" style="gap:12px">
      ${BULK_FIELDS.map(([k, l]) => `<label class="stack" style="gap:4px"><span class="muted" style="font-size:12.5px;font-weight:600">${l}</span>
        <input data-bulk="${k}" placeholder="leer lassen = nicht ändern" autocomplete="off" ${k === 'year' ? 'inputmode="numeric"' : ''}></label>
        ${k === 'albumartist' ? '<div class="row" style="gap:8px"><button class="chip" data-va>Various Artists</button></div>' : ''}`).join('')}
      <div class="stack" style="gap:4px"><span class="muted" style="font-size:12.5px;font-weight:600">Als Sampler gekennzeichnet (Compilation)</span>
        <div class="seg" role="group">${[['', 'Nicht ändern'], ['1', 'Ja'], ['0', 'Nein']].map(([v, l]) => `<button data-comp="${v}" aria-pressed="${v === ''}">${l}</button>`).join('')}</div></div>
      <p class="muted" style="margin:0;font-size:12.5px">Wird direkt in die Musikdateien geschrieben, ohne Sicherung. Die Interpreten der einzelnen Lieder bleiben, wie sie sind.${skipped ? ` ${skipped} ${skipped === 1 ? 'Album gibt' : 'Alben gibt'} es nur bei Spotify, ${skipped === 1 ? 'es bleibt' : 'sie bleiben'} unverändert.` : ''}</p>
      <div class="bulk-progress muted" hidden></div>
      <button class="btn primary" data-save>In ${nf.format(n)} ${n === 1 ? 'Album' : 'Alben'} speichern</button>
    </div>`, (el) => {
    const comp = () => el.querySelector('[data-comp][aria-pressed="true"]').dataset.comp;
    $$('[data-comp]', el).forEach((b) => { b.onclick = () => $$('[data-comp]', el).forEach((x) => x.setAttribute('aria-pressed', x === b)); });
    el.querySelector('[data-va]').onclick = () => {
      el.querySelector('[data-bulk="albumartist"]').value = 'Various Artists';
      $$('[data-comp]', el).forEach((x) => x.setAttribute('aria-pressed', x.dataset.comp === '1'));
    };
    el.querySelector('[data-save]').onclick = async (e) => {
      const set = {};
      for (const [k] of BULK_FIELDS) { const v = el.querySelector(`[data-bulk="${k}"]`).value.trim(); if (v) set[k] = v; }
      if (set.year && !/^\d{4}$/.test(set.year)) return toast('Bitte das Jahr vierstellig eintragen, z. B. 1994.');
      if (comp()) set.compilation = comp() === '1' ? 1 : '';
      if (!Object.keys(set).length) return toast('Bitte mindestens ein Feld ausfüllen.');
      const btn = e.currentTarget;
      btn.disabled = true;
      el.querySelector('[data-close-sheet]')?.setAttribute('hidden', '');
      const prog = el.querySelector('.bulk-progress');
      prog.hidden = false;
      let files = 0, unchanged = 0;
      const errors = [];
      for (let i = 0; i < n; i++) {
        prog.textContent = `Album ${nf.format(i + 1)} von ${nf.format(n)}: ${lib.byId.get(local[i])?.title || ''} …`;
        try {
          const d = await api.albumTags(local[i]);
          if (!d.writable) throw new Error('Der Musikordner ist nur lesbar. Auf dem Server muss in der .env MUSIC_MODE=rw stehen.');
          const changes = {};
          for (const t of d.tracks) {
            for (const [k, v] of Object.entries(set)) {
              const cur = k === 'compilation' ? (t.compilation ? 1 : '') : String(t[k] ?? '');
              if (String(cur) !== String(v)) (changes[t.id] ||= {})[k] = v;
            }
          }
          if (!Object.keys(changes).length) { unchanged++; continue; }
          let res;
          for (let tries = 0; ; tries++) {
            try { res = await api.writeTags(changes, false); break; } catch (err) {
              if (tries < 20 && /eingelesen/.test(err.message)) { prog.textContent = 'Die Musik wird gerade eingelesen, ich warte kurz …'; await new Promise((r) => setTimeout(r, 3000)); continue; }
              throw err;
            }
          }
          files += res.written;
          if (res.errors.length) errors.push(...res.errors);
        } catch (err) {
          errors.push(`${lib.byId.get(local[i])?.title || local[i]}: ${err.message}`);
          if (/nur lesbar/.test(err.message)) break;
        }
      }
      closeSheet();
      pick?.clear(); // nach dem Speichern haben die Alben oft neue Nummern
      await afterBulk();
      route();
      const done = `${nf.format(files)} ${files === 1 ? 'Datei' : 'Dateien'} gespeichert${unchanged ? `, ${unchanged} ${unchanged === 1 ? 'Album war' : 'Alben waren'} schon richtig` : ''}.`;
      toast(errors.length ? `${done} ${errors.length} Fehler, z. B. ${errors[0]}` : done);
    };
  });
}

const wikiUrl = (lang, q) => `https://${lang}.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`;
const wikiLinks = (qDe, qEn = qDe) => `<span class="wiki-links">Bei Wikipedia nachschlagen:
  <a href="${wikiUrl('de', qDe)}" target="_blank" rel="noopener">Deutsch ↗</a>
  <a href="${wikiUrl('en', qEn)}" target="_blank" rel="noopener">Englisch ↗</a></span>`;

// Weitere Nachschlage-Seiten (Charts und Musikdatenbanken). Seiten ohne eigene Such-Adresse
// erreichen wir über den "Direkt zum ersten Treffer"-Sprung von DuckDuckGo.
const enc = encodeURIComponent;
const ddgFirst = (site, q) => `https://duckduckgo.com/?q=${enc(`\\site:${site} ${q}`)}`;
const REF = {
  hitparade: (a, s) => `https://hitparade.ch/search.asp?cat=${s ? 's' : 'a'}&search=${enc(s ? `${a} ${s}` : a)}`,
  odc: (a) => `#ref-odc:${enc(a)}`,
  chartsurfer: (q) => ddgFirst('chartsurfer.de', q),
  ukcharts: (q) => `https://www.officialcharts.com/search/?q=${enc(q)}`,
  billboard: (q) => ddgFirst('billboard.com', q),
  discogs: (q, type = 'all') => `https://www.discogs.com/search/?q=${enc(q)}&type=${type}`,
  allmusic: (q, kind = 'all') => `https://www.allmusic.com/search/${kind}/${enc(q)}`,
  lastfm: (a) => `https://www.last.fm/de/music/${enc(a).replace(/%20/g, '+')}`,
  setlist: (a) => `https://www.setlist.fm/search?query=${enc(a)}`,
  genius: (q) => `https://genius.com/search?q=${enc(q)}`,
};
const refA = (href, label) => href.startsWith('#ref-')
  ? `<a href="${href}" data-ref-post>${label} ↗</a>`
  : `<a href="${href}" target="_blank" rel="noopener">${label} ↗</a>`;
const refLinks = (groups) => `<div class="ref-links">${groups.map(([title, links]) =>
  `<div class="ref-group"><span class="ref-title">${title}</span>${links.map(([h, l]) => refA(h, l)).join('')}</div>`).join('')}</div>`;
const artistRefs = (name) => refLinks([
  ['Charts', [[REF.odc(name), 'Offizielle Charts DE'], [REF.hitparade(name), 'Hitparade.ch'], [REF.chartsurfer(name), 'Chartsurfer'],
    [REF.ukcharts(name), 'Official Charts UK'], [REF.billboard(name), 'Billboard']]],
  ['Mehr Infos', [[REF.discogs(name, 'artist'), 'Discogs'], [REF.allmusic(name, 'artists'), 'AllMusic'], [REF.lastfm(name), 'Last.fm'],
    [REF.setlist(name), 'setlist.fm']]],
]);
const albumRefs = (artist, title) => {
  const q = artist && !isVA(artist) ? `${artist} ${title}` : title;
  const main = artist && !isVA(artist) ? artist : title;
  return refLinks([
    ['Charts', [[REF.odc(main), 'Offizielle Charts DE'], [REF.hitparade(main), 'Hitparade.ch'], [REF.chartsurfer(q), 'Chartsurfer'],
      [REF.ukcharts(title), 'Official Charts UK'], [REF.billboard(q), 'Billboard']]],
    ['Mehr Infos', [[REF.discogs(q, 'release'), 'Discogs'], [REF.allmusic(q, 'albums'), 'AllMusic']]],
  ]);
};
const songRefs = (artist, title) => refLinks([
  ['Charts', [[REF.odc(artist), 'Offizielle Charts DE'], [REF.hitparade(artist, title), 'Hitparade.ch'], [REF.chartsurfer(`${artist} ${title}`), 'Chartsurfer'],
    [REF.ukcharts(title), 'Official Charts UK'], [REF.billboard(`${artist} ${title}`), 'Billboard']]],
  ['Mehr Infos', [[REF.genius(`${artist} ${title}`), 'Genius (Liedtext)'], [REF.discogs(`${artist} ${title}`), 'Discogs']]],
]);
// offiziellecharts.de sucht nur per Formular (POST): unsichtbares Formular in neuem Tab abschicken
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-ref-post]');
  if (!a) return;
  e.preventDefault();
  const name = decodeURIComponent(a.getAttribute('href').slice('#ref-odc:'.length));
  const f = document.createElement('form');
  f.method = 'POST'; f.action = 'https://www.offiziellecharts.de/suche'; f.target = '_blank'; f.rel = 'noopener';
  const i = document.createElement('input');
  i.type = 'hidden'; i.name = 'artist_search'; i.value = name;
  f.appendChild(i); document.body.appendChild(f); f.submit(); f.remove();
}, true);

/** Interpreten als Verweise auf ihre Seite (mehrere, mit Komma getrennt, einzeln). */
const artistLinks = (names) => String(names || '').split(', ').filter(Boolean)
  .map((n) => `<span class="alink" role="link" tabindex="0" data-artist="${esc(n)}">${esc(n)}</span>`).join(', ');

const tdTile = (a, sub) => `<a class="tile" href="#/tidal/${encodeURIComponent(a.tidalId)}">${coverHtml(a, 300)}
  <span class="t1">${esc(a.title)}</span><span class="t2">${esc(sub ?? `${a.artist}${a.year ? ' · ' + a.year : ''}`)}</span>${badges(['Tidal'])}</a>`;
const albumTile = (a, sub) => `<a class="tile${pick?.has(a.id) ? ' picked' : ''}" data-aid="${esc(a.id)}" href="#/album/${encodeURIComponent(a.id)}">${coverHtml(a, 300)}${tagMark(a)}
  <span class="t1">${esc(a.title)}</span><span class="t2">${esc(sub ?? `${a.artist}${a.year ? ' · ' + a.year : ''}`)}</span>${badges(a.formats)}</a>`;

function emptyLibrary() {
  return `<div class="empty"><strong>Noch keine Musik gefunden.</strong><br>
    BulldogBeats liest die Musikordner gerade ein oder findet sie nicht. Links unten siehst du den Fortschritt.
    Prüfe sonst in der Datei <code>.env</code> auf dem Server die Einträge zu den Musikordnern.</div>`;
}

/** Endloses Raster: rendert in Portionen, sobald man ans Ende scrollt. */
function infiniteGrid(container, items, renderItem, initialCount) {
  let shown = 0;
  const sentinel = document.createElement('div');
  sentinel.className = 'sentinel';
  container.after(sentinel);
  const more = (n = CHUNK) => {
    const next = items.slice(shown, shown + n);
    container.insertAdjacentHTML('beforeend', next.map(renderItem).join(''));
    shown += next.length;
    content.dataset.count = shown;
    if (shown >= items.length) io.disconnect();
  };
  const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) more(); }, { root: content, rootMargin: '1200px' });
  more(Math.max(CHUNK, initialCount || 0));
  io.observe(sentinel);
  return io;
}

async function viewLibrary(r, mem) {
  if (!lib.version) await loadLibrary();
  const view = r.view;
  let list = filtered(KIND_VIEWS[view], view === 'kat' ? r.arg : null);
  if (ALBUM_VIEWS.includes(view)) {
    tagCounts = Object.fromEntries(Object.entries(TAG_FILTERS).map(([k, f]) => [k, list.filter(f.fn).length]));
    if (prefs.tags !== 'alle' && TAG_FILTERS[prefs.tags]) list = list.filter(TAG_FILTERS[prefs.tags].fn);
  }
  const tagEmpty = ALBUM_VIEWS.includes(view) && prefs.tags !== 'alle' && !list.length;
  const noneOfKind = tagEmpty ? `<div class="empty"><strong>Keine Alben mit „${TAG_FILTERS[prefs.tags].label}“.</strong><br>${prefs.tags === 'fertig'
      ? 'Ein Album gilt als fertig, sobald du im Tag-Editor speicherst oder es auf der Albumseite als fertig markierst.'
      : 'Hier ist alles erledigt.'}</div>`
    : lib.albums.length && (KIND_VIEWS[view] || view === 'kat') && !list.length
    ? `<div class="empty"><strong>Hier ist noch nichts.</strong><br>${KIND_VIEWS[view] && lib.albums.some((a) => a.kind === KIND_VIEWS[view])
      ? 'Alle Alben dieser Art stehen in einer Unterkategorie, siehe oben.'
      : 'Auf jeder Albumseite kannst du oben einstellen, ob es ein Solo-Album, ein Sampler oder ein Soundtrack ist.'}</div>` : '';
  content.innerHTML = libraryHeader(view, r.arg) + (noneOfKind || (lib.albums.length ? '<div class="grid lib-grid" id="grid"></div>' : emptyLibrary()));
  bindHeader();
  if (!lib.albums.length || noneOfKind) return;
  const grid = $('#grid');

  if (ALBUM_VIEWS.includes(view)) {
    const sorted = list.slice().sort(SORTS[prefs.sort].fn);
    if (pick) pickGrid(grid, sorted);
    else infiniteGrid(grid, sorted, (a) => albumTile(a), mem?.count);
  } else if (view === 'interpreten') {
    const map = new Map();
    for (const a of list) {
      if (a.artist === VA) continue;
      const e = map.get(a.artist) || { name: a.artist, n: 0, cover: a };
      e.n++;
      if ((a.year || 0) > (e.cover.year || 0)) e.cover = a;
      map.set(a.artist, e);
    }
    const artists = [...map.values()].sort((x, y) => collator.compare(sortName(x.name), sortName(y.name)));
    let letter = '';
    const items = [];
    for (const ar of artists) {
      const l = sortName(ar.name)[0]?.toLocaleUpperCase('de').replace(/[^A-ZÄÖÜ]/, '#') || '#';
      const L = l.normalize('NFD')[0];
      if (L !== letter) { letter = L; items.push({ letter: L }); }
      items.push(ar);
    }
    infiniteGrid(grid, items, (it) => it.letter
      ? `<div class="letter">${esc(it.letter)}</div>`
      : `<a class="tile artist-tile" href="#/interpret/${encodeURIComponent(it.name)}">${artistCircle(it.name, it.cover)}
          <span class="t1">${esc(it.name)}</span><span class="t2">${it.n} ${it.n === 1 ? 'Album' : 'Alben'}</span></a>`, mem?.count);
  } else {
    grid.remove();
    const groups = new Map();
    for (const a of list.slice().sort(SORTS.year.fn)) {
      const k = a.year ? `${Math.floor(a.year / 10) * 10}er` : 'Ohne Jahr';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(a);
    }
    content.insertAdjacentHTML('beforeend', [...groups].map(([k, as]) => `<section class="stack" style="gap:14px;margin-bottom:30px">
      <h2 class="section">${esc(k)} <span class="muted" style="font-size:14px;font-weight:500">${as.length} ${as.length === 1 ? 'Album' : 'Alben'}</span></h2>
      <div class="grid lib-grid">${as.map((a) => albumTile(a, `${a.year || ''} · ${a.artist}`)).join('')}</div></section>`).join(''));
  }
}

function artistCircle(name, album) {
  const [bg, fg] = colorsFor(name);
  const src = album ? coverSrc(album, 300) : '';
  const img = src ? `<img src="${esc(src)}" alt="" loading="lazy" onerror="this.remove()">` : '';
  return `<div class="cover" style="background:${bg};color:${fg}">${esc(initials(name))}${img}</div>`;
}

// ---------------------------------------------------------------- Album

function sourceLabel(fmt, tracks) {
  if (fmt === 'Spotify') return 'Stream';
  if (fmt === 'FLAC') {
    const bd = Math.max(...tracks.map((t) => t.bitdepth || 16));
    const sr = Math.max(...tracks.map((t) => t.samplerate || 44100)) / 1000;
    return `${bd} Bit / ${String(sr).replace('.', ',')} kHz`;
  }
  const br = Math.max(...tracks.map((t) => t.bitrate || 0));
  return br ? `${br} kbit/s` : 'MP3';
}

function playerTracks(album, tracks) {
  return tracks.map((t) => ({ ...t, album: album.title, album_id: album.id, albumArtist: album.artist, year: t.year || album.year }));
}

const FORMAT_ORDER = ['FLAC', 'MP3', 'Spotify'];

/** Zeile unter den Knöpfen der Albumseite: getaggt oder nicht, was fehlt, Knopf zum Umschalten. */
function tagStatusLine(m) {
  if (!isLocal(m)) return '';
  const gaps = m.gaps?.length ? `<span class="tag-gaps">Fehlt in den Dateien: ${esc(gapText(m))}</span>` : '';
  return `<div class="tag-status ${m.tagged ? 'is-done' : m.gaps?.length ? 'is-gaps' : 'is-open'}">
    <span class="tagmark ${m.tagged ? 'done' : m.gaps?.length ? 'gaps' : 'open'}" aria-hidden="true">${!m.tagged && m.gaps?.length ? '!' : ''}</span>
    <span>${m.tagged ? `Fertig getaggt seit ${fmtDay(m.tagged)}` : 'Noch nicht als fertig getaggt markiert'}</span>${gaps}
    <button class="link" data-act="tagged">${m.tagged ? 'Markierung entfernen' : 'Als fertig markieren'}</button></div>`;
}

async function viewAlbum(r) {
  if (!lib.version) await loadLibrary();
  const id = r.arg;
  const meta = lib.byId.get(id);
  let a;
  if (id.startsWith('sp:')) {
    const s = await spAlbum(id.slice(3));
    a = { ...s, artist: isVA(s.artist) ? VA : s.artist.split(', ')[0], artists: s.artist, ...(meta || {}), genre: s.genre, label: s.label, sources: { Spotify: s.trackList }, inSpotifyLibrary: !!meta };
  } else {
    a = await api.album(id);
    if (meta?.spotify) { a.spotify = meta.spotify; a.inSpotifyLibrary = true; }
    if (meta?.image) { a.image = meta.image; a.imageLarge = meta.imageLarge; }
  }
  const formats = () => FORMAT_ORDER.filter((f) => a.sources[f]);
  let src = prefs.source[a.id] && a.sources[prefs.source[a.id]] ? prefs.source[a.id] : formats()[0];
  let spState = a.sources.Spotify ? 'ok' : spotify.isConnected() ? 'search' : 'off';

  const spotifyLine = () => {
    if (spState === 'off') return '<span class="muted">Spotify ist nicht verbunden</span>';
    if (spState === 'search') return '<span class="muted">bei Spotify: wird gesucht …</span>';
    if (spState === 'missing') return '<span class="muted">nicht bei Spotify gefunden</span>';
    if (a.inSpotifyLibrary) return '<span>bei Spotify, in deiner Spotify-Bibliothek</span>';
    return '<span>bei Spotify, noch nicht in deiner Bibliothek</span><button class="link" data-act="save">In Spotify-Bibliothek speichern</button>';
  };

  let td = tidal.isConnected() ? 'search' : 'off';
  const tidalLine = () => {
    if (td === 'off') return '';
    if (td === 'search') return '<span class="muted">bei Tidal: wird gesucht …</span>';
    if (td === 'missing') return '<span class="muted">nicht bei Tidal gefunden</span>';
    return `<span>bei Tidal${td.quality ? ` in ${esc(td.quality)}` : ''}</span><a class="link" href="#/tidal/${encodeURIComponent(td.tidalId)}">Bei Tidal ansehen und abspielen</a>`;
  };
  const render = () => {
    const tracks = a.sources[src] || [];
    const multiDisc = new Set(tracks.map((t) => t.disc || 1)).size > 1;
    let lastDisc = null;
    const rows = tracks.map((t, i) => {
      const disc = t.disc || 1;
      const head = multiDisc && disc !== lastDisc ? `<div class="disc">CD ${disc}${t.disc_name ? ` · ${esc(t.disc_name)}` : ''}</div>` : '';
      lastDisc = disc;
      const sub = t.artist && t.artist !== a.artist && t.artist !== a.artists ? `<span class="ta">${artistLinks(t.artist)}</span>` : '';
      return `${head}<button class="track" data-i="${i}" data-id="${esc(t.id)}"><span class="n">${t.track || i + 1}</span>
        <span class="tt">${esc(t.title)}${sub}</span>${menuBtn(t.id)}<span class="d">${fmtTime(t.duration)}</span></button>`;
    }).join('');
    const wikiQ = `${a.title} ${a.artist === VA ? '' : a.artist}`;
    const canPlaylist = a.sources.Spotify && spotify.isConnected();
    content.innerHTML = `<section class="album-hero"><div class="album-head">${coverHtml(a, 600)}
          <div class="stack" style="gap:10px;min-width:0">
            <button class="kicker kind-btn" data-act="kind" title="Art ändern">${KIND_LABEL[lib.byId.get(a.id)?.kind || a.kind] || (a.compilation ? 'Sampler' : 'Album')}${catById(catOf[a.id]) ? ` · ${esc(catById(catOf[a.id]).name)}` : ''} <span aria-hidden="true">▾</span></button>
            <h1 class="album-title">${esc(a.title)}</h1>
            ${a.artist === VA ? `<span class="album-artist">${VA}</span>` : `<a class="album-artist" href="#/interpret/${encodeURIComponent(a.artist)}">${esc(a.artists || a.artist)}</a>`}
            <span class="muted">${[a.year, a.genre, `${tracks.length} Titel`, fmtDuration(tracks.reduce((s, t) => s + (t.duration || 0), 0))].filter(Boolean).map(esc).join(' · ')}</span>
            <div class="stack" style="gap:6px;margin-top:6px">
              <span class="muted" style="font-size:12px;font-weight:600">Abspielen aus:</span>
              <div class="seg" role="group" aria-label="Quelle">${formats().map((f) => `<button data-src="${f}" aria-pressed="${f === src}">${f}<span class="sub">${esc(sourceLabel(f, a.sources[f]))}</span></button>`).join('')}</div>
            </div>
          </div>
        </div></section>
    <div class="album-layout">
      <div class="stack" style="gap:28px;min-width:0">
        <div class="row album-actions">
          <button class="btn primary" data-act="play"><svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>Abspielen</button>
          <button class="btn" data-act="shuffle">Zufällig</button>
          <button class="btn" data-act="next">Als Nächstes</button>
          <button class="btn" data-act="queue">Zur Warteschlange</button>
          ${canPlaylist ? '<button class="btn" data-act="playlist">Zur Playlist</button>' : ''}
          ${a.sources.FLAC || a.sources.MP3 ? `<a class="btn" href="#/tags/${encodeURIComponent(a.id)}">Tags bearbeiten</a>` : ''}
        </div>
        ${tagStatusLine(lib.byId.get(a.id))}
        <div class="tracks">${rows}</div>
      </div>
      <aside class="stack" style="gap:16px">
        ${STAGE}
        <div class="box"><h3>Dieses Album gibt es</h3>
          ${['FLAC', 'MP3'].filter((f) => a.sources[f] || lib.local.some((x) => x.formats.includes(f))).map((f) => a.sources[f] ? `<span>als ${f} auf dem Server (${esc(sourceLabel(f, a.sources[f]))})</span>` : `<span class="muted">nicht als ${f}</span>`).join('')}
          ${spotifyLine()}
          ${tidalLine()}
        </div>
        <div class="box about"><h3>Über das Album</h3>${a.label ? `<p>Label: ${esc(a.label)}</p>` : ''}<div class="mb-info" id="album-mb"></div>${wikiLinks(wikiQ + ' Album', wikiQ + ' album')}${albumRefs(a.artist, a.title)}</div>
      </aside>
    </div>`;
    albumMb(a);
    albumTint(a, content, r.key);
    const ids = new Set(Object.values(a.sources).flat().map((t) => String(t.id)));
    mountStage(coverSrc(a, 600), (t) => t.album_id === a.id || ids.has(String(t.id)));
    $$('[data-src]', content).forEach((b) => b.addEventListener('click', () => {
      src = b.dataset.src; prefs.source[a.id] = src; store.set('source', prefs.source); render();
    }));
    const pt = playerTracks(a, tracks);
    pt.forEach(remember);
    $$('.track', content).forEach((b) => b.addEventListener('click', () => player.playList(pt, +b.dataset.i)));
    const act = (k, fn) => { const b = content.querySelector(`[data-act=${k}]`); if (b) b.onclick = fn; };
    act('play', () => { if (player.shuffle) player.toggleShuffle(); player.playList(pt, 0); });
    act('kind', () => kindDialog(a, render));
    act('tagged', async () => {
      const m = lib.byId.get(a.id);
      try {
        await api.setTagged(a.id, !m.tagged);
        lib.version = null; await loadLibrary();
        toast(m.tagged ? 'Markierung entfernt.' : 'Als fertig getaggt markiert.');
        render();
      } catch (e) { toast('Das ging nicht: ' + e.message); }
    });
    act('shuffle', () => { if (!player.shuffle) player.toggleShuffle(); player.playList(pt, Math.floor(Math.random() * pt.length)); });
    act('next', () => { player.enqueue(pt, true); toast(`„${a.title}“ kommt als Nächstes.`); });
    act('queue', () => { player.enqueue(pt, false); toast(`„${a.title}“ steht in der Warteschlange.`); });
    act('playlist', () => addToPlaylistDialog(a.sources.Spotify.map((t) => t.uri), a.title));
    act('save', async () => {
      try {
        await spotify.saveAlbum(a.spotify.uri);
        a.inSpotifyLibrary = true; render();
        toast(`„${a.title}“ ist jetzt in deiner Spotify-Bibliothek.`);
        syncSpotify(true);
      } catch (e) { toast('Speichern bei Spotify: ' + e.message); }
    });
    markPlaying();
  };
  render();

  if (td === 'search') {
    tidal.findAlbum(a.artist === VA ? '' : a.artist, a.title)
      .then((x) => { td = x || 'missing'; })
      .catch(() => { td = 'missing'; })
      .then(() => { if (current.key === r.key) { const top = content.scrollTop; render(); content.scrollTop = top; } });
  }
  // Spotify-Fassung nachladen: aus der eigenen Spotify-Bibliothek oder per Suche.
  if (spState === 'search') {
    try {
      let sid = a.spotify?.id;
      if (!sid) { const found = await findOnSpotify(a); if (found) { sid = found.spotify.id; a.spotify = found.spotify; } }
      if (sid) { a.sources.Spotify = (await spAlbum(sid)).trackList; spState = 'ok'; } else spState = 'missing';
    } catch { spState = 'missing'; }
    if (current.key === r.key) { const top = content.scrollTop; render(); content.scrollTop = top; }
  }
}

function markPlaying() {
  const id = String(player.current?.id ?? '');
  $$('.track', content).forEach((b) => b.classList.toggle('playing', b.dataset.id === id));
}

// ---------------------------------------------------------------- Interpret

async function viewArtist(r) {
  const [d] = await Promise.all([api.artist(r.arg), lib.version ? null : loadLibrary()]);
  const n = spotify.norm(d.name);
  const own = d.albums.map((a) => lib.byId.get(a.id) || a);
  const spOnly = lib.albums.filter((a) => a.id.startsWith('sp:') && spotify.norm(a.artist) === n).sort((x, y) => (x.year || 0) - (y.year || 0));
  const all = [...own, ...spOnly].sort((x, y) => (x.year || 0) - (y.year || 0));
  const latest = all[all.length - 1];
  content.innerHTML = `<div class="stack" style="gap:30px">
    <div class="artist-head">${artistHero(d.name, latest ? coverSrc(latest, 600) : '')}
      <div class="stack" style="gap:12px;min-width:0">
        <span class="kicker">Interpret</span>
        <h1 class="artist-name">${esc(d.name)}</h1>
        <span class="muted artist-meta" id="artist-meta"></span>
        <span class="muted">${all.length} ${all.length === 1 ? 'Album' : 'Alben'} in deiner Sammlung${d.appearances.length ? ` · auf ${d.appearances.length} weiteren Alben vertreten` : ''}</span>
        <div class="row" style="margin-top:4px">
          <button class="btn primary" data-act="all"><svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>Alles abspielen</button>
          <button class="btn" data-act="shuffle">Zufällig</button>
          <a class="btn" href="${wikiUrl('de', d.name)}" target="_blank" rel="noopener">Wikipedia DE ↗</a>
          <a class="btn" href="${wikiUrl('en', d.name)}" target="_blank" rel="noopener">Wikipedia EN ↗</a>
        </div>
      </div>
    </div>
    <div id="artist-bio"></div>
    <section class="box refs-box"><h3>Charts und weitere Infos</h3>${artistRefs(d.name)}</section>
    <section class="stack" style="gap:14px"><h2 class="section">Alben</h2>
      ${all.length ? `<div class="grid">${all.map((a) => albumTile(a, a.year || '')).join('')}</div>` : '<p class="muted">Keine Alben in deiner Sammlung.</p>'}</section>
    ${d.appearances.length ? `<section class="stack" style="gap:14px"><h2 class="section">Auf Samplern und anderen Alben</h2>
      <div class="grid">${d.appearances.map((a) => albumTile(lib.byId.get(a.id) || a)).join('')}</div></section>` : ''}
    <div id="artist-spotify"></div>
    <div id="artist-tidal"></div>
    <div id="artist-disco"></div>
    <div id="artist-similar"></div>
  </div>`;
  artistPage = { key: r.key, own: all, sp: null, td: null, info: null, spPhoto: false, discoAll: false };
  if (spotify.isConnected()) artistFromSpotify(d.name, all, r.key);
  if (tidal.isConnected()) artistFromTidal(d.name, all, r.key);
  artistInfo(d.name, r.key);
  const collect = async () => {
    const out = [];
    for (const a of all) {
      if (a.id.startsWith('sp:')) { const s = await spAlbum(a.id.slice(3)); out.push(...playerTracks(a, s.trackList)); continue; }
      const full = await api.album(a.id);
      const f = prefs.source[a.id] && full.sources[prefs.source[a.id]] ? prefs.source[a.id] : Object.keys(full.sources)[0];
      out.push(...playerTracks(full, full.sources[f]));
    }
    return out;
  };
  content.querySelector('[data-act=all]').onclick = async () => { if (player.shuffle) player.toggleShuffle(); player.playList(await collect(), 0); };
  content.querySelector('[data-act=shuffle]').onclick = async () => { const t = await collect(); if (!player.shuffle) player.toggleShuffle(); player.playList(t, Math.floor(Math.random() * t.length)); };
}

/** Breites Interpretenbild: das Foto in voller Höhe, daneben unscharf aufgefüllt. */
const heroImgs = (src) => `<img class="bg" src="${esc(src)}" alt="" aria-hidden="true" onerror="this.remove()"><img class="fg" src="${esc(src)}" alt="" onerror="this.remove()">`;
function artistHero(name, src) {
  const [bg, fg] = colorsFor(name);
  return `<div class="cover artist-photo" style="background:${bg};color:${fg}">${esc(initials(name))}${src ? heroImgs(src) : ''}</div>`;
}

// ---------------------------------------------------------------- MusicBrainz, Wikipedia, ListenBrainz

let artistPage = { key: '' };
const nTitle = (t) => spotify.norm(t);
const sameTitle = (a, b) => { const x = nTitle(a), y = nTitle(b); return !!x && (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' ')); };

/** Biografie, Eckdaten, ähnliche Interpreten und Diskografie nachladen (kann beim ersten Mal einige Sekunden dauern). */
async function artistInfo(name, key) {
  const box = $('#artist-bio');
  if (box) box.innerHTML = '<p class="muted" style="margin:0">Biografie und Diskografie werden bei MusicBrainz und Wikipedia nachgeschlagen …</p>';
  const info = await api.artistInfo(name).catch(() => ({ found: false, error: 'MusicBrainz ist gerade nicht erreichbar.' }));
  if (current.key !== key) return;
  artistPage.info = info;
  if (!info.found) {
    if (box) box.innerHTML = info.error ? `<p class="muted" style="margin:0">${esc(info.error)}</p>` : '';
    return;
  }
  const y = (s) => (s || '').slice(0, 4);
  const life = info.type === 'Person'
    ? [info.begin && `geboren ${y(info.begin)}`, info.end && `gestorben ${y(info.end)}`]
    : [info.begin && (info.end ? `${y(info.begin)}–${y(info.end)}` : `gegründet ${y(info.begin)}`)];
  const meta = [{ Group: 'Band', Person: 'Musiker', Orchestra: 'Orchester', Choir: 'Chor' }[info.type], info.area, ...life, ...(info.genres || []).slice(0, 3)].filter(Boolean);
  const metaEl = $('#artist-meta');
  if (metaEl) metaEl.textContent = meta.join(' · ');
  const photo = content.querySelector('.artist-photo');
  if (photo && !artistPage.spPhoto && info.bio?.image) {
    photo.querySelectorAll('img').forEach((i) => i.remove());
    photo.insertAdjacentHTML('beforeend', heroImgs(info.bio.image));
  }
  if (box) {
    const b = info.bio;
    box.outerHTML = b ? `<section class="box bio"><h3>Biografie</h3>
      <div class="bio-text">${b.text.split(/\n+/).filter(Boolean).map((p) => `<p>${esc(p)}</p>`).join('')}</div>
      <div class="row" style="justify-content:space-between;gap:12px">
        <button class="link" data-more hidden>Weiterlesen</button>
        <a class="muted" style="font-size:12.5px" href="${esc(b.url)}" target="_blank" rel="noopener">Quelle: Wikipedia ${b.lang === 'de' ? 'Deutsch' : 'Englisch (keinen deutschen Artikel gefunden)'} ↗</a>
      </div></section>` : '';
    const t = content.querySelector('.bio-text');
    const more = content.querySelector('[data-more]');
    if (t && more && t.scrollHeight > t.clientHeight + 4) {
      more.hidden = false;
      more.onclick = () => { t.classList.toggle('open'); more.textContent = t.classList.contains('open') ? 'Weniger' : 'Weiterlesen'; };
    }
  }
  const sim = $('#artist-similar');
  if (sim && info.similar?.length) {
    const own = new Set(lib.albums.map((a) => spotify.norm(a.artist)));
    sim.outerHTML = `<section class="stack" style="gap:14px"><h2 class="section">Ähnliche Interpreten</h2>
      <div class="similar">${info.similar.map((s) => `<a class="chip${own.has(spotify.norm(s.name)) ? ' own' : ''}" href="#/interpret/${encodeURIComponent(s.name)}">${esc(s.name)}</a>`).join('')}</div>
      <p class="muted" style="font-size:12.5px;margin:0">Fett: in deiner Sammlung. Quelle: ListenBrainz.</p></section>`;
  }
  renderDisco();
}

/** Lückenanzeige: alle Alben laut MusicBrainz, jeweils mit „hast du“, „bei Spotify“ oder „fehlt“. */
function renderDisco() {
  const el = $('#artist-disco');
  const info = artistPage.info;
  if (!el || !info?.found || !info.discography?.length || current.key !== artistPage.key) return;
  const list = info.discography.filter((g) => artistPage.discoAll || g.kind === 'studio');
  const spKnown = Array.isArray(artistPage.sp);
  let nOwn = 0, nSp = 0, nMiss = 0;
  const rows = list.map((g) => {
    const own = artistPage.own.find((a) => sameTitle(a.title, g.title));
    const sp = !own && spKnown ? artistPage.sp.find((a) => sameTitle(a.title, g.title)) : null;
    const tdA = !own && Array.isArray(artistPage.td) ? artistPage.td.find((a) => sameTitle(a.title, g.title)) : null;
    let status, href = '';
    if (own) {
      nOwn++;
      const local = own.formats.filter((f) => f !== 'Spotify');
      status = `<span class="st own">${local.length ? 'hast du' : 'in deiner Spotify-Bibliothek'}</span>${badges(own.formats)}`;
      href = `#/album/${encodeURIComponent(own.id)}`;
    } else if (sp) {
      nSp++;
      status = `<span class="st sp">nur bei Spotify${tdA ? ' und Tidal' : ''}</span>`;
      href = `#/album/${encodeURIComponent(sp.id)}`;
    } else if (tdA) {
      nSp++;
      status = '<span class="st td">nur bei Tidal</span>';
      href = `#/tidal/${encodeURIComponent(tdA.tidalId)}`;
    } else {
      nMiss++;
      status = `<span class="st miss">${spKnown || Array.isArray(artistPage.td) ? 'fehlt überall' : 'nicht in deiner Sammlung'}</span>`;
    }
    const inner = `<span class="y">${g.year || '–'}</span><span class="t">${esc(g.title)}${g.kind !== 'studio' ? `<span class="k">${esc(g.kind)}</span>` : ''}</span><span class="s">${status}</span>`;
    return href ? `<a class="disco-row" href="${href}">${inner}</a>` : `<div class="disco-row miss">${inner}</div>`;
  }).join('');
  const what = artistPage.discoAll ? 'Alben' : 'Studioalben';
  const stream = [spKnown && 'Spotify', Array.isArray(artistPage.td) && 'Tidal'].filter(Boolean).join(' oder ');
  const sum = [`${nOwn} hast du`, stream ? `${nSp} nur bei ${stream}` : '', `${nMiss} ${stream ? 'fehlen überall' : 'fehlen in deiner Sammlung'}`].filter(Boolean).join(', ');
  el.innerHTML = `<section class="stack" style="gap:12px"><div class="row" style="justify-content:space-between;align-items:baseline;gap:12px">
      <h2 class="section">Diskografie</h2>
      <button class="link" data-disco-all>${artistPage.discoAll ? 'Nur Studioalben' : 'Auch Live-Alben und Zusammenstellungen'}</button></div>
    <p class="muted" style="margin:0">${list.length} ${what} laut MusicBrainz: ${sum}.</p>
    <div class="disco">${rows}</div></section>`;
  el.querySelector('[data-disco-all]').onclick = () => { artistPage.discoAll = !artistPage.discoAll; renderDisco(); };
}

/** Albumseite: Erstveröffentlichung und Label laut MusicBrainz. */
const albumMbCache = new Map();
async function albumMb(a) {
  const el = $('#album-mb');
  if (!el) return;
  const k = `${a.artist}|${a.title}`;
  let d = albumMbCache.get(k);
  if (!d) {
    el.innerHTML = '<p class="muted">MusicBrainz wird gefragt …</p>';
    d = await api.albumInfo(a.artist, a.title).catch(() => ({ found: false }));
    albumMbCache.set(k, d);
  }
  const now = $('#album-mb');
  if (!now) return;
  if (!d.found) {
    const q = new URLSearchParams({ query: `${a.title} ${/^(various|verschiedene)/i.test(a.artist || '') ? '' : a.artist}`.trim(), type: 'release_group', method: 'indexed' });
    now.innerHTML = d.error ? '' : `<p class="muted">Bei MusicBrainz nicht automatisch gefunden. <a href="https://musicbrainz.org/search?${q}" target="_blank" rel="noopener">Selbst bei MusicBrainz suchen ↗</a></p>`;
    return;
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? new Date(d.date + 'T12:00:00').toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' }) : (d.date || '').slice(0, 4);
  const local = !a.id.includes(':');
  const applied = local && a.mb;
  now.innerHTML = [d.fuzzy && `<p class="muted">Bei MusicBrainz gefunden als „${esc(d.title)}“</p>`, date && `<p>Erstveröffentlichung: ${esc(date)}</p>`, d.label && !a.label && `<p>Label: ${esc(d.label)}</p>`,
    `<a href="${esc(d.url)}" target="_blank" rel="noopener">Bei MusicBrainz ansehen ↗</a>`,
    local ? (applied
      ? `<p class="mb-applied">Daten von MusicBrainz sind übernommen. <button class="link" data-mb-undo>Rückgängig</button></p>`
      : `<button class="btn mb-take" data-mb-take>Cover oder Titel von MusicBrainz übernehmen …</button>`) : ''].filter(Boolean).join('');
  now.querySelector('[data-mb-take]')?.addEventListener('click', () => mbDialog(a));
  now.querySelector('[data-mb-undo]')?.addEventListener('click', async () => {
    await api.mbUndo(a.id).catch(() => null);
    toast('Die Daten von MusicBrainz sind wieder entfernt.');
    await reloadAfterMb();
  });
}

async function reloadAfterMb() {
  await loadLibrary().catch(() => null);
  memory.clear();
  route();
}

/** Vorschau: was von MusicBrainz übernommen würde. Nur in die App-Datenbank, die Dateien bleiben unverändert. */
async function mbDialog(a) {
  const el = sheet('Von MusicBrainz übernehmen', '<p class="muted">Die passende Veröffentlichung wird gesucht …</p>');
  const p = await api.mbPreview(a.id).catch(() => ({ found: false, error: 'MusicBrainz ist gerade nicht erreichbar.' }));
  if (!document.body.contains(el)) return;
  const body = el.querySelector('.sheet-body');
  if (!p.found) { body.innerHTML = `<p>${esc(p.error || 'Dieses Album wurde bei MusicBrainz nicht gefunden.')}</p>`; return; }
  const changed = p.tracks.filter((t) => t.old !== t.new);
  body.innerHTML = `<div class="mb-prev">
      <img src="${esc(p.cover_url)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'mb-nocover muted',textContent:'Kein Cover bei MusicBrainz'}))">
      <div class="stack" style="gap:4px;min-width:0">
        <b>${esc(a.title)}</b>
        ${p.fuzzy && p.mb_title ? `<span class="muted">Bei MusicBrainz: „${esc(p.mb_title)}“. Bitte prüfen, ob es das richtige Album ist.</span>` : ''}
        <span class="muted">${[p.year, p.label].filter(Boolean).map(esc).join(' · ')}</span>
        <span class="muted">${p.count_match ? `${p.count_mb} Titel, passt zu deinen ${p.count_local} Dateien` : `Achtung: MusicBrainz hat ${p.count_mb} Titel, du hast ${p.count_local} Dateien. Die Titel werden der Reihe nach zugeordnet.`}</span>
      </div></div>
    ${changed.length ? `<div class="mb-tracks">${changed.map((t) => `<div><span class="muted">${esc(t.old)}</span> → <b>${esc(t.new)}</b></div>`).join('')}</div>` : '<p class="muted">Die Liedtitel stimmen schon.</p>'}
    <p class="muted" style="font-size:13px">Das wird nur in BulldogBeats gespeichert. Deine Musikdateien bleiben unverändert, und du kannst es jederzeit rückgängig machen.</p>
    <button class="sheet-item" data-cover-only><b>Nur Cover übernehmen</b></button>
    <button class="sheet-item" data-yes><b>Cover, Titel und Jahr übernehmen</b></button>
    <button class="sheet-item" data-close-sheet><b>Abbrechen</b></button>`;
  const take = (coverOnly) => async (e) => {
    e.currentTarget.querySelector('b').textContent = 'Wird übernommen …';
    try {
      const r = await api.mbApply(a.id, coverOnly);
      closeSheet();
      toast(`Übernommen: ${[r.cover ? 'Cover' : '', r.titles ? `${r.titles} Liedtitel` : '', r.year ? `Jahr ${r.year}` : ''].filter(Boolean).join(', ') || 'nichts Neues'}.`);
      await reloadAfterMb();
    } catch (err) { closeSheet(); toast(coverOnly ? err.message : 'Das hat nicht geklappt: ' + err.message); }
  };
  body.querySelector('[data-cover-only]').onclick = take(true);
  body.querySelector('[data-yes]').onclick = take(false);
}

/** Interpretenseite ergänzen: Foto und die Alben bei Spotify, die nicht in der Sammlung sind. */
async function artistFromSpotify(name, shown, key) {
  try {
    const { ar, albums } = await spotify.artistWithAlbums(name);
    if (!ar || current.key !== key) return;
    const photo = content.querySelector('.artist-photo');
    if (photo && ar.image) {
      photo.querySelectorAll('img').forEach((i) => i.remove());
      photo.insertAdjacentHTML('beforeend', heroImgs(ar.image));
      artistPage.spPhoto = true;
    }
    artistPage.sp = albums;
    renderDisco();
    const seen = new Set(shown.map(keyOf));
    const missing = [];
    for (const a of albums) {
      const k = keyOf(a);
      if (seen.has(k)) continue;
      seen.add(k);
      missing.push({ ...a, artists: a.artist, artist: a.artist.split(', ')[0] });
    }
    if (!missing.length) return;
    missing.sort((x, y) => (x.year || 0) - (y.year || 0));
    $('#artist-spotify').outerHTML = `<section class="stack" style="gap:14px"><h2 class="section">Bei Spotify, nicht in deiner Sammlung</h2>
      <div class="grid">${missing.map((a) => albumTile(a, a.year || '')).join('')}</div></section>`;
  } catch (e) {
    console.warn('Spotify-Interpret', e);
    const el = current.key === key && $('#artist-spotify');
    if (el) el.innerHTML = '<p class="muted" style="margin:0;font-size:13px">Die Alben bei Spotify kommen beim nächsten Öffnen der Seite.</p>';
  }
}

/** Interpretenseite: Alben bei Tidal, die nicht in der Sammlung (und nicht bei Spotify) sind. */
async function artistFromTidal(name, shown, key) {
  const el = () => current.key === key && $('#artist-tidal');
  try {
    const { albums } = await tidal.artistWithAlbums(name);
    if (current.key !== key) return;
    artistPage.td = albums;
    renderDisco();
    const seen = new Set(shown.map((a) => nTitle(a.title)));
    for (const a of artistPage.sp || []) seen.add(nTitle(a.title));
    const missing = [];
    for (const a of albums) {
      const k = nTitle(a.title);
      if (seen.has(k) || /SINGLE|EP/.test(a.type)) continue;
      seen.add(k);
      missing.push(a);
    }
    if (!missing.length || !el()) return;
    missing.sort((x, y) => (x.year || 0) - (y.year || 0));
    el().innerHTML = `<section class="stack" style="gap:14px"><h2 class="section">Bei Tidal, nicht in deiner Sammlung</h2>
      <div class="grid">${missing.map((a) => tdTile(a, a.year || '')).join('')}</div></section>`;
  } catch (e) {
    console.warn('Tidal-Interpret', e);
    if (el()) el().innerHTML = '<p class="muted" style="margin:0;font-size:13px">Die Alben bei Tidal kommen beim nächsten Öffnen der Seite.</p>';
  }
}

// ---------------------------------------------------------------- Tidal: Album und Playlist

const tdButtons = (kind, id) => `<div class="row" style="margin-top:6px">
  <a class="btn primary" href="${esc(tidal.listenUrl(kind, id))}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>In Tidal abspielen</a>
  ${mobile() ? '' : `<a class="btn" href="${esc(tidal.appUrl(kind, id))}">In der Tidal-App am Mac</a>`}</div>
  <p class="muted td-note">Ganze Lieder spielt nur Tidal selbst. „In Tidal abspielen“ öffnet ${mobile() ? 'die Tidal-App' : 'Tidal im Browser'}, dort spielt alles in voller Länge und Qualität.</p>`;
const tdTrackLink = (t, i, sub) => `<a class="track" href="${esc(tidal.listenUrl('track', t.id))}" target="_blank" rel="noopener"><span class="n">${t.n || i + 1}</span><span class="tt">${esc(t.title)}${sub ? `<span class="ta">${esc(sub)}</span>` : ''}</span><span></span><span class="d">${fmtTime(t.duration)}</span></a>`;

// ---------------------------------------------------------------- Tags bearbeiten (schreibt in die Dateien)

/** Ordner, in denen die Dateien liegen (wie auf der Festplatte), mit Anzahl der Titel. */
function folderList(tr) {
  const n = new Map();
  tr.forEach((t) => { if (t.dir) n.set(t.dir, (n.get(t.dir) || 0) + 1); });
  if (!n.size) return '';
  return `<div class="tag-folders"><span class="muted">${n.size === 1 ? 'Ordner auf dem Server' : `${n.size} Ordner auf dem Server`}:</span>${[...n].map(([d, c]) =>
    `<span class="tag-path">${esc(d)}${n.size > 1 ? ` <span class="muted">(${c} Titel)</span>` : ''}</span>`).join('')}</div>`;
}

const TAG_COMMON = [['album', 'Album'], ['albumartist', 'Album-Interpret'], ['year', 'Jahr'], ['genre', 'Genre']];

async function viewTags(r) {
  const ids = [...new Set(r.arg.split(',').filter(Boolean))];
  const id = ids[0];
  const merge = ids.length > 1;
  content.innerHTML = '<p class="muted">Tags werden gelesen …</p>';
  if (!lib.version) await loadLibrary();
  let parts;
  try { parts = await Promise.all(ids.map((x) => api.albumTags(x))); } catch {
    content.innerHTML = '<p class="muted">Dieses Album gibt es so nicht mehr, vielleicht heißt es nach einer Änderung anders. <a class="link" href="#/alben">Zu den Alben</a></p>';
    return;
  }
  // Bei mehreren Alben: CD-Nummern fortlaufend vergeben (Album 1 → CD 1, Album 2 → CD 2 …)
  // Einzeltitel aus demselben Ordner (Sampler) bleiben auf einer CD und werden durchnummeriert.
  let offset = 0;
  const folderBase = new Map();
  const tr = parts.flatMap((p, i) => {
    const folder = p.tracks[0]?.folder || i;
    const maxDisc = Math.max(1, ...p.tracks.map((t) => +t.disc || 1));
    if (!folderBase.has(folder)) { folderBase.set(folder, offset); offset += maxDisc; }
    const base = folderBase.get(folder);
    return p.tracks.map((t) => ({ ...t, part: i, newDisc: merge ? base + (+t.disc || 1) : t.disc, newTrack: t.track }));
  });
  if (merge) {
    if (offset <= 1) tr.forEach((t) => { if (!t.disc) t.newDisc = t.disc; }); // nur eine CD: keine CD-Nummer nötig
    const byDisc = {};
    tr.forEach((t) => (byDisc[t.newDisc || 1] ||= []).push(t));
    for (const list of Object.values(byDisc)) {
      if (new Set(list.map((t) => +t.track || 0)).size < list.length) {
        list.sort((a, b) => collator.compare(a.file, b.file)).forEach((t, n) => { t.newTrack = n + 1; });
      }
    }
    const order = (t) => (+t.newDisc || 1) * 1000 + (+t.newTrack || 0);
    tr.sort((a, b) => order(a) - order(b));
  }
  const writable = parts.every((p) => p.writable);
  const same = (k) => { const v = new Set(tr.map((t) => t[k] ?? '')); return v.size === 1 ? [...v][0] : null; };
  const common = Object.fromEntries([...TAG_COMMON.map(([k]) => [k, same(k)]), ['compilation', same('compilation')]]);
  const most = (k) => { const c = {}; tr.forEach((t) => { if (t[k]) c[t[k]] = (c[t[k]] || 0) + 1; }); return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || ''; };
  const manyArtists = new Set(tr.map((t) => (t.artist || '').toLowerCase())).size > 2;
  const pre = { ...common };
  if (merge) {
    // Zusammenführen braucht einen gemeinsamen Albumnamen und Album-Interpreten
    pre.album = common.album ?? (lib.byId.get(id)?.title || most('album')).replace(/\s*[([]?\s*(cd|disc|disk)\s*\d+\s*[)\]]?\s*$/i, '');
    pre.albumartist = common.albumartist ?? (manyArtists ? 'Various Artists' : most('albumartist') || most('artist'));
    pre.year = common.year ?? most('year');
    pre.genre = common.genre ?? most('genre');
    if (manyArtists) pre.compilation = 1;
  }
  const multiFormat = new Set(tr.map((t) => t.format)).size > 1;
  const val = (v) => esc(v ?? '');
  const meta = lib.byId.get(id) || {};
  const spImg = meta.imageLarge || meta.image || '';
  const titles = ids.map((x) => lib.byId.get(x)?.title || x);
  content.innerHTML = `<div class="stack tag-edit" style="gap:22px">
    <div class="stack" style="gap:6px">
      <a class="link" href="#/album/${encodeURIComponent(id)}">‹ Zurück zum Album</a>
      <h1 class="album-title" style="margin:0">Tags bearbeiten</h1>
      <p class="muted" style="margin:0">Änderungen werden direkt in die Musikdateien geschrieben, ohne Sicherung. Liedtexte in den Dateien bleiben unverändert.</p>
      ${writable ? '' : '<p class="tag-warn">Der Musikordner ist auf dem Server noch schreibgeschützt. Speichern geht erst, wenn er dort freigegeben ist.</p>'}
      ${folderList(tr)}
      ${merge ? `<p class="tag-merge"><span>Diese ${ids.length} Alben werden beim Speichern zu <b>einem</b> Album zusammengefasst:</span>${titles.map((t, i) => `<span>CD ${i + 1}: ${esc(t)} <button class="link" data-drop="${esc(ids[i])}">entfernen</button></span>`).join('')}</p>` : ''}
    </div>

    <section class="box stack tag-cover" style="gap:12px"><h3>Cover</h3>
      <div class="row" style="gap:16px;align-items:flex-start;flex-wrap:wrap">
        <div class="tag-cover-img" id="tag-cover-img">${coverHtml({ ...meta, id }, 300)}</div>
        <div class="stack" style="gap:8px;min-width:0;flex:1">
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <label class="btn"><input type="file" accept="image/*" id="tag-cover-file" hidden>Bild auswählen …</label>
            <button class="btn" data-cover-src="mb">Von MusicBrainz</button>
            ${spImg.startsWith('https://') ? '<button class="btn" data-cover-src="sp">Von Spotify</button>' : ''}
          </div>
          <label class="check-row"><input type="checkbox" id="tag-cover-embed" checked> Auch in die Musikdateien einbetten</label>
          <span class="muted" style="font-size:12.5px">Das Bild wird als cover.jpg in den Albumordner gelegt (bis 1200 Pixel groß). ${merge ? 'Gilt für das erste Album; nach dem Zusammenführen hier noch einmal für das ganze Album setzen.' : ''}</span>
          <div class="row" style="gap:8px" id="tag-cover-actions" hidden>
            <button class="btn primary" data-cover-save ${writable ? '' : 'disabled'}>Dieses Cover speichern</button>
            <button class="btn" data-cover-cancel>Verwerfen</button>
          </div>
        </div>
      </div>
    </section>

    <section class="box stack" style="gap:12px"><h3>Für alle ${tr.length} Titel</h3>
      <div class="tag-grid">
        ${TAG_COMMON.map(([k, l]) => `<label><span>${l}</span><input data-common="${k}" value="${val(pre[k])}" ${pre[k] === null ? 'placeholder="verschieden (leer lassen = nicht ändern)"' : ''} ${k === 'year' ? 'inputmode="numeric"' : ''} autocomplete="off"></label>`).join('')}
        <label class="check"><input type="checkbox" data-common="compilation" ${pre.compilation ? 'checked' : ''} ${pre.compilation === null ? 'data-mixed="1"' : ''} ${merge && manyArtists ? 'data-touched="1"' : ''}><span>Sampler (verschiedene Interpreten)</span></label>
      </div>
    </section>

    <section class="box stack" style="gap:10px" id="tag-related"><h3>Zu einem Album zusammenfassen</h3>
      <p class="muted" style="margin:0;font-size:13.5px">Für CD-Boxen, die als einzelne Alben erscheinen, oder Sampler, bei denen jeder Titel einzeln steht: Alben dazunehmen, dann speichern.</p>
      <div class="tag-related-list"><span class="muted">Suche Alben im selben Ordner …</span></div>
      <input id="tag-find" placeholder="Anderes Album suchen …" autocomplete="off">
      <div class="tag-find-list"></div>
    </section>

    <section class="stack" style="gap:10px">
      <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px"><h2 class="section" style="margin:0">Titel</h2>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn" data-tag-mb>Titel und Jahr von MusicBrainz eintragen</button>
          <button class="btn" data-tag-num>Nummern 1, 2, 3 … je CD</button>
          <button class="btn" data-tag-aa>Album-Interpret als Interpret</button>
        </div></div>
      <div class="tag-rows">
        <div class="tag-row head"><span>Nr.</span><span>CD</span><span>Titel</span><span>Interpret</span></div>
        ${tr.map((t) => `<div class="tag-row" data-tid="${t.id}">
          <input data-f="track" value="${val(t.newTrack)}" inputmode="numeric" aria-label="Nummer">
          <input data-f="disc" value="${val(t.newDisc)}" inputmode="numeric" aria-label="CD">
          <input data-f="title" value="${val(t.title)}" aria-label="Titel">
          <input data-f="artist" value="${val(t.artist)}" aria-label="Interpret">
          <span class="file" title="${val(t.dir ? `${t.dir}/${t.file}` : t.file)}">${multiFormat ? `<b>${esc(t.format)}</b> · ` : ''}${t.dir ? `<span class="dir">${esc(t.dir)}/</span>` : ''}${esc(t.file)}</span>
        </div>`).join('')}
      </div>
    </section>
    <div class="row tag-save" style="gap:10px;flex-wrap:wrap">
      <button class="btn primary" data-tag-save ${writable ? '' : 'disabled'}>${merge ? 'Zusammenfassen und in Dateien speichern' : 'In Dateien speichern'}</button>
      <a class="btn" href="#/album/${encodeURIComponent(id)}">Abbrechen</a>
      <span class="muted" data-tag-count></span>
    </div>
  </div>`;
  const root = content.querySelector('.tag-edit');
  const go = (list) => { location.hash = '#/tags/' + list.map(encodeURIComponent).join(','); };

  // ---- Zusammenfassen
  $$('[data-drop]', root).forEach((b) => { b.onclick = () => go(ids.filter((x) => x !== b.dataset.drop)); });
  const relItem = (a) => `<div class="tag-rel"><span><b>${esc(a.title)}</b>${a.same_title ? ' <span class="tag-same">gleicher Albumname</span>' : ''} <span class="muted">${esc([a.artist, a.year, a.count ? `${a.count} Titel` : ''].filter(Boolean).join(' · '))}</span>${a.path || a.folder ? `<span class="tag-path">${esc(a.path || a.folder)}</span>` : ''}</span>
    <button class="btn" data-add="${esc(a.id)}">Dazunehmen</button></div>`;
  const bindAdd = (el) => $$('[data-add]', el).forEach((b) => { b.onclick = () => go([...ids, b.dataset.add]); });
  Promise.all(ids.map((x) => api.albumRelated(x).catch(() => ({ albums: [] })))).then((res) => {
    const seen = new Set(ids);
    const list = res.flatMap((x) => x.albums).filter((a) => !seen.has(a.id) && seen.add(a.id));
    const el = root.querySelector('.tag-related-list');
    if (!el) return;
    const sameDir = list.filter((a) => a.same);
    el.innerHTML = list.length
      ? `${sameDir.length > 1 ? `<button class="btn" data-add-all>Alle ${sameDir.length} aus demselben Ordner dazunehmen</button>` : ''}${list.map(relItem).join('')}`
      : '<span class="muted">Im selben Ordner liegen keine weiteren Alben, und kein anderes Album heißt genauso.</span>';
    bindAdd(el);
    el.querySelector('[data-add-all]')?.addEventListener('click', () => go([...ids, ...sameDir.map((a) => a.id)]));
  });
  const find = root.querySelector('#tag-find');
  find.addEventListener('input', () => {
    const q = find.value.trim().toLowerCase();
    const el = root.querySelector('.tag-find-list');
    if (q.length < 2) { el.innerHTML = ''; return; }
    const hits = lib.local.filter((a) => !ids.includes(a.id) && `${a.title} ${a.artist}`.toLowerCase().includes(q)).slice(0, 8);
    el.innerHTML = hits.map((a) => relItem({ id: a.id, title: a.title, artist: a.artist, year: a.year, count: a.tracks })).join('') || '<span class="muted">Nichts gefunden.</span>';
    bindAdd(el);
  });

  // ---- Cover
  let coverJob = null;
  const coverBox = root.querySelector('#tag-cover-img');
  const coverActions = root.querySelector('#tag-cover-actions');
  const showCover = (src, job) => {
    coverJob = job;
    coverBox.innerHTML = `<img class="cover" src="${esc(src)}" alt="">`;
    coverActions.hidden = false;
  };
  root.querySelector('#tag-cover-file').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) showCover(URL.createObjectURL(f), { blob: f });
  });
  $$('[data-cover-src]', root).forEach((b) => {
    b.onclick = () => (b.dataset.coverSrc === 'sp' ? showCover(spImg, { url: spImg })
      : (b.disabled = true, api.mbPreview(id).then((p) => {
        b.disabled = false;
        if (!p.found || !p.cover_url) return toast('Bei MusicBrainz gibt es für dieses Album kein Cover.');
        showCover(p.cover_url, { source: 'mb' });
      }).catch((e) => { b.disabled = false; toast('MusicBrainz: ' + e.message); })));
  });
  root.querySelector('[data-cover-cancel]').onclick = () => { coverJob = null; coverActions.hidden = true; coverBox.innerHTML = coverHtml({ ...meta, id }, 300); };
  root.querySelector('[data-cover-save]').onclick = async (e) => {
    if (!coverJob) return;
    e.target.disabled = true; e.target.textContent = 'Wird gespeichert …';
    try {
      const res = await api.setCover(id, coverJob, root.querySelector('#tag-cover-embed').checked);
      lib.version = null; await loadLibrary();
      toast(res.errors.length ? `Cover gespeichert, aber nicht in allen Dateien: ${res.errors[0]}` : 'Cover gespeichert.');
      coverJob = null; coverActions.hidden = true;
      coverBox.innerHTML = coverHtml({ ...lib.byId.get(res.album_id), id: res.album_id }, 300);
    } catch (err) { toast('Cover speichern ging nicht: ' + err.message); }
    e.target.disabled = false; e.target.textContent = 'Dieses Cover speichern';
  };

  // ---- Tags
  const changes = () => {
    const out = {};
    const put = (tid, k, v) => { (out[tid] ||= {})[k] = v; };
    for (const [k] of TAG_COMMON) {
      const v = root.querySelector(`[data-common="${k}"]`).value.trim();
      if (common[k] === null && !v) continue; // verschieden und nichts eingetragen: so lassen
      for (const t of tr) if (String(t[k] ?? '') !== v) put(t.id, k, v);
    }
    const cb = root.querySelector('[data-common="compilation"]');
    if (!(cb.dataset.mixed && !cb.dataset.touched)) for (const t of tr) if (!!t.compilation !== cb.checked) put(t.id, 'compilation', cb.checked ? 1 : '');
    $$('.tag-row[data-tid]', root).forEach((row) => {
      const t = tr.find((x) => String(x.id) === row.dataset.tid);
      $$('[data-f]', row).forEach((inp) => { const v = inp.value.trim(); if (String(t[inp.dataset.f] ?? '') !== v) put(t.id, inp.dataset.f, v); });
    });
    return out;
  };
  const count = () => {
    const n = Object.keys(changes()).length;
    root.querySelector('[data-tag-count]').textContent = n ? `${n} ${n === 1 ? 'Datei wird' : 'Dateien werden'} geändert` : 'Noch nichts geändert';
  };
  root.addEventListener('input', (e) => { if (e.target.id !== 'tag-find') count(); });
  root.querySelector('[data-common="compilation"]').addEventListener('change', (e) => { e.target.dataset.touched = '1'; count(); });
  // MusicBrainz: Werte nur in die Felder eintragen; in die Dateien kommen sie erst mit "In Dateien speichern"
  root.querySelector('[data-tag-mb]').onclick = async (e) => {
    const b = e.currentTarget;
    b.disabled = true; b.textContent = 'MusicBrainz wird gefragt …';
    try {
      const p = await api.mbPreview(id, true);
      if (!p.found) return toast(p.error || 'Dieses Album wurde bei MusicBrainz nicht gefunden.');
      const set = (inp, v) => {
        if (!inp || v === undefined || v === null || v === '' || inp.value.trim() === String(v)) return 0;
        inp.value = v; inp.classList.add('mb-filled'); return 1;
      };
      let n = 0;
      const multiDisc = new Set(Object.values(p.fixes || {}).map((f) => f.disc || 1)).size > 1;
      $$('.tag-row[data-tid]', root).forEach((row) => {
        const f = (p.fixes || {})[row.dataset.tid];
        if (!f) return;
        n += set(row.querySelector('[data-f="title"]'), f.title);
        n += set(row.querySelector('[data-f="artist"]'), f.artist);
        n += set(row.querySelector('[data-f="track"]'), f.track);
        if (multiDisc) n += set(row.querySelector('[data-f="disc"]'), f.disc);
      });
      if (p.year) n += set(root.querySelector('[data-common="year"]'), p.year);
      count();
      const warn = p.count_match ? '' : ` Achtung: MusicBrainz hat ${p.count_mb} Titel, du hast ${p.count_local}. Bitte die Reihenfolge prüfen.`;
      toast((n ? `${n} Felder von MusicBrainz eingetragen (farbig markiert). Bitte prüfen und dann „In Dateien speichern“.`
        : 'Die Daten stimmen schon mit MusicBrainz überein.') + warn);
    } catch (err) { toast('MusicBrainz: ' + err.message); }
    finally { b.disabled = false; b.textContent = 'Titel und Jahr von MusicBrainz eintragen'; }
  };
  root.querySelector('[data-tag-num]').onclick = () => {
    const per = {};
    $$('.tag-row[data-tid]', root).forEach((row) => {
      const disc = row.querySelector('[data-f="disc"]').value.trim() || '1';
      per[disc] = (per[disc] || 0) + 1;
      row.querySelector('[data-f="track"]').value = per[disc];
    });
    count();
  };
  root.querySelector('[data-tag-aa]').onclick = () => {
    const aa = root.querySelector('[data-common="albumartist"]').value.trim();
    if (!aa) return toast('Erst oben einen Album-Interpreten eintragen.');
    $$('[data-f="artist"]', root).forEach((i) => { i.value = aa; });
    count();
  };
  count();
  root.querySelector('[data-tag-save]').onclick = async (e) => {
    if (merge && (!root.querySelector('[data-common="album"]').value.trim() || !root.querySelector('[data-common="albumartist"]').value.trim())) {
      return toast('Zum Zusammenfassen bitte Album und Album-Interpret eintragen.');
    }
    const c = changes();
    if (!Object.keys(c).length) return toast('Es gibt noch nichts zu speichern.');
    const label = e.target.textContent;
    e.target.disabled = true; e.target.textContent = 'Wird gespeichert …';
    try {
      const res = await api.writeTags(c);
      lib.version = null;
      await loadLibrary();
      toast(res.errors.length ? `${res.written} Dateien gespeichert, ${res.errors.length} nicht: ${res.errors[0]}` : `${res.written} ${res.written === 1 ? 'Datei' : 'Dateien'} gespeichert.`);
      location.hash = '#/album/' + encodeURIComponent(res.album_id || id);
    } catch (err) {
      toast('Speichern ging nicht: ' + err.message);
      e.target.disabled = false; e.target.textContent = label;
    }
  };
}

async function viewTidalAlbum(r) {
  if (!tidal.isConnected()) { content.innerHTML = `<h1 class="page">Tidal</h1>${tidalPrompt('Alben von Tidal')}`; return; }
  content.innerHTML = '<p class="muted">Lädt …</p>';
  const a = await tidal.album(r.arg);
  if (current.key !== r.key) return;
  const artist = a.artist.split(', ')[0];
  const local = lib.albums.find((x) => !x.id.startsWith('sp:') && spotify.norm(x.artist) === spotify.norm(artist) && nTitle(x.title) === nTitle(a.title));
  const multiDisc = new Set(a.tracks.map((t) => t.disc)).size > 1;
  content.innerHTML = `<div class="stack" style="gap:28px;min-width:0">
      <div class="album-head">${coverHtml(a, 600)}
        <div class="stack" style="gap:10px;min-width:0">
          <span class="kicker">Album bei Tidal</span>
          <h1 class="album-title">${esc(a.title)}</h1>
          ${artist ? `<a class="album-artist" href="#/interpret/${encodeURIComponent(artist)}">${esc(a.artist)}</a>` : ''}
          <span class="muted">${[a.year, a.quality, `${a.tracks.length} Titel`, fmtDuration(a.tracks.reduce((s, t) => s + (t.duration || 0), 0))].filter(Boolean).map(esc).join(' · ')}</span>
          ${tdButtons('album', a.tidalId)}
          ${local ? `<a class="link" href="#/album/${encodeURIComponent(local.id)}">Hast du auch als ${esc(local.formats.filter((f) => f !== 'Spotify').join(' + ') || 'Spotify')}</a>` : ''}
        </div>
      </div>
      <div class="tracks">${a.tracks.map((t, i) => `${multiDisc && (i === 0 || a.tracks[i - 1].disc !== t.disc) ? `<div class="disc">CD ${t.disc}</div>` : ''}${tdTrackLink(t, i)}`).join('')}</div>
    </div>`;
}

async function viewTidalPlaylist(r) {
  if (!tidal.isConnected()) { content.innerHTML = `<h1 class="page">Tidal</h1>${tidalPrompt('Playlists von Tidal')}`; return; }
  content.innerHTML = '<p class="muted">Lädt …</p>';
  const p = await tidal.playlist(r.arg);
  if (current.key !== r.key) return;
  content.innerHTML = `<div class="stack" style="gap:28px;min-width:0">
      <div class="album-head">${coverHtml({ id: 'tdpl:' + p.id, title: p.name, artist: 'Tidal', image: p.image }, 600)}
        <div class="stack" style="gap:10px;min-width:0">
          <span class="kicker">Playlist bei Tidal</span>
          <h1 class="album-title">${esc(p.name)}</h1>
          ${p.description ? `<span class="muted">${esc(p.description)}</span>` : ''}
          <span class="muted">${p.tracks.length} Titel · ${fmtDuration(p.tracks.reduce((s, t) => s + (t.duration || 0), 0))}</span>
          ${tdButtons('playlist', p.id)}
        </div>
        ${STAGE}
      </div>
      <div class="tracks">${p.tracks.map((t, i) => tdTrackLink(t, i, [t.artist, t.album].filter(Boolean).join(' · '))).join('')}</div>
    </div>`;
  mountStage(coverSrc({ id: 'tdpl:' + p.id, image: p.image }, 600));
}

function tidalPrompt(what) {
  if (!tidal.configured()) return `<div class="empty">${what} brauchen die Tidal-Anbindung. Auf dem Server ist aber noch keine Tidal-Client-ID eingetragen (Datei <code>.env</code>, Eintrag <code>TIDAL_CLIENT_ID</code>).</div>`;
  if (!tidal.secureOk()) return `<div class="empty">${what} gehen nur über die sichere Adresse, die mit <code>https://</code> beginnt und auf <code>.ts.net</code> endet.</div>`;
  return `<div class="empty">Verbinde BulldogBeats einmal mit deinem Tidal-Konto.<br><br><button class="btn primary" data-td-login>Mit Tidal verbinden</button></div>`;
}

// ---------------------------------------------------------------- Suche

let searchTimer;
function onSearchInput(value) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const target = `#/suche?q=${encodeURIComponent(value)}`;
    if (current.view === 'suche') { history.replaceState(null, '', target); current.key = target.slice(1); viewSearch(parseHash()); }
    else location.hash = target;
  }, 260);
}

const trackRow = (t) => `<button class="track" data-id="${esc(t.id)}"><span class="n"></span><span class="tt">${esc(t.title)}<span class="ta">${artistLinks(t.artist)} · ${esc(t.album || '')}</span></span>${menuBtn(t.id)}<span class="d">${fmtTime(t.duration)}</span></button>`;

async function viewSearch(r) {
  const q = r.params.get('q') || '';
  const key = r.key;
  if (!mobile() && document.activeElement !== $('#search')) $('#search').value = q;
  const box = `<div class="mobile-search" style="margin-bottom:18px"><label class="searchbox"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
    <input id="msearch" type="search" placeholder="Alben, Interpreten, Titel" value="${esc(q)}" autocomplete="off" aria-label="Suchen"></label></div>`;
  if (!q.trim()) {
    content.innerHTML = `${box}<h1 class="page">Suche</h1><p class="muted">Tippe einen Interpreten, ein Album oder einen Titel ein. ${mobile() ? '' : 'Mit ⌘F kommst du jederzeit ins Suchfeld.'}</p>`;
    bindMobileSearch();
    return;
  }
  const spQuery = spotify.isConnected() ? spotify.search(q).catch((e) => ({ error: e.message })) : Promise.resolve(null);
  const tdQuery = tidal.isConnected() ? tidal.search(q).catch((e) => ({ error: e.message })) : Promise.resolve(null);
  const [res, sp, td] = await Promise.all([api.search(q), spQuery, tdQuery, lib.version ? null : loadLibrary()]);
  if (current.key !== key) return;
  const norm = (s) => String(s).toLocaleLowerCase('de').normalize('NFD').replace(/\p{M}/gu, '');
  const nq = norm(q);
  const names = new Set(lib.albums.map((a) => a.artist).filter((n) => n !== VA && nq.split(/\s+/).every((w) => norm(n).includes(w))));
  for (const ar of sp?.artists?.items ?? []) if (ar) names.add(ar.name);
  for (const ar of td?.artists ?? []) names.add(ar.name);
  const artists = [...names].slice(0, 14);

  const tracksById = new Map();
  const group = (fmt, al, tr, note = '') => {
    tr.forEach((t) => { tracksById.set(String(t.id), t); remember(t); });
    if (!al.length && !tr.length && !note) return '';
    return `<section class="result-group">
      <div class="row"><span class="group-badge badge ${fmt}">${fmt}</span><span class="muted" style="font-size:13px">${note || `${al.length} ${al.length === 1 ? 'Album' : 'Alben'} · ${tr.length} Titel`}</span></div>
      ${al.length || tr.length ? `<div class="result-cols">
        <div class="grid">${al.slice(0, 12).map((a) => albumTile(a)).join('')}</div>
        <div class="tracks">${tr.map(trackRow).join('')}</div>
      </div>` : ''}</section>`;
  };
  let spGroup = '';
  if (sp?.error) spGroup = group('Spotify', [], [], 'Spotify antwortet gerade nicht: ' + sp.error);
  else if (sp) {
    const al = (sp.albums?.items ?? []).filter(Boolean).map((s) => { const x = spotify.toAlbum(s); return lib.byKey.get(keyOf(x)) || x; });
    spGroup = group('Spotify', al, (sp.tracks?.items ?? []).filter(Boolean).map((t) => spotify.toTrack(t)));
  }
  const local = (fmt) => group(fmt, res.albums.filter((a) => a.formats.includes(fmt)).map((a) => lib.byId.get(a.id) || a), res.tracks.filter((t) => t.format === fmt).slice(0, 12));
  let tdGroup = '';
  if (td?.error) tdGroup = group('Tidal', [], [], 'Tidal antwortet gerade nicht: ' + td.error);
  else if (td?.albums?.length) tdGroup = `<section class="result-group">
      <div class="row"><span class="group-badge badge Tidal">Tidal</span><span class="muted" style="font-size:13px">${td.albums.length} ${td.albums.length === 1 ? 'Album' : 'Alben'}</span></div>
      <div class="grid">${td.albums.map((a) => tdTile(a)).join('')}</div></section>`;
  const body = [spGroup, local('FLAC'), local('MP3'), tdGroup].join('');
  const order = [spotify.isConnected() ? 'Spotify, dann FLAC, dann MP3' : 'FLAC, dann MP3 (Spotify ist nicht verbunden)', tidal.isConnected() ? ', dann Tidal' : ''].join('');
  content.innerHTML = `${box}<div class="stack" style="gap:30px">
    <div class="stack" style="gap:6px"><h1 class="page" style="font-size:30px">Ergebnisse für „${esc(q)}“</h1>
      <span class="muted">Reihenfolge: ${order}. Alle Treffer werden gezeigt.</span></div>
    ${artists.length ? `<section class="result-group"><h2 class="section" style="font-size:18px">Interpreten</h2><div class="chips">${artists.map((n) => `<a class="chip" href="#/interpret/${encodeURIComponent(n)}">${esc(n)}</a>`).join('')}</div></section>` : ''}
    ${body || (artists.length ? '' : '<p class="muted">Nichts gefunden.</p>')}
  </div>`;
  $$('.track', content).forEach((b) => b.addEventListener('click', () => {
    const t = tracksById.get(b.dataset.id);
    if (t) player.playList([t], 0);
  }));
  bindMobileSearch();
  markPlaying();
}

function bindMobileSearch() {
  const m = $('#msearch');
  if (!m) return;
  m.addEventListener('input', () => onSearchInput(m.value));
  if (mobile() && !m.value) m.focus();
}

// ---------------------------------------------------------------- Wiedergabe

const albumFor = (t) => lib.byId.get(t.album_id) || { id: t.album_id, title: t.album || '', artist: t.albumArtist || t.artist, image: t.image, imageLarge: t.imageLarge };
const spotifyTarget = () => (spotify.playbackMode() === 'connect' ? `Spotify-App auf ${spotify.chosenDevice()?.name || 'deinem Gerät'}` : 'auf diesem Gerät');

function viewPlayer(r) {
  const tab = r.params.get('tab') || 'lyrics';
  const t = player.current;
  if (t) remember(t);
  if (!t) {
    content.innerHTML = `<div class="empty"><strong>Gerade läuft nichts.</strong><br>Wähle ein Album und tippe auf „Abspielen“.</div>`;
    return;
  }
  const album = albumFor(t);
  const tabs = [['lyrics', 'Liedtext'], ['queue', 'Warteschlange'], ['info', 'Über das Lied']];
  const pane = {
    lyrics: () => `<div class="lyrics" id="lyrics"><p class="muted lyr-note">Liedtext wird gesucht …</p></div>`,
    queue: () => `<div>${player.upcoming().map(({ track: q, orderPos }, k) => `<button class="queue-item${k === 0 ? ' current' : ''}" data-pos="${orderPos}">
        ${coverHtml(albumFor(q), 120)}
        <span class="qt"><b>${esc(q.title)}</b><span>${artistLinks(q.artist)} · ${esc(q.album || '')}</span></span>
        <span class="badge ${esc(q.format)}">${esc(q.format)}</span><span class="muted">${fmtTime(q.duration)}</span></button>`).join('')}</div>`,
    info: () => `<div class="stack" style="gap:12px;max-width:620px"><p style="margin:0;line-height:1.6">${esc(t.title)} von ${esc(t.artist)}${t.album ? `, aus „${esc(t.album)}“` : ''}${t.year ? ` (${t.year})` : ''}.</p>
      ${wikiLinks(`${t.title} ${t.artist}`)}${songRefs(t.artist, t.title)}</div>`,
  };
  const where = t.source === 'spotify'
    ? `${spotify.playbackMode() === 'connect' ? `<button class="link" data-device>${esc(spotifyTarget())}</button>` : esc(spotifyTarget())}`
    : `${esc(sourceLabel(t.format, [t]))} · auf diesem Gerät`;
  content.innerHTML = `<div class="np">
    <div class="np-left">
      ${mobile() ? `<button class="icon-btn" data-close aria-label="Wiedergabe schließen" style="width:44px;height:44px"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9l7 7 7-7"/></svg></button>` : ''}
      ${coverHtml(album, 1200)}
      <div class="stack" style="gap:4px">
        <span class="np-title">${esc(t.title)}</span>
        <span style="font-size:16px;font-weight:600">${artistLinks(t.artist)}</span>
        ${t.album_id ? `<a href="#/album/${encodeURIComponent(t.album_id)}" class="muted">${esc(t.album || '')}${t.year ? ' · ' + t.year : ''}</a>` : ''}
      </div>
      <div class="row"><span class="badge ${esc(t.format)}">${esc(t.format)}</span><span class="muted" style="font-size:12.5px">${where}</span>
        <button class="link" data-tmenu="${esc(t.id)}" style="margin-left:auto">＋ Zur Playlist</button></div>
      ${t.source !== 'spotify' && soundSupported ? `<a class="muted sound-link" href="#/klang">Klang: ${{ auto: 'Lautstärke angeglichen', track: 'Lautstärke je Titel', album: 'Lautstärke je Album', off: 'ohne Angleich' }[player.sound.rg]}${player.sound.xf ? ` · ${player.sound.xf} s Überblenden` : ''}</a>` : ''}
      <div class="np-controls">
        <div class="pb-progress" style="max-width:none"><span data-cur>0:00</span><input type="range" min="0" max="1000" value="0" data-seek aria-label="Position im Titel"><span data-dur>0:00</span></div>
        <div class="buttons">
          <button class="icon-btn" data-prev aria-label="Vorheriger Titel"><svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M6 5h2v14H6zM20 5v14L9 12z"/></svg></button>
          <button class="play-btn" data-play aria-label="Wiedergabe"></button>
          <button class="icon-btn" data-next aria-label="Nächster Titel"><svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M16 5h2v14h-2zM4 5v14l11-7z"/></svg></button>
        </div>
      </div>
    </div>
    <div class="stack" style="gap:18px;min-width:0">
      <div class="seg" role="group" aria-label="Bereich">${tabs.map(([k, l]) => `<button data-tab="${k}" aria-pressed="${k === tab}">${l}</button>`).join('')}</div>
      ${pane[tab]()}
    </div></div>`;
  $$('[data-tab]', content).forEach((b) => b.addEventListener('click', () => history.replaceState(null, '', `#/wiedergabe?tab=${b.dataset.tab}`) || viewPlayer(parseHash())));
  $$('[data-pos]', content).forEach((b) => b.addEventListener('click', () => player.jump(+b.dataset.pos)));
  content.querySelector('[data-close]')?.addEventListener('click', () => history.length > 1 ? history.back() : (location.hash = '#/alben'));
  content.querySelector('[data-device]')?.addEventListener('click', pickDevice);
  content.querySelector('[data-prev]').onclick = () => player.prev();
  content.querySelector('[data-next]').onclick = () => player.next();
  content.querySelector('[data-play]').onclick = () => player.toggle();
  bindSeek(content.querySelector('[data-seek]'));
  updatePlayState();
  updateTime();
  if (tab === 'lyrics') loadLyrics(t);
}

// ---------------------------------------------------------------- Liedtexte

const lyricsCache = new Map();
const langName = (l) => { try { return new Intl.DisplayNames(['de'], { type: 'language' }).of(l); } catch { return l; } };
const showDe = () => store.get('lyricsDe', true);

/** Zeilen wie auf dem Server: Kopfzeilen weglassen, Zeitmarken abtrennen. */
function lyricLines(d) {
  if (!d.synced) return d.plain.split('\n').map((text) => ({ t: null, text: text.trim() }));
  return d.synced.split('\n').filter((l) => !/^\s*\[[a-z]+:/i.test(l)).map((l) => {
    const m = l.match(/^\s*\[(\d+):(\d+(?:[.:]\d+)?)\]/);
    return { t: m ? +m[1] * 60 + parseFloat(m[2].replace(':', '.')) : null, text: l.replace(/^\s*(\[\d+:[\d.:]+\]\s*)+/, '').trim() };
  });
}

async function loadLyrics(t) {
  const box = content.querySelector('#lyrics');
  if (!box) return;
  const still = () => player.current?.id === t.id && content.contains(box);
  let d = lyricsCache.get(t.id);
  if (!d) {
    d = await api.lyrics({ artist: t.artist, title: t.title, album: t.album || '', duration: Math.round(t.duration || 0), track: t.source === 'spotify' ? '' : t.id })
      .catch(() => ({ found: false, error: 'Der Liedtext ließ sich gerade nicht laden.' }));
    if (!d.error) lyricsCache.set(t.id, d);
  }
  if (!still()) return;
  if (!d.found || (!d.plain && d.instrumental)) {
    box.innerHTML = `<p class="muted lyr-note">${esc(d.error || (d.instrumental ? 'Ein Instrumentalstück, ohne Text.' : 'Für dieses Lied ist kein Liedtext bekannt.'))}</p>`;
    return;
  }
  const lines = lyricLines(d);
  const draw = (tr) => {
    const de = showDe() && Array.isArray(tr?.lines) ? tr.lines : null;
    const lang = tr?.lang ? langName(tr.lang) : '';
    const toggle = tr?.lines ? `<button class="link" data-de>${showDe() ? 'Übersetzung ausblenden' : 'Deutsche Übersetzung zeigen'}</button>` : '';
    const state = tr === undefined ? 'Übersetzung wird geholt …' : tr?.error ? esc(tr.error) : '';
    box.toggleAttribute('data-synced', !!d.synced);
    box.innerHTML = `<div class="lyr-head muted">Originaltext${lang ? ' · ' + esc(lang) : ''}${d.source === 'Datei' ? ' · aus der Datei' : ''} ${toggle}<span>${state}</span></div>
      ${lines.map((l, i) => l.text ? `<div class="line"${l.t != null ? ` data-t="${l.t}"` : ''}>${esc(l.text)}${de?.[i] ? `<span class="de">${esc(de[i])}</span>` : ''}</div>` : '<div class="gap"></div>').join('')}
      ${showDe() && tr?.lines?.block ? `<div class="lyr-block"><div class="lyr-head muted">Deutsche Übersetzung</div>${esc(tr.lines.block).replace(/\n/g, '<br>')}</div>` : ''}
      <p class="muted lyr-src">Liedtext: ${d.source === 'Datei' ? 'aus der Musikdatei' : 'LRCLIB'}${tr?.lines ? ' · Übersetzung: Google Übersetzer' : ''}</p>`;
    box.querySelector('[data-de]')?.addEventListener('click', () => { store.set('lyricsDe', !showDe()); draw(tr); });
    $$('.line[data-t]', box).forEach((el) => el.addEventListener('click', () => { const { dur } = player.time(); if (dur) player.seekFraction(+el.dataset.t / dur); }));
    lastLyric = null;
    updateLyric();
  };
  draw(d.trans);
  if (d.trans) return;
  const tr = await api.lyricsDe(t.artist, t.title).catch(() => ({ error: 'Die Übersetzung ließ sich gerade nicht laden.' }));
  if (!tr.error) d.trans = tr;
  if (still()) draw(tr);
}

let lastLyric = null;
function updateLyric() {
  const box = content.querySelector('#lyrics[data-synced]');
  if (!box) return;
  const { pos } = player.time();
  let now = null;
  for (const el of box.querySelectorAll('.line[data-t]')) { if (+el.dataset.t <= pos + 0.3) now = el; else break; }
  if (now === lastLyric) return;
  lastLyric?.classList.remove('now');
  now?.classList.add('now');
  lastLyric = now;
  if (now && !box.matches(':hover')) now.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// ---------------------------------------------------------------- Bühne: das laufende Lied im Kopf der Playlist-Seite
// Füllt die freie Fläche rechts neben dem Playlist-Titel (Jürgen 06.12.2026, Variante „Alles umschaltbar“):
// vier Ansichten per Knopf – Bildershow des Künstlers, Equalizer, Welle, Plattenspieler –, dazu immer das
// bewegte Cover und die mitlaufende Liedzeile mit Übersetzung (in Pausen Eckdaten zum Interpreten).
// Equalizer, Welle und Takt-Puls folgen bei FLAC/MP3 der echten Musik; Spotify gibt den Ton nicht heraus,
// dort laufen sie nachgeahmt.

const STAGE = '<div class="stage" id="stage"></div>';
const STAGE_MODES = [
  ['show', 'Bildershow', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 16l5-5 4 4 3-3 6 6"/></svg>'],
  ['eq', 'Equalizer', '<svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><rect x="4" y="10" width="3" height="10"/><rect x="10.5" y="4" width="3" height="16"/><rect x="17" y="13" width="3" height="7"/></svg>'],
  ['wave', 'Welle', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12c2-6 4-6 6 0s4 6 6 0 4-6 6 0"/></svg>'],
  ['disc', 'Plattenspieler', '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>'],
];
const AUTO_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h11l-3-3M20 17H9l3 3"/></svg>';
const stageInfo = new Map();
const stagePics = new Map();
let stageFallback = '';
let stageOnly = null; // Albumseite: Bühne nur zeigen, wenn ein Titel dieses Albums läuft
let stageKey = '';
let stageLines = null;
let stageLast = -2;
let stageSlide = 0;
let stageSlideTimer = null;
let stageRaf = 0;
let stageMode = store.get('stageMode', 'show');
let stageAuto = store.get('stageAuto', false);
const stageBuf = new Uint8Array(128);

const mainArtist = (a) => String(a || '').split(/\s*(?:,|;|\bfeat\.?|\bft\.|\bfeaturing\b)\s*/i)[0].trim();

function mountStage(fallback, only) {
  stageFallback = fallback || '';
  stageOnly = only || null;
  stageKey = '';
  const el = content.querySelector('#stage');
  if (!el) return;
  el.addEventListener('click', (e) => {
    const m = e.target.closest('[data-stage-mode]');
    if (m) {
      e.stopPropagation();
      if (m.dataset.stageMode === 'auto') { stageAuto = !stageAuto; store.set('stageAuto', stageAuto); }
      else { stageMode = m.dataset.stageMode; store.set('stageMode', stageMode); stageAuto = false; store.set('stageAuto', false); }
      if (stageMode === 'eq' || stageMode === 'wave') player.wantViz(true);
      stageKey = '';
      renderStage();
      return;
    }
    if (e.target.closest('a') || !player.current) return;
    location.hash = '#/wiedergabe';
  });
  renderStage();
}

/** Bei „Wechselnd“ jedes Lied eine andere Ansicht, fest am Titel hängend (gleiches Lied = gleiche Ansicht). */
function stageModeFor(t) {
  if (!stageAuto || !t) return stageMode;
  let h = 0;
  for (const c of String(t.id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return STAGE_MODES[h % STAGE_MODES.length][0];
}

function renderStage() {
  const el = content.querySelector('#stage');
  if (!el) { stopStageLoop(); return; }
  const t = player.current;
  const off = !!stageOnly && !(t && stageOnly(t));
  el.hidden = off;
  el.closest('.album-layout')?.classList.toggle('has-stage', !off);
  if (off) {
    if (stageKey !== 'off') { stageKey = 'off'; stageLines = null; stopStageLoop(); el.innerHTML = ''; }
    return;
  }
  const key = t ? String(t.id) : 'idle';
  if (key === stageKey) { stageState(); return; }
  stageKey = key;
  stageLines = null;
  stageLast = -2;
  stageSlide = 0;
  clearInterval(stageSlideTimer);
  if (!t) {
    stopStageLoop();
    el.dataset.mode = 'idle';
    el.innerHTML = `<div class="stage-bg">${stageFallback ? `<img src="${esc(stageFallback)}" alt="" onerror="this.remove()">` : ''}</div>
      <div class="stage-inner"><div class="stage-body"><span class="stage-kicker">Bühne frei</span>
        <span class="stage-title">Hier erscheint das laufende Lied</span>
        <span class="stage-sub stage-wrap">mit bewegtem Cover, mitlaufendem Liedtext samt Übersetzung, Künstlerbildern, Equalizer oder Plattenspieler. Einfach auf „Abspielen“ tippen.</span></div></div>`;
    stageState();
    return;
  }
  const mode = stageModeFor(t);
  if (mode === 'eq' || mode === 'wave') player.wantViz(false);
  const album = albumFor(t);
  const src = coverSrc(album, 600);
  const artist = mainArtist(t.artist);
  el.dataset.mode = mode;
  const front = mode === 'disc'
    ? `<div class="stage-art"><div class="stage-disc" aria-hidden="true"><span></span></div><div class="stage-beat">${coverHtml(album, 600)}</div></div>`
    : `<div class="stage-float"><div class="stage-beat">${coverHtml(album, 600)}</div></div>`;
  el.innerHTML = `<div class="stage-bg">${src ? `<img src="${esc(src)}" alt="" onerror="this.remove()">` : ''}</div>
    ${mode === 'show' ? '<div class="stage-show"></div>' : ''}
    ${mode === 'wave' ? '<canvas class="stage-osc" aria-hidden="true"></canvas>' : ''}
    ${mode === 'eq' ? `<div class="stage-eqw" aria-hidden="true">${'<i></i>'.repeat(48)}</div>` : ''}
    <div class="stage-inner" role="link" tabindex="0" aria-label="Zur Wiedergabe">
      ${front}
      <div class="stage-body">
        <div class="stage-top"><span class="stage-kicker">Jetzt läuft</span><span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span></div>
        <span class="stage-title">${esc(t.title)}</span>
        <span class="stage-sub">${artist ? `<a href="#/interpret/${encodeURIComponent(artist)}">${esc(t.artist)}</a>` : esc(t.artist || '')}${t.album ? ` · ${esc(t.album)}` : ''}${t.year ? ` · ${t.year}` : ''}</span>
        <div class="stage-live">
          <div class="stage-lyric" hidden><span class="cur"></span><span class="de"></span><span class="nxt"></span></div>
          <div class="stage-facts"></div>
        </div>
      </div>
    </div>
    <div class="stage-modes" role="group" aria-label="Ansicht der Bühne">
      ${STAGE_MODES.map(([k, l, icon]) => `<button data-stage-mode="${k}" title="${l}" aria-label="${l}" aria-pressed="${!stageAuto && stageMode === k}">${icon}</button>`).join('')}
      <button data-stage-mode="auto" title="Mit jedem Lied wechseln" aria-label="Mit jedem Lied wechseln" aria-pressed="${stageAuto}">${AUTO_ICON}</button>
    </div>
    <div class="stage-prog"><span></span></div>`;
  el.querySelector('.stage-inner').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.target.closest('a')) location.hash = '#/wiedergabe'; });
  stageState();
  stageFacts(t, artist);
  stageLyrics(t);
  if (mode === 'show') stageShow(t, artist, album);
  if (mode === 'eq' || mode === 'wave' || mode === 'disc' || mode === 'show') startStageLoop();
}

function stageState() {
  const el = content.querySelector('#stage');
  if (el) el.dataset.state = !player.current ? 'idle' : player.playing ? 'playing' : 'paused';
}

/** Bildershow: Fotos des Künstlers (Spotify, Wikipedia), dazu Cover seiner Alben; sanft überblendet. */
async function stageShow(t, artist, album) {
  let pics = stagePics.get(artist);
  if (!pics) {
    const [sp, info] = await Promise.all([
      spotify.isConnected() ? spotify.artistWithAlbums(artist).catch(() => null) : null,
      stageInfo.get(artist) || api.artistInfo(artist).catch(() => null),
    ]);
    const photos = [sp?.ar?.image, info?.bio?.image].filter(Boolean);
    const n = spotify.norm(artist);
    const covers = [
      ...lib.albums.filter((a) => spotify.norm(a.artist) === n).map((a) => coverSrc(a, 600)),
      ...(sp?.albums || []).map((a) => coverSrc(a, 600)),
    ].filter(Boolean);
    pics = [...new Set([...photos, ...covers])].slice(0, 8);
    stagePics.set(artist, pics);
  }
  const box = content.querySelector('#stage .stage-show');
  if (!box || String(player.current?.id) !== String(t.id)) return;
  if (!pics.length) pics = [coverSrc(album, 600)].filter(Boolean);
  box.innerHTML = pics.map((p, i) => `<div class="slide${i === 0 ? ' on' : ''}"><img class="bg" src="${esc(p)}" alt="" onerror="this.parentNode.remove()"><img class="fg" src="${esc(p)}" alt="" onerror="this.parentNode.remove()"></div>`).join('');
  clearInterval(stageSlideTimer);
  if (pics.length < 2) return;
  stageSlideTimer = setInterval(() => {
    const slides = content.querySelectorAll('#stage .stage-show .slide');
    if (!slides.length) { clearInterval(stageSlideTimer); return; }
    if (!player.playing) return;
    slides[stageSlide % slides.length]?.classList.remove('on');
    stageSlide = (stageSlide + 1) % slides.length;
    slides[stageSlide].classList.add('on');
  }, 7000);
}

/** Bewegung für Equalizer, Welle und Takt-Puls: echte Werte bei FLAC/MP3, sonst sanft nachgeahmt. */
function startStageLoop() {
  if (stageRaf) return;
  let ph = 0, beatAvg = 0;
  const step = () => {
    const el = content.querySelector('#stage');
    if (!el || !player.current) { stageRaf = 0; return; }
    stageRaf = requestAnimationFrame(step);
    if (document.hidden) return;
    const mode = el.dataset.mode;
    const live = player.playing;
    if (live) ph += 0.05;
    const real = live ? player.levels(stageBuf) : null;
    const band = (from, to) => {
      if (real) { let s = 0; for (let i = from; i < to; i++) s += real[i]; return s / (to - from) / 255; }
      if (!live) return 0.08;
      const m = (from + to) / 2;
      return 0.35 + 0.25 * Math.sin(ph * (1.3 + m * 0.07) + m) * Math.sin(ph * 0.37 + m * 0.5) + 0.12 * Math.sin(ph * 3.1 + m);
    };
    const bass = band(1, 6);
    // Takt-Puls: Cover wächst kurz, wenn der Bass über seinen Schnitt springt (nur mit echten Werten)
    const beat = el.querySelector('.stage-beat');
    if (beat) {
      const kick = real ? Math.max(0, bass - beatAvg) : 0;
      beatAvg = beatAvg * 0.92 + bass * 0.08;
      beat.style.transform = `scale(${1 + Math.min(0.06, kick * 0.35)})`;
    }
    if (mode === 'eq') {
      const bars = el.querySelectorAll('.stage-eqw i');
      const n = bars.length;
      bars.forEach((b, i) => {
        // logarithmisch verteilen: links Bass, rechts Höhen
        const from = Math.floor(1 + Math.pow(i / n, 1.7) * 90), to = Math.max(from + 1, Math.floor(1 + Math.pow((i + 1) / n, 1.7) * 90));
        b.style.height = `${Math.max(4, Math.min(100, band(from, to) * (real ? 105 + (i / n) * 90 : 100)))}%`;
      });
    } else if (mode === 'wave') {
      const c = el.querySelector('.stage-osc');
      if (!c) return;
      const W = c.clientWidth, H = c.clientHeight, r = devicePixelRatio || 1;
      if (c.width !== Math.round(W * r)) { c.width = Math.round(W * r); c.height = Math.round(H * r); }
      const g = c.getContext('2d');
      g.setTransform(r, 0, 0, r, 0, 0);
      g.clearRect(0, 0, W, H);
      const cs = getComputedStyle(el);
      const cols = [cs.getPropertyValue('--stage-a').trim(), cs.getPropertyValue('--stage-b').trim(), 'rgba(255,255,255,0.45)'];
      const amps = [band(1, 8), band(8, 30), band(30, 90)];
      cols.forEach((col, j) => {
        g.beginPath();
        g.lineWidth = 2.6 - j * 0.6;
        g.strokeStyle = col;
        const a = H * (0.05 + amps[j] * 0.2);
        for (let x = 0; x <= W; x += 4) {
          const y = H * 0.84 + Math.sin(x * (0.016 + j * 0.006) + ph * (1.4 + j * 0.5)) * a * Math.sin(x * 0.004 + ph * 0.3 + j);
          if (x) g.lineTo(x, y); else g.moveTo(x, y);
        }
        g.stroke();
      });
    }
  };
  stageRaf = requestAnimationFrame(step);
}
function stopStageLoop() { cancelAnimationFrame(stageRaf); stageRaf = 0; clearInterval(stageSlideTimer); }

async function stageFacts(t, artist) {
  if (!artist) return;
  let info = stageInfo.get(artist);
  if (!info) {
    info = await api.artistInfo(artist).catch(() => ({ found: false, error: true }));
    if (!info.error) stageInfo.set(artist, info);
  }
  const box = content.querySelector('#stage .stage-facts');
  if (!box || String(player.current?.id) !== String(t.id)) return;
  if (!info.found) { box.innerHTML = ''; return; }
  const y = (s) => (s || '').slice(0, 4);
  const life = info.type === 'Person'
    ? [info.begin && `geboren ${y(info.begin)}`, info.end && `gestorben ${y(info.end)}`]
    : [info.begin && (info.end ? `${y(info.begin)}–${y(info.end)}` : `seit ${y(info.begin)}`)];
  const meta = [{ Group: 'Band', Person: 'Musiker', Orchestra: 'Orchester', Choir: 'Chor' }[info.type], info.area, ...life, ...(info.genres || []).slice(0, 2)].filter(Boolean);
  let bio = (info.bio?.text || '').split(/\n+/).find((x) => x.trim().length > 40) || '';
  if (bio.length > 200) bio = bio.slice(0, 200).replace(/\s+\S*$/, '') + ' …';
  box.innerHTML = `<div class="stack" style="gap:3px;min-width:0">${meta.length ? `<span class="stage-meta">${esc(meta.join(' · '))}</span>` : ''}${bio ? `<span class="stage-bio">${esc(bio)}</span>` : ''}</div>`;
}

async function stageLyrics(t) {
  let d = lyricsCache.get(t.id);
  if (!d) {
    d = await api.lyrics({ artist: t.artist, title: t.title, album: t.album || '', duration: Math.round(t.duration || 0), track: t.source === 'spotify' ? '' : t.id })
      .catch(() => ({ found: false, error: true }));
    if (!d.error) lyricsCache.set(t.id, d);
  }
  if (String(player.current?.id) !== String(t.id) || !d.found || !d.synced) return;
  if (showDe() && !d.trans) {
    const tr = await api.lyricsDe(t.artist, t.title).catch(() => null);
    if (tr && !tr.error) d.trans = tr;
  }
  if (String(player.current?.id) !== String(t.id)) return;
  const lines = lyricLines(d);
  const de = showDe() && Array.isArray(d.trans?.lines) ? d.trans.lines : [];
  stageLines = lines.map((l, i) => ({ ...l, de: de[i] || '' })).filter((l) => l.t != null && l.text);
  stageLast = -2;
  updateStage();
}

function updateStage() {
  const el = content.querySelector('#stage');
  if (!el || !player.current) return;
  const { pos, dur } = player.time();
  const bar = el.querySelector('.stage-prog span');
  if (bar) bar.style.width = `${dur ? Math.min(100, (pos / dur) * 100) : 0}%`;
  if (!stageLines?.length) return;
  let i = -1;
  for (let k = 0; k < stageLines.length; k++) { if (stageLines[k].t <= pos + 0.3) i = k; else break; }
  // Vor der ersten Zeile und in langen Pausen (über 12 s bis zur nächsten Zeile) die Interpreten-Infos zeigen.
  const gap = i >= 0 && stageLines[i + 1] && stageLines[i + 1].t - stageLines[i].t > 12 && pos - stageLines[i].t > 8;
  const show = i >= 0 && !gap ? i : -1;
  if (show === stageLast) return;
  stageLast = show;
  const ly = el.querySelector('.stage-lyric'), facts = el.querySelector('.stage-facts');
  if (!ly || !facts) return;
  if (show < 0) { ly.hidden = true; facts.hidden = false; return; }
  const l = stageLines[show];
  ly.querySelector('.cur').textContent = l.text;
  ly.querySelector('.de').textContent = l.de && l.de !== l.text ? l.de : '';
  ly.querySelector('.nxt').textContent = stageLines[show + 1]?.text || '';
  ly.hidden = false;
  facts.hidden = true;
  ly.classList.remove('in');
  void ly.offsetWidth;
  ly.classList.add('in');
}

// ---------------------------------------------------------------- Playlists

function connectPrompt(what) {
  if (!spotify.configured()) return `<div class="empty">${what} kommen von Spotify. Auf dem Server ist aber noch keine Spotify-Client-ID eingetragen (Datei <code>.env</code>, Eintrag <code>SPOTIFY_CLIENT_ID</code>).</div>`;
  if (!spotify.secureOk()) return `<div class="empty">${what} kommen von Spotify. Das klappt nur über die sichere Adresse, die mit <code>https://</code> beginnt und auf <code>.ts.net</code> endet.</div>`;
  return `<div class="empty">${what} kommen von Spotify. Verbinde BulldogBeats einmal mit deinem Spotify-Konto.<br><br>
    <button class="btn primary" data-sp-login>Mit Spotify verbinden</button></div>`;
}

let playlistCache = null;
async function loadPlaylists(force = false) {
  if (!playlistCache || force) playlistCache = spotify.playlists().catch((e) => { playlistCache = null; throw e; });
  return playlistCache;
}

let tdPlaylistCache = null;
async function tidalPlaylistsSection(force) {
  if (!tidal.isConnected()) return tidal.configured() ? `<section class="stack" style="gap:14px"><h2 class="section">Tidal</h2>${tidalPrompt('Tidal-Playlists')}</section>` : '';
  if (!tdPlaylistCache || force) tdPlaylistCache = tidal.playlists().catch((e) => { tdPlaylistCache = null; return { error: e.message }; });
  const list = await tdPlaylistCache;
  const tile = (p) => `<a class="tile" href="#/tidalliste/${encodeURIComponent(p.id)}">${coverHtml({ id: 'tdpl:' + p.id, title: p.name, artist: 'Tidal' }, 300, { noImage: true })}
    <span class="t1">${esc(p.name)}</span><span class="t2">${p.count != null ? `${p.count} Titel` : ''}</span>${badges(['Tidal'])}</a>`;
  return `<section class="stack" style="gap:14px"><h2 class="section">Deine Tidal-Playlists</h2>
    ${list.error ? `<p class="muted">Die Tidal-Playlists ließen sich nicht laden: ${esc(list.error)}</p>` : list.length ? `<div class="grid">${list.map(tile).join('')}</div>` : '<p class="muted">Keine Playlists bei Tidal.</p>'}</section>`;
}

async function viewPlaylists(r) {
  if (!spotify.isConnected()) {
    content.innerHTML = `<h1 class="page">Playlists</h1><p class="muted">Lädt …</p>`;
    const td = await tidalPlaylistsSection(r.params.has('neu'));
    if (current.key === r.key) content.innerHTML = `<div class="stack" style="gap:24px"><h1 class="page">Playlists</h1>${connectPrompt('Spotify-Playlists')}${td}</div>`;
    return;
  }
  content.innerHTML = '<h1 class="page">Playlists</h1><p class="muted">Lädt …</p>';
  const [list, tdSection] = await Promise.all([loadPlaylists(r.params.has('neu')), tidalPlaylistsSection(r.params.has('neu'))]);
  if (current.key !== r.key) return;
  const tile = (p) => `<a class="tile" href="#/playlist/${encodeURIComponent(p.id)}">${coverHtml({ id: 'pl:' + p.id, title: p.name, artist: p.owner || '', image: p.image }, 300)}
    <span class="t1">${esc(p.name)}</span><span class="t2">${p.count} Titel${p.mine ? '' : ' · ' + esc(p.owner || '')}</span></a>`;
  content.innerHTML = `<div class="stack" style="gap:24px">
    <div class="row" style="gap:18px;justify-content:space-between"><h1 class="page">Playlists</h1>
      <div class="row"><button class="btn" data-act="reload">Neu laden</button><a class="btn" href="#/import">Gespeicherte übernehmen</a><button class="btn primary" data-act="new">Neue Playlist</button></div></div>
    <span class="muted">Deine Spotify-Playlists. Was du hier anlegst, landet auch bei Spotify.</span>
    ${list.length ? `<div class="grid">${list.map(tile).join('')}</div>` : '<p class="muted">Noch keine Playlists.</p>'}
    ${tdSection}
  </div>`;
  content.querySelector('[data-act=reload]').onclick = async () => { await Promise.all([loadPlaylists(true), tidal.isConnected() && tidalPlaylistsSection(true)]); route(); };
  content.querySelector('[data-act=new]').onclick = () => newPlaylistDialog();
}

function newPlaylistDialog(uris = [], label = '') {
  sheet('Neue Playlist', `<form class="stack" style="gap:12px" data-new>
      <input class="field" name="name" placeholder="Name der Playlist" required autocomplete="off" value="${esc(label)}">
      <button class="btn primary" style="align-self:flex-start">Anlegen</button></form>`, (el) => {
    const f = el.querySelector('[data-new]');
    f.name.focus();
    f.onsubmit = async (e) => {
      e.preventDefault();
      const name = f.name.value.trim();
      if (!name) return;
      try {
        const p = await spotify.createPlaylist(name);
        if (uris.length) await spotify.addToPlaylist(p.id, uris);
        closeSheet();
        toast(uris.length ? `Playlist „${name}“ angelegt, ${uris.length} Titel hinzugefügt.` : `Playlist „${name}“ angelegt.`);
        await loadPlaylists(true);
        if (current.view === 'playlists') route();
      } catch (err) { toast('Playlist anlegen: ' + err.message); }
    };
  });
}

const isOwnTrack = (t) => !!t && t.source !== 'spotify' && !t.uri && /^\d+$/.test(String(t.id));

/** Eigene Datei (FLAC/MP3) ans Ende einer eigenen Spotify-Playlist setzen; die App merkt sich den Platz. */
async function addLocalToPlaylistDialog(t) {
  let list;
  try { list = (await loadPlaylists()).filter((p) => p.mine); } catch (e) { toast('Playlists: ' + e.message); return; }
  const add = async (p) => {
    const d = await api.plLocalAdd(p.id, { track: t.id, after: '$end' });
    closeSheet();
    const q = d.spotify_quelle;
    if (q && !q.error) {
      sq.ids.add(+t.id);
      toast(`„${t.title}“ steht jetzt in „${p.name}“ und liegt im Spotify-Ordner. In der Spotify-App am Mac unter „Lokale Dateien“ in die Playlist ziehen.`, 9000);
    } else {
      toast(`„${t.title}“ (${t.format || 'eigene Datei'}) steht jetzt in „${p.name}“. In der Spotify-App siehst du ihn nicht, nur hier.${q?.error ? ' (Spotify-Ordner: ' + q.error + ')' : ''}`);
    }
  };
  sheet('Zur Playlist hinzufügen', `<button class="sheet-item" data-new><b>Neue Playlist …</b></button>
    ${list.map((p) => `<button class="sheet-item" data-pl="${esc(p.id)}"><b>${esc(p.name)}</b><span class="muted">${p.count} Spotify-Titel</span></button>`).join('')}`, (el) => {
    el.querySelector('[data-new]').onclick = () => sheet('Neue Playlist', `<form class="stack" style="gap:12px" data-new-form>
        <input class="field" name="name" placeholder="Name der Playlist" required autocomplete="off">
        <button class="btn primary" style="justify-content:center">Anlegen</button></form>`, (el2) => {
      el2.querySelector('[data-new-form]').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = e.target.name.value.trim();
        if (!name) return;
        try { const p = await spotify.createPlaylist(name); playlistCache = null; await add({ id: p.id, name }); } catch (err) { toast('Playlist anlegen: ' + err.message); }
      });
      el2.querySelector('input').focus();
    });
    $$('[data-pl]', el).forEach((b) => b.addEventListener('click', async () => {
      try { await add(list.find((x) => x.id === b.dataset.pl)); } catch (e) { toast('Hinzufügen: ' + e.message); }
    }));
  });
}

/** Spotify-Titel und eigene Einträge zu einer Liste zusammenfügen. */
function mergeLocal(spTracks, entries) {
  const byAfter = new Map();
  for (const e of entries) {
    if (!e.track) continue;
    const t = { ...e.track, _entry: e.entry };
    if (!byAfter.has(e.after)) byAfter.set(e.after, []);
    byAfter.get(e.after).push(t);
  }
  const take = (k) => { const v = byAfter.get(k) || []; byAfter.delete(k); return v; };
  const out = [...take('')];
  for (const t of spTracks) { out.push(t); if (byAfter.has(t.uri)) out.push(...take(t.uri)); }
  const end = take('$end');
  for (const v of byAfter.values()) out.push(...v); // Spotify-Titel inzwischen weg: ans Ende
  return [...out, ...end];
}

async function addToPlaylistDialog(uris, label) {
  uris = uris.filter(Boolean);
  if (!uris.length) { toast('Diese Titel gibt es nicht bei Spotify.'); return; }
  let list;
  try { list = (await loadPlaylists()).filter((p) => p.mine); } catch (e) { toast('Playlists: ' + e.message); return; }
  sheet('Zur Playlist hinzufügen', `<button class="sheet-item" data-new><b>Neue Playlist …</b></button>
    ${list.map((p) => `<button class="sheet-item" data-pl="${esc(p.id)}"><b>${esc(p.name)}</b><span class="muted">${p.count} Titel</span></button>`).join('')}`, (el) => {
    el.querySelector('[data-new]').onclick = () => newPlaylistDialog(uris, label);
    $$('[data-pl]', el).forEach((b) => b.addEventListener('click', async () => {
      const p = list.find((x) => x.id === b.dataset.pl);
      try {
        await spotify.addToPlaylist(p.id, uris);
        closeSheet();
        toast(`${uris.length} Titel zu „${p.name}“ hinzugefügt.`);
        playlistCache = null;
      } catch (e) { toast('Hinzufügen: ' + e.message); }
    }));
  });
}

// ---------------------------------------------------------------- Titel tauschen: andere Version bei Spotify wählen (Jürgen 11.12.2026)

const spYear = (sp) => parseInt(sp.album?.release_date, 10) || '';
const KIND_SP = { single: 'Single', album: 'Album', compilation: 'Sampler' };

/** Auswahlfenster mit Versionen eines Titels. want: { title, artist, duration }; onPick(spotifyTrack) tauscht. */
function versionPicker(want, currentUri, onPick, { own = false, currentId = null } = {}) {
  const start = `${importer.baseTitle(want.title)} ${importer.artistParts(want.artist)[1] || want.artist || ''}`.trim();
  const el = sheet('Andere Version wählen', `<p class="muted" style="margin:0 0 10px;line-height:1.5">Jetzt: <b>${esc(want.title)}</b> · ${esc(want.artist)}${want.album ? ` · ${esc(want.album)}` : ''}${want.duration ? ` · ${fmtTime(want.duration)}` : ''}</p>
    <form data-vq class="row" style="gap:8px;margin-bottom:12px;flex-wrap:nowrap"><input class="field" name="q" value="${esc(start)}" style="flex:1;min-width:0" autocomplete="off" aria-label="Suche"><button class="btn">Suchen</button></form>
    <p class="muted" style="margin:0 0 10px;font-size:13px">Tipp: Mit Zusätzen wie „live“, „remix“, „single“ oder einer Jahreszahl findest du bestimmte Fassungen.</p>
    <div data-vlist class="ver-list"><p class="muted">Sucht bei Spotify …</p></div>`);
  el.querySelector('.sheet')?.classList.add('wide');
  const list = el.querySelector('[data-vlist]');
  let found = [], mine = [];
  const draw = () => {
    if (!found.length && !mine.length) { list.innerHTML = '<p class="muted">Keine Treffer. Ändere die Suche, z. B. nur den Titel.</p>'; return; }
    const ownHtml = mine.length ? `<span class="kicker" style="margin:2px 0 2px">Aus deiner Sammlung</span>${mine.map((t, k) => {
      const now = String(t.id) === String(currentId);
      return `<div class="ver-row${now ? ' now' : ''}">${coverHtml({ id: t.album_id, title: t.album, artist: t.artist }, 120)}
        <span class="ver-main"><b>${esc(t.title)}</b><span class="muted">${esc(t.artist)}</span>
          <span class="muted">${esc(t.album || '')}${t.year ? ` · ${t.year}` : ''} · <span class="badge ${esc(t.format)}">${esc(t.format)}</span> · ${fmtTime(t.duration)}</span></span>
        <span class="ver-act"><button class="btn" data-oplay="${k}" title="Anhören" aria-label="Anhören">▶</button>${now ? '<span class="muted">aktuell</span>' : `<button class="btn primary" data-opick="${k}">Nehmen</button>`}</span></div>`;
    }).join('')}${found.length ? '<span class="kicker" style="margin:10px 0 2px">Bei Spotify</span>' : ''}` : '';
    list.innerHTML = ownHtml + found.map((sp, k) => {
      const img = (sp.album?.images ?? []).slice().sort((a, b) => (a.width || 0) - (b.width || 0)).find((i) => (i.width || 0) >= 64)?.url || '';
      const now = sp.uri === currentUri;
      return `<div class="ver-row${now ? ' now' : ''}">
        ${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : '<span class="ver-noimg"></span>'}
        <span class="ver-main"><b>${esc(sp.name)}</b><span class="muted">${esc((sp.artists || []).map((a) => a.name).join(', '))}</span>
          <span class="muted">${esc(sp.album?.name || '')}${spYear(sp) ? ` · ${spYear(sp)}` : ''}${KIND_SP[sp.album?.album_type] ? ` · ${KIND_SP[sp.album.album_type]}` : ''} · ${fmtTime((sp.duration_ms || 0) / 1000)}</span></span>
        <span class="ver-act"><button class="btn" data-vplay="${k}" title="Anhören" aria-label="Anhören">▶</button>${now ? '<span class="muted">aktuell</span>' : `<button class="btn primary" data-vpick="${k}">Nehmen</button>`}</span></div>`;
    }).join('');
    $$('[data-vplay]', list).forEach((b) => b.addEventListener('click', () => player.playList([spotify.toTrack(found[+b.dataset.vplay])], 0)));
    $$('[data-oplay]', list).forEach((b) => b.addEventListener('click', () => player.playList([mine[+b.dataset.oplay]], 0)));
    $$('[data-opick]', list).forEach((b) => b.addEventListener('click', async () => {
      $$('button', list).forEach((x) => { x.disabled = true; });
      try { await onPick({ local: mine[+b.dataset.opick] }); closeSheet(); } catch (e) { toast('Tauschen hat nicht geklappt: ' + e.message); draw(); }
    }));
    $$('[data-vpick]', list).forEach((b) => b.addEventListener('click', async () => {
      $$('button', list).forEach((x) => { x.disabled = true; });
      try { await onPick(found[+b.dataset.vpick]); closeSheet(); } catch (e) { toast('Tauschen hat nicht geklappt: ' + e.message); draw(); }
    }));
  };
  const run = async (q, first) => {
    list.innerHTML = '<p class="muted">Sucht bei Spotify …</p>';
    const qs = [...new Set(first ? [...importer.queries(want), q] : [q])];
    const seen = new Map();
    if (own) {
      const res = await api.search(first ? `${importer.baseTitle(want.title)} ${importer.artistParts(want.artist)[1] || want.artist || ''}` : q).catch(() => null);
      const rateOwn = (t) => (first ? importer.score(want, { name: t.title, artists: [{ name: t.artist }], duration_ms: (t.duration || 0) * 1000 }) : 1);
      mine = (res?.tracks ?? []).map((t) => ({ t, s: rateOwn(t) })).filter((x) => !first || x.s >= 0.45 || String(x.t.id) === String(currentId))
        .sort((a, b) => b.s - a.s).slice(0, 8).map((x) => x.t);
    }
    try {
      for (const one of qs) {
        for (let off = 0; off < 20; off += 10) {
          const d = await spotify.call('/search', { query: { q: one, type: 'track', limit: 10, offset: off, market: 'from_token' } });
          const items = d?.tracks?.items ?? [];
          for (const sp of items) if (sp?.uri && !sp.is_local && !seen.has(sp.uri)) seen.set(sp.uri, sp);
          if (items.length < 10) break;
        }
      }
    } catch (e) { list.innerHTML = `<p class="muted">Suche ging nicht: ${esc(e.message)}</p>`; return; }
    const rate = (sp) => (first ? importer.score(want, sp) : importer.similar(q, `${sp.name} ${(sp.artists || []).map((a) => a.name).join(' ')}`));
    found = [...seen.values()].map((sp) => ({ sp, s: rate(sp) }))
      .filter((x) => !first || x.s >= 0.45 || x.sp.uri === currentUri)
      .sort((a, b) => b.s - a.s || (spYear(a.sp) || 9999) - (spYear(b.sp) || 9999)).map((x) => x.sp);
    if (el.isConnected) draw();
  };
  el.querySelector('[data-vq]').addEventListener('submit', (e) => { e.preventDefault(); run(e.target.q.value.trim() || start, false); });
  run(start, true);
}

const swapBtn = (i) => `<span class="tmenu tswap" role="button" tabindex="0" data-tswap="${i}" aria-label="Titel tauschen" title="Titel tauschen: andere Version wählen">⇄</span>`;

async function viewPlaylist(r) {
  if (!spotify.isConnected()) { content.innerHTML = `<h1 class="page">Playlist</h1>${connectPrompt('Playlists')}`; return; }
  let p;
  try {
    p = await spotify.playlist(r.arg);
  } catch (e) {
    if (![403, 404].includes(e.status)) throw e;
    if (current.key === r.key) await lockedPlaylist(r.arg);
    return;
  }
  const entries = p.mine ? (await api.plLocal(p.id).catch(() => ({ entries: [] }))).entries : [];
  if (current.key !== r.key) return;
  const tracks = mergeLocal(p.tracks, entries);
  const missing = entries.filter((e) => e.missing).length;
  const ownCount = tracks.filter((t) => t._entry).length;
  content.innerHTML = `<div class="stack" style="gap:28px">
    <div class="album-head">${coverHtml({ id: 'pl:' + p.id, title: p.name, artist: p.owner || '', image: p.image }, 600)}
      <div class="stack" style="gap:10px;min-width:0">
        <span class="kicker">Playlist</span>
        <h1 class="album-title">${esc(p.name)}</h1>
        ${p.description ? `<span class="muted">${esc(p.description.replace(/<[^>]+>/g, ''))}</span>` : ''}
        <span class="muted">${[p.owner, `${tracks.length} Titel`, ownCount ? `davon ${ownCount} aus deiner Sammlung` : '', fmtDuration(tracks.reduce((s, t) => s + (t.duration || 0), 0))].filter(Boolean).map(esc).join(' · ')}</span>
        ${missing ? `<span class="muted">${missing} eigene${missing === 1 ? 'r' : ''} Titel nicht mehr in der Bibliothek (Datei verschoben oder gelöscht).</span>` : ''}
      </div>
      ${STAGE}
    </div>
    <div class="row album-actions">
      <button class="btn primary" data-act="play"><svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>Abspielen</button>
      <button class="btn" data-act="shuffle">Zufällig</button>
      <button class="btn" data-act="queue">Zur Warteschlange</button>
    </div>
    <div class="tracks">${tracks.map((t, i) => `<button class="track" data-i="${i}" data-id="${esc(t.id)}"><span class="n">${i + 1}</span>
      <span class="tt">${esc(t.title)}<span class="ta">${t._entry ? `<span class="badge ${esc(t.format)}">${esc(t.format)}</span> ` : ''}${artistLinks(t.artist)} · ${esc(t.album || '')}</span></span><span class="tbtns">${p.mine ? swapBtn(i) : ''}${p.mine ? `<span class="tmenu tminus" role="button" tabindex="0" data-tminus="${i}" aria-label="Aus der Playlist entfernen" title="Aus der Playlist entfernen">−</span>` : ''}${menuBtn(t.id)}</span><span class="d">${fmtTime(t.duration)}</span></button>`).join('')}</div>
  </div>`;
  tracks.forEach(remember);
  const removeAt = (i) => {
    const t = tracks[i];
    if (!t) return;
    sheet('Aus der Playlist entfernen', `<p style="margin:0 0 12px;line-height:1.5">„${esc(t.title)}“ von ${esc(t.artist)} aus „${esc(p.name)}“ entfernen?${t._entry ? '' : ' Das gilt auch in Spotify.'}</p>
      <button class="sheet-item" data-yes><b>Entfernen</b></button><button class="sheet-item" data-close-sheet><b>Abbrechen</b></button>`, (el) => {
      el.querySelector('[data-yes]').onclick = async () => {
        closeSheet();
        try { if (t._entry) await api.plLocalDel(p.id, t._entry); else await spotify.removeFromPlaylist(p.id, t.uri); } catch (e) { toast('Entfernen hat nicht geklappt: ' + e.message); return; }
        playlistCache = null;
        toast(`„${t.title}“ ist aus „${p.name}“ entfernt.`);
        if (current.key === r.key) viewPlaylist(r);
      };
    });
  };
  $$('[data-tminus]', content).forEach((el) => {
    const go = (e) => { if (e.type === 'keydown' && e.key !== 'Enter') return; e.preventDefault(); e.stopPropagation(); removeAt(+el.dataset.tminus); };
    el.addEventListener('click', go);
    el.addEventListener('keydown', go);
  });
  $$('[data-tswap]', content).forEach((el) => {
    const go = (e) => {
      if (e.type === 'keydown' && e.key !== 'Enter') return;
      e.preventDefault(); e.stopPropagation();
      const i = +el.dataset.tswap, t = tracks[i];
      const spBefore = tracks.slice(0, i).filter((x) => !x._entry);
      versionPicker(t, t.uri, async (pick) => {
        if (pick.local && t._entry) await api.plLocalAdd(p.id, { track: pick.local.id, replace: t._entry });
        else if (pick.local) {
          await api.plLocalAdd(p.id, { track: pick.local.id, after: spBefore.length ? spBefore[spBefore.length - 1].uri : '' });
          await spotify.removeFromPlaylist(p.id, t.uri);
        } else if (t._entry) {
          await spotify.insertInPlaylist(p.id, pick.uri, spBefore.length);
          await api.plLocalDel(p.id, t._entry);
        } else await spotify.replaceInPlaylist(p.id, t.uri, pick.uri, spBefore.length);
        playlistCache = null;
        toast(pick.local ? `Getauscht: jetzt deine ${pick.local.format}-Datei (${pick.local.album || ''}).` : `Getauscht: jetzt „${pick.name}“ (${pick.album?.name || ''}).`);
        if (current.key === r.key) viewPlaylist(r);
      }, { own: true, currentId: t._entry ? t.id : null });
    };
    el.addEventListener('click', go);
    el.addEventListener('keydown', go);
  });
  $$('.track', content).forEach((b) => b.addEventListener('click', () => player.playList(tracks, +b.dataset.i)));
  content.querySelector('[data-act=play]').onclick = () => { if (player.shuffle) player.toggleShuffle(); player.playList(tracks, 0); };
  content.querySelector('[data-act=shuffle]').onclick = () => { if (!player.shuffle) player.toggleShuffle(); player.playList(tracks, Math.floor(Math.random() * tracks.length)); };
  content.querySelector('[data-act=queue]').onclick = () => { player.enqueue(tracks, false); toast(`„${p.name}“ steht in der Warteschlange.`); };
  markPlaying();
  mountStage(coverSrc({ id: 'pl:' + p.id, image: p.image }, 600));
}

/** Fremde Playlists (z. B. von Radiosendern oder Spotify selbst): Spotify gibt deren Titel
 *  an Apps im Entwicklungsmodus nicht heraus. Dann wenigstens zeigen, was los ist. */
async function lockedPlaylist(id) {
  const info = (await loadPlaylists().catch(() => [])).find((x) => x.id === id) || { name: 'Playlist' };
  content.innerHTML = `<div class="stack" style="gap:28px">
    <div class="album-head">${coverHtml({ id: 'pl:' + id, title: info.name, artist: info.owner || '', image: info.image }, 600)}
      <div class="stack" style="gap:10px;min-width:0">
        <span class="kicker">Playlist</span>
        <h1 class="album-title">${esc(info.name)}</h1>
        <span class="muted">${[info.owner, info.count ? `${info.count} Titel` : ''].filter(Boolean).map(esc).join(' · ')}</span>
      </div>
    </div>
    <div class="box" style="max-width:640px"><h3>Spotify gibt die Titel dieser Playlist nicht frei</h3>
      <p style="margin:0;line-height:1.6">Die Playlist gehört nicht dir${info.owner ? `, sondern „${esc(info.owner)}“` : ''}. Spotify zeigt fremde Playlists nur in der eigenen App an, nicht in BulldogBeats.
      Deine eigenen Playlists funktionieren ganz normal.</p>
      <a class="btn" style="align-self:flex-start;margin-top:6px" href="https://open.spotify.com/playlist/${encodeURIComponent(id)}" target="_blank" rel="noopener">In Spotify öffnen ↗</a>
    </div>
  </div>`;
}

function viewOffline() {
  content.innerHTML = `<h1 class="page">Mehr</h1>
    <div class="stack" style="gap:10px;max-width:560px;margin-bottom:28px">
      <a class="box more-link" href="#/musikordner"><b>Musikordner</b><span class="muted">Welche Ordner auf dem Server eingelesen werden</span></a>
      <a class="box more-link" href="#/spotifyordner"><b>Spotify-Ordner</b><span class="muted">Eigene Titel für die Spotify-App bereitstellen, auch unterwegs am iPhone</span></a>
      <button class="box more-link" data-manage-cats style="text-align:left"><b>Kategorien</b><span class="muted">Eigene Kategorien wie „Solo Deutsch“ umbenennen oder löschen</span></button>
      <a class="box more-link" href="#/klang"><b>Klang</b><span class="muted">Lautstärkeangleich und Überblenden</span></a>
      <a class="box more-link" href="#/aufraeumen"><b>Aufräumliste</b><span class="muted">Alben ohne Cover oder Jahr, Duplikate, kaputte Dateien</span></a>
    </div>
    <h2 class="sec">Offline</h2><div class="empty" style="text-align:left;padding:0">Hier kannst du später FLAC- und MP3-Alben aufs iPhone laden.
    FLAC wird dafür kleiner umgewandelt, damit es unterwegs weniger Platz braucht.</div>`;
  content.querySelector('[data-manage-cats]').onclick = () => manageCatsDialog();
}

// ---------------------------------------------------------------- Klang: Lautstärkeangleich und Überblenden

const RG_MODES = [['auto', 'Automatisch', 'Album am Stück mit Albumwert, gemischte Listen je Titel'], ['track', 'Je Titel', 'jeder Titel gleich laut'],
  ['album', 'Je Album', 'Unterschiede innerhalb eines Albums bleiben'], ['off', 'Aus', 'Lautstärke wie in der Datei']];
const XF_STEPS = [0, 2, 4, 6, 8, 10, 12];

function viewSound() {
  const s = player.sound;
  const st = lastStatus?.loudness;
  const measuring = st && (st.pending || st.running)
    ? `<p class="muted" style="margin:0">Der Server misst gerade noch Titel ohne ReplayGain-Angaben${st.pending ? ` (noch etwa ${nf.format(st.pending)})` : ''}. Die Werte stehen nur in der App-Datenbank, die Dateien bleiben unverändert.</p>`
    : '<p class="muted" style="margin:0">Titel ohne ReplayGain-Angaben misst der Server selbst. Die Werte stehen nur in der App-Datenbank, die Dateien bleiben unverändert.</p>';
  const iosNote = !soundSupported ? `<div class="box" style="border:1px solid var(--accent-soft)"><b>${IOS ? 'Auf dem iPhone geht das leider nicht' : 'Dieser Browser kann das nicht'}</b>
    <span class="muted" style="line-height:1.55">${IOS ? 'Safari auf dem iPhone lässt Apps die Lautstärke nicht verändern und hält Musik mit Klangbearbeitung bei gesperrtem Bildschirm an. Lautstärkeangleich und Überblenden wirken deshalb nur am Mac.' : 'Lautstärkeangleich und Überblenden brauchen Web Audio.'}</span></div>` : '';
  content.innerHTML = `<h1 class="page">Klang</h1>
    <div class="stack" style="gap:22px;max-width:620px">
      ${iosNote}
      <section class="box sound-box">
        <b class="sound-title">Lautstärkeangleich</b>
        <span class="muted" style="line-height:1.55">Gleicht laute und leise Aufnahmen an (ReplayGain). Gilt für FLAC und MP3; Spotify gleicht selbst an (in der Spotify-App unter Einstellungen → Lautstärke normalisieren).</span>
        <div class="stack" style="gap:6px;margin-top:6px">${RG_MODES.map(([k, l, d]) => `<label class="check-row"><input type="radio" name="rg" value="${k}" ${s.rg === k ? 'checked' : ''} ${soundSupported ? '' : 'disabled'}><span><b>${l}</b> <span class="muted">· ${d}</span></span></label>`).join('')}</div>
        <label class="check-row" style="margin-top:8px"><span style="min-width:120px">Grundpegel</span>
          <input type="range" id="rg-pre" min="-6" max="6" step="1" value="${s.pre}" ${soundSupported ? '' : 'disabled'} style="flex:1;max-width:240px"><span id="rg-pre-v" style="min-width:52px;text-align:right">${s.pre > 0 ? '+' : ''}${s.pre} dB</span></label>
        ${measuring}
      </section>
      <section class="box sound-box">
        <b class="sound-title">Überblenden</b>
        <span class="muted" style="line-height:1.55">Der nächste Titel setzt schon ein, während der alte ausklingt. Gilt für FLAC und MP3. Bei Spotify-Titeln geht das nicht, weil Spotify selbst abspielt (die Spotify-App hat dafür eine eigene Einstellung „Crossfade“).</span>
        <div class="chips" style="margin-top:6px">${XF_STEPS.map((n) => `<button class="chip" data-xf="${n}" aria-pressed="${+s.xf === n}" ${soundSupported ? '' : 'disabled'}>${n ? `${n} s` : 'Aus'}</button>`).join('')}</div>
        <label class="check-row"><input type="checkbox" id="xf-album" ${s.xfAlbum ? 'checked' : ''} ${soundSupported ? '' : 'disabled'}><span>Auch zwischen Titeln desselben Albums überblenden <span class="muted">(aus: Alben laufen wie auf der CD, z. B. Live-Alben ohne Lücke)</span></span></label>
      </section>
    </div>`;
  $$('input[name=rg]', content).forEach((r) => r.addEventListener('change', () => player.setSound({ rg: r.value })));
  const pre = $('#rg-pre');
  pre.oninput = () => { $('#rg-pre-v').textContent = `${pre.value > 0 ? '+' : ''}${pre.value} dB`; player.setSound({ pre: +pre.value }); };
  $$('[data-xf]', content).forEach((b) => b.addEventListener('click', () => {
    player.setSound({ xf: +b.dataset.xf });
    $$('[data-xf]', content).forEach((x) => x.setAttribute('aria-pressed', x === b));
  }));
  $('#xf-album').onchange = (e) => player.setSound({ xfAlbum: e.target.checked });
}

// ---------------------------------------------------------------- Musikordner: was eingelesen wird

let folderDraft = null; // gewählte Ordner, solange noch nicht gespeichert

async function viewFolders(r) {
  const at = r.params.get('pfad') || '';
  content.innerHTML = '<h1 class="page">Musikordner</h1><p class="muted">Wird geladen …</p>';
  const [st, ls] = await Promise.all([api.folders(), api.folderList(at).catch(() => null)]);
  if (current.key !== r.key) return;
  const saved = st.chosen.map((c) => c.path);
  if (!folderDraft) folderDraft = [...saved];
  const dirty = folderDraft.join('|') !== saved.join('|');
  const host = (rel) => (rel ? `${st.base}/${rel}` : st.base);
  const inside = (rel) => folderDraft.find((o) => o === '' || rel === o || rel.startsWith(o + '/'));
  const go = (rel) => `#/musikordner${rel ? `?pfad=${encodeURIComponent(rel)}` : ''}`;
  const parts = ls ? ['', ...(ls.path ? ls.path.split('/') : [])] : [];
  const crumbs = parts.map((name, i) => {
    const label = esc(i ? name : st.base);
    return i === parts.length - 1 ? `<b>${label}</b>` : `<a href="${go(parts.slice(1, i + 1).join('/'))}">${label}</a>`;
  }).join(' <span class="muted">/</span> ');
  const covered = ls ? inside(ls.path) : undefined;
  const list = folderDraft.length
    ? folderDraft.map((rel) => `<div class="folder-row"><span class="folder-path">${esc(host(rel))}</span><button class="link" data-del="${esc(rel)}">Entfernen</button></div>`).join('')
    : `<div class="folder-row"><span class="folder-path">${esc(st.default)}</span><span class="muted">Standard aus der Server-Einstellung</span></div>`;
  const narrow = st.base === st.default
    ? `<p class="muted" style="margin:0;line-height:1.55">Du kannst gerade nur innerhalb von <b>${esc(st.base)}</b> wählen. Für die ganze Festplatte auf dem Server in der Datei .env die Zeile <code>MUSIK_BASIS=/mnt/musik</code> ergänzen und BulldogBeats neu starten.</p>` : '';
  content.innerHTML = `<h1 class="page">Musikordner</h1>
    <div class="stack" style="gap:22px;max-width:720px">
      <section class="box stack" style="gap:10px">
        <b>Diese Ordner liest BulldogBeats ein</b>
        <div class="stack" style="gap:6px">${list}</div>
        <span class="muted" style="line-height:1.55">Unterordner (z. B. CD1, CD2) werden immer mit eingelesen. Alben aus Ordnern, die du entfernst, verschwinden aus der Bibliothek. Art, Kategorie und Übernahmen von MusicBrainz bleiben gespeichert und sind wieder da, sobald der Ordner wieder dabei ist. Die MP3-Einstellung bleibt, wie sie ist.</span>
        <div class="chips" style="margin-top:4px">
          <button class="btn primary" data-save ${dirty ? '' : 'disabled'}>Speichern und neu einlesen</button>
          ${dirty ? '<button class="btn" data-reset>Verwerfen</button>' : ''}
          ${folderDraft.length ? '<button class="btn" data-default>Standard verwenden</button>' : ''}
        </div>
      </section>
      <section class="box stack" style="gap:10px">
        <b>Ordner hinzufügen</b>
        ${narrow}
        ${ls ? `<div class="folder-crumbs">${crumbs}</div>
          <div class="chips">${covered !== undefined
            ? `<span class="muted">${covered === ls.path ? 'Dieser Ordner wird eingelesen.' : 'Wird schon über einen übergeordneten Ordner eingelesen.'}</span>`
            : `<button class="btn" data-add="${esc(ls.path)}">Diesen Ordner einlesen</button>`}
            ${ls.audio_here ? `<span class="muted">${nf.format(ls.audio_here)} Musikdateien direkt hier</span>` : ''}</div>
          <div class="folder-list">${ls.parent != null ? `<a class="folder-item" href="${go(ls.parent)}">↑ Eine Ebene höher</a>` : ''}
            ${ls.folders.map((f) => `<a class="folder-item${inside(f.path) !== undefined ? ' on' : ''}" href="${go(f.path)}">📁 ${esc(f.name)}</a>`).join('') || '<span class="muted" style="padding:9px 12px">Keine Unterordner</span>'}</div>`
          : `<p class="muted" style="margin:0">${st.base_ok ? 'Diesen Ordner gibt es nicht.' : `Der Grundordner ${esc(st.base)} ist leer oder nicht eingebunden (Festplatte angeschlossen?).`}</p>`}
      </section>
    </div>`;
  content.querySelector('[data-add]')?.addEventListener('click', (e) => {
    const rel = e.currentTarget.dataset.add;
    folderDraft = [...folderDraft.filter((o) => !(rel === '' || o.startsWith(rel + '/'))), rel];
    route();
  });
  $$('[data-del]', content).forEach((b) => b.addEventListener('click', () => { folderDraft = folderDraft.filter((o) => o !== b.dataset.del); route(); }));
  content.querySelector('[data-reset]')?.addEventListener('click', () => { folderDraft = null; route(); });
  content.querySelector('[data-default]')?.addEventListener('click', () => { folderDraft = []; route(); });
  content.querySelector('[data-save]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const gone = saved.filter((o) => !folderDraft.includes(o) && inside(o) === undefined);
    if (gone.length && !confirm(`Alben aus ${gone.length === 1 ? 'diesem Ordner' : 'diesen Ordnern'} verschwinden aus der Bibliothek:\n\n${gone.map(host).join('\n')}\n\nDie Dateien selbst bleiben unverändert. Weiter?`)) return;
    btn.disabled = true;
    try {
      await api.saveFolders(folderDraft);
      folderDraft = null;
      toast('Gespeichert. Die Musik wird jetzt neu eingelesen.');
      pollStatus();
      route();
    } catch (err) { toast(err.message); btn.disabled = false; }
  });
}

// ---------------------------------------------------------------- Spotify-Ordner (eigene Titel für die Spotify-App)

async function viewSpotifyFolder(r) {
  content.innerHTML = '<h1 class="page">Spotify-Ordner</h1><p class="muted">Wird geladen …</p>';
  const d = await api.sq();
  if (current.key !== r.key) return;
  sq.enabled = d.enabled;
  sq.ids = new Set(d.files.filter((f) => f.track).map((f) => f.track));
  const size = d.files.reduce((s, f) => s + (f.size || 0), 0);
  const setup = d.enabled ? '' : `<section class="box stack" style="gap:10px">
      <b>Noch nicht eingerichtet</b>
      <p style="margin:0;line-height:1.6">${d.host_dir
        ? `Der Ordner <code>${esc(d.host_dir)}</code> fehlt auf dem Server oder BulldogBeats darf dort nicht schreiben. Einmal auf dem Server anlegen: <code>mkdir -p "${esc(d.host_dir)}"</code>, dann BulldogBeats neu starten.`
        : 'Auf dem Server in der Datei .env die Zeile <code>SPOTIFY_QUELLE=/mnt/musik/Spotify-Quelle</code> ergänzen, den Ordner anlegen und BulldogBeats neu starten.'}</p>
    </section>`;
  const fmtBtn = (f, label) => `<button class="chip" aria-pressed="${d.format === f}" data-fmt="${f}">${label}</button>`;
  content.innerHTML = `<h1 class="page">Spotify-Ordner</h1>
    <div class="stack" style="gap:22px;max-width:760px">
      <p class="muted" style="margin:0;line-height:1.6">Titel, die es nur in deiner Sammlung gibt, legt BulldogBeats hier als <b>Kopie</b> ab. Deine Originale bleiben, wo sie sind.
        Die Spotify-App am Mac zeigt den Ordner unter „Lokale Dateien“. Von dort ziehst du die Titel in deine Playlists und lädst die Playlist aufs iPhone. Dann spielen sie auch unterwegs.</p>
      ${setup}
      <section class="box stack" style="gap:10px">
        <b>So kommt ein Titel aufs iPhone</b>
        <ol style="margin:0;padding-left:20px;line-height:1.7">
          <li>Hier in BulldogBeats beim Titel „+“ → <i>Für die Spotify-App bereitstellen</i>. Beim Hinzufügen eines eigenen Titels zu einer Playlist passiert das automatisch.</li>
          <li>Spotify am Mac: Einstellungen → <i>Lokale Dateien anzeigen</i> an, unter „Songs zeigen aus“ mit <i>Quelle hinzufügen</i> diesen Ordner wählen${d.host_dir ? ` (im Finder verbunden über <code>smb://192.168.178.20/Spotify-Quelle</code>)` : ''}. Nur einmal nötig.</li>
          <li>In Spotify am Mac: Bibliothek → <i>Lokale Dateien</i> → Titel in die gewünschte Playlist ziehen.</li>
          <li>iPhone im selben WLAN wie der Mac (NordVPN aus), Spotify am Mac offen: in der Spotify-App am iPhone unter Einstellungen → Apps und Geräte <i>Lokale Audiodateien</i> einschalten, dann die Playlist <b>herunterladen</b>.</li>
          <li>Fertig: Die heruntergeladene Playlist spielt den Titel auch unterwegs.</li>
        </ol>
      </section>
      <section class="box stack" style="gap:10px">
        <b>Format der Kopien</b>
        <div class="chips">${fmtBtn('flac', 'FLAC (unverändert)')}${fmtBtn('mp3', 'MP3 320 kbit/s')}</div>
        <span class="muted" style="line-height:1.55">FLAC ist eine 1:1-Kopie. Falls Spotify am iPhone einen FLAC-Titel nicht lädt oder ausgegraut zeigt, auf MP3 umstellen und den Titel neu bereitstellen. MP3-Dateien werden immer unverändert kopiert.</span>
      </section>
      <section class="stack" style="gap:8px">
        <h2 class="sec" style="margin:0">Im Ordner (${d.files.length} Titel${size ? `, ${(size / 1048576).toFixed(0)} MB` : ''})</h2>
        ${d.files.length ? `<div class="tracks">${d.files.map((f, i) => `<div class="track" style="cursor:default"><span class="n">${i + 1}</span>
          <span class="tt">${esc(f.title || f.file)}<span class="ta"><span class="badge ${f.format === 'flac' ? 'FLAC' : 'MP3'}">${f.format.toUpperCase()}</span> ${esc(f.artist || '')}${f.album ? ' · ' + esc(f.album) : ''}${f.exists ? '' : ' · <b>Kopie fehlt im Ordner</b>'}${f.track ? '' : ' · Original nicht mehr in der Bibliothek'}</span></span>
          <span class="tbtns">${f.track && !f.exists ? `<button class="link" data-again="${f.track}">Neu kopieren</button> ` : ''}<button class="link" data-rm="${esc(f.file)}">Entfernen</button></span><span class="d">${fmtTime(f.duration)}</span></div>`).join('')}</div>`
          : '<div class="empty" style="text-align:left;padding:0">Noch nichts bereitgestellt.</div>'}
      </section>
    </div>`;
  $$('[data-fmt]', content).forEach((b) => b.addEventListener('click', async () => {
    try { await api.sqFormat(b.dataset.fmt); toast(b.dataset.fmt === 'mp3' ? 'Neue Kopien werden als MP3 angelegt.' : 'Neue Kopien werden als FLAC angelegt.'); route(); } catch (e) { toast(e.message); }
  }));
  $$('[data-rm]', content).forEach((b) => b.addEventListener('click', async () => {
    try { await api.sqRemove({ file: b.dataset.rm }); toast('Kopie entfernt. Dein Original bleibt.'); route(); } catch (e) { toast('Entfernen: ' + e.message); }
  }));
  $$('[data-again]', content).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api.sqCopy(b.dataset.again); toast('Neu kopiert.'); route(); } catch (e) { toast(e.message); b.disabled = false; }
  }));
}

// ---------------------------------------------------------------- Aufräumliste

const CLEAN_TABS = [['no_cover', 'Ohne Cover'], ['no_year', 'Ohne Jahr'], ['dups', 'Duplikate'], ['bad_files', 'Nicht lesbar']];

async function viewCleanup(r) {
  const tab = r.params.get('tab') || 'no_cover';
  content.innerHTML = '<h1 class="page">Aufräumliste</h1><p class="muted">Wird zusammengestellt …</p>';
  const d = await fetch('/api/cleanup').then((x) => { if (!x.ok) throw new Error(x.status); return x.json(); });
  if (current.view !== 'aufraeumen') return;
  const count = { no_cover: d.no_cover.length, no_year: d.no_year.length, dups: d.dup_albums.length + d.dup_tracks.length, bad_files: d.bad_files.length };
  const tagLink = (id) => `<a class="btn" href="#/tags/${encodeURIComponent(id)}">Tags bearbeiten</a>`;
  const albumRow = (a, extra = '') => `<div class="clean-row">
      <a href="#/album/${encodeURIComponent(a.id)}" class="clean-cover">${coverHtml(a, 120)}</a>
      <div class="clean-main"><a href="#/album/${encodeURIComponent(a.id)}"><b>${esc(a.title)}</b></a>
        <span class="muted">${esc(a.artist)}${a.year ? ` · ${a.year}` : ''} · ${a.tracks} Titel · ${esc((a.formats || []).join(', '))}</span>${extra}</div>
      <div class="clean-act">${tagLink(a.id)}</div></div>`;
  const empty = (msg) => `<div class="empty">${msg}</div>`;
  const hint = {
    no_cover: 'Tipp: Im Tag-Editor kannst du ein Cover hochladen oder es von MusicBrainz holen.',
    no_year: 'Tipp: Im Tag-Editor trägt „Titel und Jahr von MusicBrainz eintragen“ das Jahr oft gleich ein.',
    dups: 'Gleiche Alben unter leicht anderem Namen, und Titel, die im selben Album doppelt liegen (z. B. „01.flac“ und „01 (1).flac“). Die Dateien bleiben unangetastet, löschen musst du selbst.',
    bad_files: 'Diese Dateien ließen sich beim Einlesen oder beim Messen der Lautstärke nicht (ganz) lesen. Oft hilft nur, das Album neu zu rippen oder neu herunterzuladen.',
  }[tab];
  const panes = {
    no_cover: () => d.no_cover.length ? d.no_cover.map((a) => albumRow(a)).join('') : empty('Alle Alben haben ein Cover.'),
    no_year: () => d.no_year.length ? d.no_year.map((a) => albumRow(a)).join('') : empty('Alle Alben haben ein Jahr.'),
    dups: () => {
      const groups = d.dup_albums.map((g) => `<div class="clean-group"><span class="kicker">Gleiches Album, ${g.length}×</span>${g.map((a) => albumRow(a)).join('')}</div>`).join('');
      const tracks = d.dup_tracks.map((a) => albumRow(a, `<ul class="clean-files">${a.files.map((fs) => `<li><b>${esc(fs[0].title)}</b> <span class="muted">${fs.length}× (${fs.map((f) => esc(f.file)).join(', ')})</span></li>`).join('')}</ul>`)).join('');
      return (groups || tracks) ? groups + (tracks ? `<div class="clean-group"><span class="kicker">Titel doppelt im Album</span>${tracks}</div>` : '') : empty('Keine Duplikate gefunden.');
    },
    bad_files: () => d.bad_files.length ? d.bad_files.map((b) => `<div class="clean-row">
        <div class="clean-main"><b class="clean-file">${esc(b.file)}</b>
          ${b.errors.map((x) => `<span class="muted">${x.kind === 'tags' ? 'Tags nicht lesbar' : 'Ton nicht (ganz) lesbar'}: ${esc(x.error)}</span>`).join('')}
          ${b.album ? `<span class="muted">Album: ${esc(b.album)}</span>` : ''}</div>
        <div class="clean-act">${b.album_id ? tagLink(b.album_id) : ''}</div></div>`).join('') : empty('Alle Dateien ließen sich lesen.'),
  };
  const ld = d.loudness;
  content.innerHTML = `<h1 class="page">Aufräumliste</h1>
    <div class="seg" role="group" aria-label="Liste" style="margin:4px 0 14px;flex-wrap:wrap">${CLEAN_TABS.map(([k, l]) => `<button data-ctab="${k}" aria-pressed="${k === tab}">${l} <span class="muted">${nf.format(count[k])}</span></button>`).join('')}</div>
    <p class="muted" style="margin:0 0 16px;max-width:720px;line-height:1.55">${hint}${tab === 'bad_files' && ld?.pending ? ` Der Server prüft noch etwa ${nf.format(ld.pending)} Titel.` : ''}</p>
    <div class="clean-list">${panes[tab]()}</div>`;
  $$('[data-ctab]', content).forEach((b) => b.addEventListener('click', () => { location.hash = `#/aufraeumen?tab=${b.dataset.ctab}`; }));
}

// ---------------------------------------------------------------- Gespeicherte Playlists übernehmen
// Dateien aus Apple Music/iTunes (Text, XML, M3U) → jeden Titel bei Spotify suchen → Spotify-Playlist.

const imp = { lists: [], running: false, stop: false, note: '' };
let impPaint = 0;

/** Titel bei Spotify suchen, Ergebnis für alle Geräte merken (ein Titel steht oft in mehreren Playlists). */
function impMatch(t) {
  const key = `sp:imp:${importer.simple(t.artist)}|${importer.simple(t.title)}|${Math.round((t.duration || 0) / 5)}`;
  // Keine Pause per Zeitgeber: Browser bremsen Zeitgeber in Hintergrund-Tabs stark (bis 1 Minute je Titel).
  // Wird Spotify zu schnell, antwortet es mit 429 und spotify.call wartet selbst.
  const search = (q) => spotify.call('/search', { query: { q, type: 'track', limit: 10, market: 'from_token' } });
  return shared(key, 60, () => importer.matchTrack(t, search), { local: false });
}

async function impAddFiles(files) {
  const picked = [...files].filter((f) => importer.isPlaylistFile(f.name));
  if (!picked.length) { toast('Keine Playlist-Dateien dabei (erkannt werden .txt, .xml, .m3u, .m3u8 und .csv).'); return; }
  let added = 0, empty = 0;
  for (const f of picked) {
    try {
      const lists = importer.parse(importer.decode(await f.arrayBuffer()), f.name);
      for (const l of lists) {
        if (!l.tracks.length) { empty++; continue; }
        if (imp.lists.some((x) => x.name === l.name && x.tracks.length === l.tracks.length)) continue;
        imp.lists.push({ ...l, file: f.webkitRelativePath || f.name, results: [], pick: true, created: null });
        added++;
      }
    } catch (e) { console.error(e); empty++; }
  }
  imp.lists.sort((a, b) => collator.compare(a.name, b.name));
  toast(`${added} Playlist${added === 1 ? '' : 's'} eingelesen${empty ? `, ${empty} Datei${empty === 1 ? '' : 'en'} ohne lesbare Titel` : ''}.`);
  viewImport(parseHash());
}

function impStats(l) {
  const c = { sicher: 0, unsicher: 0, fehlt: 0 };
  for (const r of l.results) if (r) c[r.status]++;
  return c;
}
const impDone = (l) => l.results.length === l.tracks.length && l.results.every(Boolean);

async function impRun() {
  if (imp.running) return;
  imp.running = true; imp.stop = false; imp.note = '';
  viewImport(parseHash());
  try {
    for (const l of imp.lists) {
      if (!l.pick || l.created) continue;
      for (let i = 0; i < l.tracks.length; i++) {
        if (imp.stop) return;
        if (l.results[i]) continue;
        const r = await impMatch(l.tracks[i]);
        l.results[i] = { ...r, use: r.status === 'sicher' };
        if (Date.now() - impPaint > 500) { impPaint = Date.now(); impRefresh(); }
      }
    }
  } catch (e) {
    if (e.status === 429 && e.wait) {
      // Spotify-Sperre abwarten und dann von selbst weitermachen
      const at = new Date(Date.now() + e.wait * 1000).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      imp.note = `${e.message} Die Suche macht um etwa ${at} Uhr von selbst weiter (Seite offen lassen). Gefundenes bleibt erhalten.`;
      clearTimeout(imp.resume);
      imp.resume = setTimeout(() => { if (!imp.stop) impRun(); }, (e.wait + 5) * 1000);
    } else {
      imp.note = 'Suche angehalten: ' + e.message + ' Mit „Weiter suchen“ geht es dort weiter, wo sie stehen blieb.';
    }
  } finally {
    imp.running = false;
    impRefresh();
  }
}

function impRefresh() {
  const r = parseHash();
  if (current.view === 'import' && !$('.sheet-back')) viewImport(r);
}

async function impCreate(l) {
  const uris = [...new Set(l.results.filter((r) => r && r.use && r.uri).map((r) => r.uri))];
  if (!uris.length) { toast(`„${l.name}“: kein Titel ausgewählt.`); return false; }
  const p = await spotify.createPlaylist(l.name);
  await spotify.addToPlaylist(p.id, uris);
  l.created = p.id;
  playlistCache = null;
  return uris.length;
}

async function viewImport(r) {
  const head = `<a class="imp-back" href="#/playlists">‹ Playlists</a>`;
  if (!spotify.isConnected()) { content.innerHTML = `${head}<h1 class="page">Playlists übernehmen</h1>${connectPrompt('Die neuen Playlists')}`; return; }
  if (r.arg !== '' && imp.lists[+r.arg]) return viewImportList(r, imp.lists[+r.arg], +r.arg);
  let mine = [];
  try { mine = (await loadPlaylists()).filter((p) => p.mine).map((p) => p.name); } catch { /* egal */ }
  if (current.view !== 'import') return;
  const touch = matchMedia('(pointer: coarse)').matches;
  const row = (l, i) => {
    const s = impStats(l), n = l.results.filter(Boolean).length, done = impDone(l);
    const exists = !l.created && mine.includes(l.name);
    const state = l.created ? `<b class="imp-ok">Bei Spotify angelegt</b> · <a href="#/playlist/${encodeURIComponent(l.created)}">öffnen</a>`
      : n ? `${done ? '' : `Sucht … ${nf.format(n)} von ${nf.format(l.tracks.length)} · `}<span class="imp-ok">${nf.format(s.sicher)} gefunden</span>${s.unsicher ? ` · <span class="imp-maybe">${nf.format(s.unsicher)} unsicher</span>` : ''}${s.fehlt ? ` · <span class="imp-miss">${nf.format(s.fehlt)} nicht bei Spotify</span>` : ''}`
      : 'noch nicht gesucht';
    return `<div class="clean-row">
      <div class="clean-main"><label class="imp-check"><input type="checkbox" data-pick="${i}"${l.pick ? ' checked' : ''}${l.created ? ' disabled' : ''}> <b>${esc(l.name)}</b></label>
        <span class="muted">${nf.format(l.tracks.length)} Titel · ${esc(l.file)}${exists ? ' · <span class="imp-maybe">Eine Playlist mit diesem Namen gibt es bei Spotify schon</span>' : ''}</span>
        <span class="muted">${state}</span>
        ${n && !done ? `<progress max="${l.tracks.length}" value="${n}" class="imp-progress"></progress>` : ''}</div>
      <div class="clean-act">${n ? `<a class="btn" href="#/import/${i}">Titel ansehen</a>` : ''}${done && !l.created ? ` <button class="btn primary" data-create="${i}">Anlegen</button>` : ''}</div></div>`;
  };
  const anyOpen = imp.lists.some((l) => l.pick && !l.created && !impDone(l));
  const ready = imp.lists.filter((l) => l.pick && !l.created && impDone(l));
  content.innerHTML = `${head}
    <h1 class="page">Playlists übernehmen</h1>
    <p class="muted" style="max-width:720px;line-height:1.6">Wähle gespeicherte Playlists aus Apple Music oder iTunes (Export als Text, XML oder M3U), gern auch einen ganzen Ordner. BulldogBeats sucht jeden Titel bei Spotify und legt daraus eine Spotify-Playlist an, die dann hier unter Playlists steht. Was es bei Spotify nicht gibt, siehst du unter „Titel ansehen“.</p>
    <div class="imp-drop" data-drop>
      <div class="row" style="gap:10px;flex-wrap:wrap;justify-content:center">
        <button class="btn" data-files>Dateien wählen</button>${touch ? '' : '<button class="btn" data-folder>Ganzen Ordner wählen</button>'}
      </div>
      ${touch ? '' : '<span class="muted">oder Dateien hierher ziehen</span>'}
      <input type="file" data-in-files multiple accept=".txt,.xml,.m3u,.m3u8,.csv,.tsv,text/plain" hidden>
      <input type="file" data-in-folder webkitdirectory multiple hidden>
    </div>
    ${imp.lists.length ? `
      <div class="row" style="gap:10px;flex-wrap:wrap;margin:22px 0 12px">
        ${imp.running ? '<button class="btn" data-stop>Anhalten</button>' : anyOpen ? `<button class="btn primary" data-run>${imp.lists.some((l) => l.results.length) ? 'Weiter suchen' : 'Bei Spotify suchen'}</button>` : ''}
        ${!imp.running && ready.length ? `<button class="btn${anyOpen ? '' : ' primary'}" data-create-all>${ready.length === 1 ? 'Playlist anlegen' : `Alle ${ready.length} anlegen`}</button>` : ''}
        <button class="btn" data-sel-all>Alle auswählen</button><button class="btn" data-sel-none>Keine</button>
        ${imp.running ? '' : '<button class="btn" data-clear>Liste leeren</button>'}
      </div>
      ${imp.note ? `<p class="imp-note">${esc(imp.note)}</p>` : ''}
      ${imp.running ? '<p class="muted" style="margin:0 0 12px">Spotify erlaubt nur eine gewisse Zahl Anfragen pro Minute; bei vielen Titeln dauert es ein paar Minuten. Lass BulldogBeats dabei im Vordergrund: In einem Tab im Hintergrund bremst der Browser die Suche stark.</p>' : ''}
      <div class="clean-list">${imp.lists.map(row).join('')}</div>` : ''}`;
  const fin = $('[data-in-files]', content), dir = $('[data-in-folder]', content);
  $('[data-files]', content).onclick = () => fin.click();
  if ($('[data-folder]', content)) $('[data-folder]', content).onclick = () => dir.click();
  fin.onchange = () => impAddFiles(fin.files);
  dir.onchange = () => impAddFiles(dir.files);
  const drop = $('[data-drop]', content);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); impAddFiles(e.dataTransfer.files); });
  $$('[data-pick]', content).forEach((c) => c.addEventListener('change', () => { imp.lists[+c.dataset.pick].pick = c.checked; viewImport(r); }));
  const act = (sel, fn) => { const b = $(sel, content); if (b) b.onclick = fn; };
  act('[data-run]', impRun);
  act('[data-stop]', () => { imp.stop = true; clearTimeout(imp.resume); });
  act('[data-sel-all]', () => { imp.lists.forEach((l) => { l.pick = true; }); viewImport(r); });
  act('[data-sel-none]', () => { imp.lists.forEach((l) => { l.pick = false; }); viewImport(r); });
  act('[data-clear]', () => { imp.lists = []; imp.note = ''; viewImport(r); });
  act('[data-create-all]', async (e) => {
    e.target.disabled = true;
    let ok = 0;
    for (const l of ready) {
      try { if (await impCreate(l)) ok++; } catch (err) { toast(`„${l.name}“ anlegen: ${err.message}`); break; }
    }
    if (ok) toast(`${ok} Playlist${ok === 1 ? '' : 's'} bei Spotify angelegt.`);
    viewImport(r);
  });
  $$('[data-create]', content).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    const l = imp.lists[+b.dataset.create];
    try { const n = await impCreate(l); if (n) toast(`„${l.name}“ mit ${nf.format(n)} Titeln bei Spotify angelegt.`); } catch (err) { toast('Anlegen: ' + err.message); }
    viewImport(r);
  }));
}

function viewImportList(r, l, i) {
  const filter = r.params.get('zeigen') || 'alle';
  const s = impStats(l);
  const label = { sicher: 'gefunden', unsicher: 'unsicher', fehlt: 'nicht bei Spotify' };
  const rows = l.tracks.map((t, k) => ({ t, k, m: l.results[k] })).filter(({ m }) => filter === 'alle' || m?.status === filter);
  content.innerHTML = `<a class="imp-back" href="#/import">‹ Playlists übernehmen</a>
    <div class="row" style="gap:16px;justify-content:space-between;flex-wrap:wrap;margin-bottom:8px">
      <h1 class="page">${esc(l.name)}</h1>
      <div class="row" style="gap:10px">${l.created ? `<a class="btn" href="#/playlist/${encodeURIComponent(l.created)}">Bei Spotify angelegt · öffnen</a>` : impDone(l) ? '<button class="btn primary" data-create>Playlist bei Spotify anlegen</button>' : ''}
        ${s.fehlt ? '<button class="btn" data-copy>Fehlende kopieren</button>' : ''}</div>
    </div>
    <p class="muted" style="max-width:760px;line-height:1.6;margin-top:0">Angehakte Titel kommen in die Playlist. Unsichere Treffer sind nicht angehakt: Prüfe sie kurz und hake an, was passt. ${l.created ? 'Die Playlist ist schon angelegt; Änderungen hier wirken sich nicht mehr aus.' : ''}</p>
    <div class="seg" role="group" aria-label="Zeigen" style="margin:4px 0 14px;flex-wrap:wrap">
      ${[['alle', 'Alle', l.tracks.length], ['sicher', 'Gefunden', s.sicher], ['unsicher', 'Unsicher', s.unsicher], ['fehlt', 'Nicht bei Spotify', s.fehlt]].map(([k, t, n]) => `<button data-z="${k}" aria-pressed="${k === filter}">${t} <span class="muted">${nf.format(n)}</span></button>`).join('')}
    </div>
    <div class="imp-list">${rows.map(({ t, k, m }) => `<label class="imp-row ${m ? 'st-' + m.status : ''}">
        <input type="checkbox" data-use="${k}"${m?.use ? ' checked' : ''}${!m?.uri || l.created ? ' disabled' : ''}>
        <span class="imp-src"><b>${esc(t.title)}</b><span class="muted">${esc(t.artist)}${t.album ? ` · ${esc(t.album)}` : ''}${t.duration ? ` · ${fmtTime(t.duration)}` : ''}</span></span>
        <span class="imp-dst">${m?.uri ? `${m.image ? `<img src="${esc(m.image)}" alt="" loading="lazy">` : ''}<span><b>${esc(m.name)}</b><span class="muted">${esc(m.artist)} · ${esc(m.album)} · ${fmtTime(m.duration)}</span></span>` : `<span class="muted">${m ? 'Bei Spotify nicht gefunden' : 'Noch nicht gesucht'}</span>`}</span>
        <span class="imp-tag">${m ? (m.swapped ? 'getauscht' : label[m.status]) : ''}${m && !l.created ? `<button class="btn imp-swap" data-iswap="${k}" title="Andere Version wählen">⇄ Tauschen</button>` : ''}</span></label>`).join('') || '<div class="empty">Nichts in dieser Auswahl.</div>'}</div>`;
  $$('[data-z]', content).forEach((b) => b.addEventListener('click', () => { location.hash = `#/import/${i}?zeigen=${b.dataset.z}`; }));
  $$('[data-use]', content).forEach((c) => c.addEventListener('change', () => { l.results[+c.dataset.use].use = c.checked; }));
  $$('[data-iswap]', content).forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    const k = +b.dataset.iswap, t = l.tracks[k];
    versionPicker(t, l.results[k]?.uri, async (sp) => {
      const imgs = (sp.album?.images ?? []).slice().sort((a, b2) => (a.width || 0) - (b2.width || 0));
      l.results[k] = { status: 'sicher', score: 1, swapped: true, use: true, uri: sp.uri, name: sp.name, artist: (sp.artists || []).map((a) => a.name).join(', '),
        album: sp.album?.name || '', duration: (sp.duration_ms || 0) / 1000, image: (imgs.find((x) => (x.width || 0) >= 64) || imgs[0])?.url || '' };
      viewImportList(r, l, i);
    });
  }));
  const cb = $('[data-create]', content);
  if (cb) cb.onclick = async () => {
    cb.disabled = true;
    try { const n = await impCreate(l); if (n) toast(`„${l.name}“ mit ${nf.format(n)} Titeln bei Spotify angelegt.`); } catch (err) { toast('Anlegen: ' + err.message); cb.disabled = false; return; }
    viewImportList(r, l, i);
  };
  const cp = $('[data-copy]', content);
  if (cp) cp.onclick = async () => {
    const txt = l.tracks.filter((t, k) => l.results[k]?.status === 'fehlt').map((t) => `${t.artist} – ${t.title}${t.album ? ` (${t.album})` : ''}`).join('\n');
    try { await navigator.clipboard.writeText(txt); toast('Liste der fehlenden Titel kopiert.'); } catch { toast('Kopieren ging nicht.'); }
  };
}

// ---------------------------------------------------------------- Spotify-Gerät (iPhone: Spotify Connect)

async function pickDevice() {
  if (!spotify.isConnected()) { toast('Spotify ist nicht verbunden.'); return; }
  let list;
  try { list = await spotify.devices(); } catch (e) { toast('Spotify-Geräte: ' + e.message); return; }
  const chosen = spotify.chosenDevice()?.id;
  sheet('Spotify spielen auf', list.length
    ? list.map((d) => `<button class="sheet-item" data-dev="${esc(d.id)}" aria-pressed="${d.id === chosen}"><b>${esc(d.name)}</b><span class="muted">${esc(d.type)}${d.is_active ? ' · gerade aktiv' : ''}</span></button>`).join('')
    : '<p class="muted" style="margin:0;line-height:1.6">Keine Spotify-App gefunden. Öffne kurz die Spotify-App auf dem Gerät und tippe dann noch einmal hier.</p>', (el) => {
    $$('[data-dev]', el).forEach((b) => b.addEventListener('click', () => {
      spotify.chooseDevice(list.find((d) => d.id === b.dataset.dev));
      closeSheet();
      renderDevice();
      if (current.view === 'wiedergabe') viewPlayer(parseHash());
    }));
  });
}

function renderDevice() {
  const el = $('#device-name');
  const connect = spotify.isConnected() && spotify.playbackMode() === 'connect';
  el.textContent = connect ? `diesem Gerät · Spotify: ${spotify.chosenDevice()?.name || 'wählen'}` : 'diesem Gerät';
  $('.device').classList.toggle('clickable', connect);
}

// ---------------------------------------------------------------- Player-Leiste

const PLAY = '<svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>';

function updateTrack() {
  const t = player.current;
  document.body.classList.toggle('no-track', !t);
  if (!t) return;
  $('#pb-cover').innerHTML = coverHtml(albumFor(t), 120);
  const pb = $('#playerbar'), al = albumFor(t);
  pb.dataset.tintFor = String(t.id);
  coverColor(coverSrc(al, 120)).then((rgb) => {
    if (pb.dataset.tintFor !== String(t.id)) return;
    rgb = rgb || hexRgb(colorsFor(al.id || al.title)[0]);
    if (rgb) { pb.style.setProperty('--pv', tintOf(rgb).cv); pb.classList.add('tinted'); } else pb.classList.remove('tinted');
  });
  $('#pb-title').textContent = t.title;
  $('#pb-sub').textContent = `${t.artist} · ${t.format}`;
  document.title = `${t.title} – ${t.artist}`;
  markPlaying();
  if (current.view === 'wiedergabe') viewPlayer(parseHash());
}

function updatePlayState() {
  const icon = player.playing ? PAUSE : PLAY;
  const label = player.playing ? 'Pause' : 'Wiedergabe';
  for (const b of [$('#btn-play'), $('#btn-mini-play'), content.querySelector('[data-play]')]) {
    if (b) { b.innerHTML = icon; b.setAttribute('aria-label', label); }
  }
  $('#btn-shuffle').setAttribute('aria-pressed', player.shuffle);
  $('#btn-repeat').setAttribute('aria-pressed', player.repeat !== 'off');
  $('#btn-repeat').setAttribute('aria-label', { off: 'Wiederholen: aus', all: 'Wiederholen: alle', one: 'Wiederholen: diesen Titel' }[player.repeat]);
}

let seeking = false;
function setRange(input, frac) { input.value = Math.round(frac * 1000); input.style.setProperty('--p', `${frac * 100}%`); }

function updateTime() {
  const { pos, dur } = player.time();
  const frac = dur ? Math.min(1, pos / dur) : 0;
  if (!seeking) {
    for (const s of [$('#seek'), content.querySelector('[data-seek]')]) if (s) setRange(s, frac);
  }
  for (const el of [$('#t-cur'), content.querySelector('[data-cur]')]) if (el) el.textContent = fmtTime(pos);
  for (const el of [$('#t-dur'), content.querySelector('[data-dur]')]) if (el) el.textContent = fmtTime(dur);
}

function bindSeek(input) {
  if (!input) return;
  input.addEventListener('input', () => { seeking = true; input.style.setProperty('--p', `${input.value / 10}%`); });
  input.addEventListener('change', () => { player.seekFraction(input.value / 1000); seeking = false; });
}

player.addEventListener('track', updateTrack);
player.addEventListener('state', updatePlayState);
player.addEventListener('queue', () => { updatePlayState(); if (current.view === 'wiedergabe') viewPlayer(parseHash()); });
player.addEventListener('time', updateTime);
player.addEventListener('time', updateLyric);
player.addEventListener('time', updateStage);
player.addEventListener('track', renderStage);
player.addEventListener('state', stageState);
player.addEventListener('error', (e) => toast(e.message || 'Wiedergabe nicht möglich.'));

$('#btn-play').onclick = () => player.toggle();
$('#btn-mini-play').onclick = (e) => { e.stopPropagation(); player.toggle(); };
$('#btn-prev').onclick = () => player.prev();
$('#btn-next').onclick = () => player.next();
$('#btn-shuffle').onclick = () => player.toggleShuffle();
$('#btn-repeat').onclick = () => player.cycleRepeat();
$('#pb-now').onclick = () => { if (player.current) location.hash = '#/wiedergabe'; };
bindSeek($('#seek'));
const vol = $('#volume');
vol.max = 100; vol.value = Math.round(player.vol * 100); vol.style.setProperty('--p', `${vol.value}%`);
vol.oninput = () => { player.setVolume(vol.value / 100); vol.style.setProperty('--p', `${vol.value}%`); };

// ---------------------------------------------------------------- Suche, Tastatur, Zurück, Spotify-Knöpfe

$('#search').addEventListener('input', (e) => onSearchInput(e.target.value));
$('#search').addEventListener('focus', () => { if (current.view !== 'suche' && $('#search').value) onSearchInput($('#search').value); });
/* Hell (Vinyl-Rot) oder dunkel (Mitternacht & Kupfer). Ohne Wahl folgt die App dem Gerät. */
function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.dataset.theme = t; else delete root.dataset.theme;
}
$('#theme-btn').onclick = () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark'
    : matchMedia('(prefers-color-scheme: dark)').matches;
  const t = dark ? 'light' : 'dark';
  applyTheme(t);
  store.set('theme', t);
};
$('#back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/alben'));
$('.device').addEventListener('click', () => { if ($('.device').classList.contains('clickable')) pickDevice(); });

const openArtist = (e) => {
  const el = e.target.closest?.('[data-artist]');
  if (!el || (e.type === 'keydown' && e.key !== 'Enter')) return;
  e.preventDefault();
  e.stopPropagation();
  closeSheet();
  location.hash = '#/interpret/' + encodeURIComponent(el.dataset.artist);
};
document.addEventListener('click', openArtist, true);
const openTrackMenu = (e) => {
  const el = e.target.closest?.('[data-tmenu]');
  if (!el || (e.type === 'keydown' && e.key !== 'Enter')) return;
  e.preventDefault();
  e.stopPropagation();
  const t = rowTracks.get(el.dataset.tmenu);
  if (t) trackMenu(t);
};
document.addEventListener('click', openTrackMenu, true);
document.addEventListener('keydown', openTrackMenu, true);
document.addEventListener('keydown', openArtist, true);

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-sp-login]')) spotify.login().catch((err) => toast(err.message));
  else if (e.target.closest('[data-sp-logout]')) { spotify.logout(); merge(); playlistCache = null; route(); toast('Spotify ist getrennt.'); }
  else if (e.target.closest('[data-td-login]')) tidal.login().catch((err) => toast(err.message));
  else if (e.target.closest('[data-td-logout]')) { tidal.logout(); tdPlaylistCache = null; route(); toast('Tidal ist getrennt.'); }
});

document.addEventListener('keydown', (e) => {
  const typing = e.target.closest('input, textarea, [contenteditable]') && e.target.type !== 'range';
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    closeSheet();
    if (mobile()) location.hash = '#/suche';
    else { $('#search').focus(); $('#search').select(); }
    return;
  }
  if (e.key === 'Escape' && $('.sheet-back')) { closeSheet(); return; }
  if (typing) { if (e.key === 'Escape') e.target.blur(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey || $('.sheet-back')) return;
  if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); player.toggle(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); e.shiftKey ? player.seekBy(10) : player.next(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); e.shiftKey ? player.seekBy(-10) : player.prev(); }
});

// ---------------------------------------------------------------- Status und Einlesen

let statusTimer, lastStatus = null;

function spotifySourceLine() {
  if (!spotify.configured()) return '<span class="scan">Spotify · keine Client-ID eingetragen</span>';
  if (!spotify.secureOk()) return '<span class="scan">Spotify · nur über die https-Adresse</span>';
  if (!spotify.isConnected()) return '<button data-sp-login>Mit Spotify verbinden</button>';
  const n = lib.albums.filter((a) => a.formats.includes('Spotify')).length;
  const who = spotify.user()?.display_name;
  return `<span>Spotify · ${syncing ? `lädt ${syncNote}` : `${nf.format(n)} Alben`}</span>${who ? `<span class="scan">angemeldet als ${esc(who)}</span>` : ''}
    <button data-sp-logout class="quiet">Spotify trennen</button>`;
}

function tidalSourceLine() {
  if (!tidal.configured()) return '';
  if (!tidal.secureOk()) return '<span class="scan">Tidal · nur über die https-Adresse</span>';
  if (!tidal.isConnected()) return '<button data-td-login>Mit Tidal verbinden</button>';
  return '<span>Tidal · verbunden</span><button data-td-logout class="quiet">Tidal trennen</button>';
}

function renderSources() {
  const st = lastStatus;
  if (!st) return;
  const s = st.scan;
  const scanLine = s.running
    ? `<span class="scan">${esc(s.phase)}${s.total ? `: ${nf.format(s.done)} von ${nf.format(s.total)}` : ''}</span>`
    : `<button id="rescan">Neu einlesen</button>`;
  const missing = s.missing_dirs?.length ? `<span class="scan">Nicht gefunden: ${s.missing_dirs.map(esc).join(', ')}</span>` : '';
  const mp3 = st.tracks.MP3 ? `<span>MP3 · ${nf.format(st.tracks.MP3)} Titel</span>` : '';
  $('#sources').innerHTML = `<div class="nav-title" style="padding:0 0 4px">Quellen</div>
    <span>FLAC · ${nf.format(st.albums.FLAC || 0)} Alben</span>${mp3}
    ${spotifySourceLine()}${tidalSourceLine()}${missing}${scanLine}`;
  $('#rescan')?.addEventListener('click', async () => { await api.scan(false); pollStatus(); });
}

async function pollStatus() {
  clearTimeout(statusTimer);
  let st;
  try { st = await api.status(); } catch { statusTimer = setTimeout(pollStatus, 15000); return; }
  lastStatus = st;
  renderSources();
  if (st.version !== lib.version && lib.version !== null) {
    const changed = await loadLibrary();
    if (changed && LIB_VIEWS.includes(current.view)) route();
  }
  syncSpotify();
  statusTimer = setTimeout(pollStatus, st.scan.running ? 3000 : 60000);
}

spotify.on((ev) => {
  if (ev === 'auth') { renderSources(); renderDevice(); }
  else if (ev === 'device') renderDevice();
  else if (ev?.type === 'error' && player.engine !== 'spotify') toast(ev.message);
});

// ---------------------------------------------------------------- Start

window.addEventListener('hashchange', route);
(async () => {
  document.body.classList.add('no-track');
  try { lastStatus = await api.status(); } catch (e) { console.error(e); }
  try { await spotify.init(lastStatus?.spotify_client_id); } catch (e) { toast(e.message); }
  try { await tidal.init(lastStatus?.tidal_client_id); } catch (e) { toast(e.message); }
  tidal.on(() => renderSources());
  try { await loadLibrary(); } catch (e) { console.error(e); }
  renderDevice();
  loadSq();
  route();
  pollStatus();
  updatePlayState();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
