// BulldogBeats – Oberfläche
import { api, badges, collator, coverColor, coverHtml, coverSrc, esc, hexRgb, tintOf, fmtDuration, fmtTime, initials, colorsFor, setCoverVersions, shared, sortName, store } from './lib.js';
import { Player, IOS, soundSupported } from './player.js';
import * as spotify from './spotify.js';
import * as tidal from './tidal.js';
import * as importer from './importer.js';
import { initCredits } from './credits.js';
import { Listener } from './listen.js';
import { createStats } from './stats.js';
import { createReleases } from './neu.js';
import { createConnections } from './verbindungen.js';
import { createParty } from './party.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const content = $('#content');
const player = new Player($('#audio'));
new Listener(player); // zählt Wiedergaben für die Hörstatistik
const VA = 'Verschiedene Interpreten';
const CHUNK = 270;
const mobile = () => matchMedia('(max-width: 820px)').matches;
const nf = new Intl.NumberFormat('de-DE');

const lib = { local: [], albums: [], byId: new Map(), byKey: new Map(), version: null };
const prefs = { filter: store.get('filter', 'Alle'), source: store.get('source', {}), cols: store.get('cols', 11), tags: store.get('tagFilter', 'alle'), marks: store.get('tagMarks', true) };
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
  setCoverVersions(d.albums);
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

/** Titel zum Sortieren: „Vol. 2“, „Volume 2“ und „- Volume 2“ gelten als gleich, damit Reihen in der richtigen Folge stehen. */
const titleKeys = new Map();
function titleKey(t) {
  t = String(t || '');
  let k = titleKeys.get(t);
  if (k === undefined) {
    k = t.replace(/\b(volume|vol)\b\.?/gi, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || t;
    titleKeys.set(t, k);
  }
  return k;
}
const byTitle = (a, b) => collator.compare(titleKey(a.title), titleKey(b.title)) || collator.compare(a.title, b.title);

const SORTS = {
  artist: { label: 'Interpret', fn: (a, b) => collator.compare(sortName(a.artist), sortName(b.artist)) || (a.year || 0) - (b.year || 0) || byTitle(a, b) },
  title: { label: 'Titel', fn: (a, b) => byTitle(a, b) || (a.year || 0) - (b.year || 0) },
  year: { label: 'Jahr', fn: (a, b) => (a.year || 9999) - (b.year || 9999) || collator.compare(sortName(a.artist), sortName(b.artist)) },
  added: { label: 'Neu hinzugefügt', fn: (a, b) => (b.added || 0) - (a.added || 0) },
};

/** Sortierung je Ansicht: Sampler nach Titel, Solo-Alben nach Interpret (Jürgen 29.12.). Kategorien folgen ihrer Hauptart.
 *  Eine eigene Wahl wird je Ansicht gemerkt (sortBy); „sort“ ist die frühere gemeinsame Einstellung. */
const sortView = () => (current.view === 'kat' ? PARENT_VIEW[catById(current.arg)?.parent] || 'alben' : current.view);
function sortOf(view = sortView()) {
  const own = store.get('sortBy', {})?.[view];
  if (SORTS[own]) return own;
  if (view === 'sampler') return 'title';
  if (view === 'solo') return 'artist';
  const old = store.get('sort', 'artist');
  return SORTS[old] ? old : 'artist';
}
const setSort = (k) => store.set('sortBy', { ...store.get('sortBy', {}), [sortView()]: k });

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
function syncSpotify(force = false, addedUri = '') {
  if (!spotify.isConnected()) return null;
  if (syncing) return force ? syncing.then(() => syncSpotify(true, addedUri)) : syncing;
  if (!force && Date.now() - spotify.cachedAt() < 30 * 60e3) return null;
  const previous = spotify.cachedAlbums();
  syncing = spotify.savedAlbums((n, total) => { syncNote = `${nf.format(n)} von ${nf.format(total || n)}`; renderSources(); }, addedUri)
    .then((albums) => { if (albums === previous) return; merge(); if (LIB_VIEWS.includes(current.view)) route(); })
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
async function findOnSpotify(a, report = false) {
  const q = isVA(a.artist) ? `album:${a.title}` : `album:${a.title} artist:${a.artist}`;
  const res = await spotify.findAlbums(q).catch(e => { if (report) throw e; return null; });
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
  const top = [...LIB_VIEWS, 'suche', 'playlists', 'offline', 'klang', 'aufraeumen', 'musikordner', 'spotifyordner', 'sicherung', 'verbindungen', 'mitwirkende', 'statistik', 'neu'];
  $('#back').hidden = top.includes(r.view) || r.view === 'wiedergabe';
  const navKey = r.view === 'person' ? 'mitwirkende' : ['album', 'interpret', 'tidal'].includes(r.view) ? null : ['playlist', 'tidalliste', 'import'].includes(r.view) ? 'playlists' : r.view === 'kat' ? `kat:${r.arg}` : r.view === 'jahre' ? 'alben' : r.view;
  if (r.view === 'kat' && !$(`.nav-link[data-nav="kat:${r.arg}"]`)) renderNavCats();
  if (['playlist', 'playlists'].includes(r.view) || $('.nav-link.pl-item.active')) renderNavPlaylists();
  const plKey = r.view === 'playlist' && $(`.nav-link.pl-item[data-nav="playlist:${CSS.escape(r.arg)}"]`) ? `playlist:${r.arg}`
    : r.view === 'playlists' && r.params.get('ordner') && $(`.nav-link.pl-folder[data-nav="plf:${CSS.escape(r.params.get('ordner'))}"]`) ? `plf:${r.params.get('ordner')}` : null;
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.nav === (plKey || navKey)));
  const tab = { alben: 'alben', kat: 'alben', solo: 'alben', sampler: 'alben', soundtracks: 'alben', interpreten: 'alben', jahre: 'alben', album: 'alben', interpret: 'alben', tidal: 'alben', suche: 'suche', playlists: 'playlists', playlist: 'playlists', tidalliste: 'playlists', import: 'playlists', offline: 'offline', klang: 'offline', aufraeumen: 'offline', musikordner: 'offline', spotifyordner: 'offline', mitwirkende: 'offline', person: 'offline', statistik: 'offline', neu: 'offline', sicherung: 'offline', verbindungen: 'offline' }[r.view];
  $$('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  if (r.view !== 'suche' && document.activeElement !== $('#search')) $('#search').value = '';

  const views = { alben: viewLibrary, kat: viewLibrary, solo: viewLibrary, sampler: viewLibrary, soundtracks: viewLibrary, interpreten: viewLibrary, jahre: viewLibrary, album: viewAlbum, interpret: viewArtist, suche: viewSearch, wiedergabe: viewPlayer, playlists: viewPlaylists, playlist: viewPlaylist, import: viewImport, offline: viewOffline, tidal: viewTidalAlbum, tidalliste: viewTidalPlaylist, tags: viewTags, klang: viewSound, aufraeumen: viewCleanup, musikordner: viewFolders, spotifyordner: viewSpotifyFolder, mitwirkende: credits.viewPeople, person: credits.viewPerson, statistik: viewStats, neu: viewReleases, sicherung: viewBackup, verbindungen: viewConnections };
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
  const sortChips = albumView ? `<div class="chips"><span class="label">Sortieren:</span>${Object.entries(SORTS).map(([k, s]) => `<button class="chip" data-sort="${k}" aria-pressed="${sortOf() === k}">${s.label}</button>`).join('')}</div>` : '';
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
  $$('[data-sort]', content).forEach((b) => b.addEventListener('click', () => { setSort(b.dataset.sort); memory.delete(current.key); route(); }));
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
    <button class="sheet-item" data-m="credits"><b>Mitwirkende und andere Fassungen</b><span class="muted">Wer dabei war und von wem das Original ist</span></button>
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
    el.querySelector('[data-m=credits]').onclick = () => credits.songSheet(t);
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

const isLocalId = (id) => !String(id).includes(':');

/** Interpreten als Verweise auf ihre Seite (mehrere, mit Komma getrennt, einzeln). */
const artistLinks = (names) => String(names || '').split(', ').filter(Boolean)
  .map((n) => `<span class="alink" role="link" tabindex="0" data-artist="${esc(n)}">${esc(n)}</span>`).join(', ');

const tdTile = (a, sub) => `<a class="tile" href="#/tidal/${encodeURIComponent(a.tidalId)}">${coverHtml(a, 300)}
  <span class="t1">${esc(a.title)}</span><span class="t2">${esc(sub ?? `${a.artist}${a.year ? ' · ' + a.year : ''}`)}</span>${badges(['Tidal'])}</a>`;
const albumTile = (a, sub) => `<a class="tile${pick?.has(a.id) ? ' picked' : ''}" data-aid="${esc(a.id)}" href="#/album/${encodeURIComponent(a.id)}">${coverHtml(a, 300)}${tagMark(a)}
  <span class="t1" title="${esc(a.title)}">${esc(a.title)}</span><span class="t2">${esc(sub ?? `${a.artist}${a.year ? ' · ' + a.year : ''}`)}</span>${badges(a.formats)}</a>`;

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
  io.upTo = (i) => { if (i >= shown) more(i - shown + CHUNK); }; // bis zu diesem Eintrag aufbauen
  return io;
}

/** Buchstabenleiste: Klick (oder Wischen am iPhone) springt zum Buchstaben. items: Liste mit { letter } als Überschriften. */
const ABC = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
function letterBar(grid, items, feed) {
  const at = new Map();
  items.forEach((it, i) => { if (it.letter && !at.has(it.letter)) at.set(it.letter, i); });
  const bar = document.createElement('nav');
  bar.className = 'abc';
  bar.setAttribute('aria-label', 'Zu Buchstaben springen');
  bar.innerHTML = ABC.map((l) => `<button data-l="${l}"${at.has(l) ? '' : ' disabled'} aria-label="${l === '#' ? 'Ziffern und Zeichen' : l}">${l}</button>`).join('');
  grid.before(bar);
  let last = null;
  const go = (l) => {
    if (!at.has(l)) return;
    last = l;
    $$('button', bar).forEach((b) => b.classList.toggle('on', b.dataset.l === l));
    feed.upTo(at.get(l));
    const head = grid.children[at.get(l)];
    // Kacheln außerhalb des Bilds haben erst nur eine geschätzte Höhe: nach dem Aufbau nachrücken.
    let n = 4;
    const align = () => { if (last !== l || !head.isConnected) return; head.scrollIntoView({ block: 'start' }); if (--n) requestAnimationFrame(align); };
    align();
  };
  // Wer selbst weiterscrollt, ist nicht mehr beim gewählten Buchstaben
  const clear = () => { last = null; bar.querySelector('.on')?.classList.remove('on'); };
  grid.addEventListener('wheel', clear, { passive: true });
  grid.addEventListener('touchmove', clear, { passive: true });
  bar.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) go(b.dataset.l); });
  bar.addEventListener('touchmove', (e) => {
    e.preventDefault();
    const t = e.touches[0];
    const l = document.elementFromPoint(t.clientX, t.clientY)?.closest?.('.abc button')?.dataset.l;
    if (l && l !== last) go(l);
  }, { passive: false });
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
    const sorted = list.slice().sort(SORTS[sortOf()].fn);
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
    const feed = infiniteGrid(grid, items, (it) => it.letter
      ? `<div class="letter">${esc(it.letter)}</div>`
      : `<a class="tile artist-tile" href="#/interpret/${encodeURIComponent(it.name)}">${artistCover(it.name, it.cover)}
          <span class="t1">${esc(it.name)}</span><span class="t2">${it.n} ${it.n === 1 ? 'Album' : 'Alben'}</span></a>`, mem?.count);
    if (artists.length) letterBar(grid, items, feed);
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

function artistCover(name, album) {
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
  let spProblem = '';
  let spState = a.sources.Spotify ? 'ok' : spotify.isConnected() ? 'search' : 'off';

  const spotifyLine = () => {
    if (spState === 'off') return '<span class="muted">Spotify ist nicht verbunden</span>';
    if (spState === 'search') return '<span class="muted">bei Spotify: wird gesucht …</span>';
    if (spState === 'error') return `<span class="muted">${esc(spProblem)}</span>`;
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
        ${isLocalId(a.id) ? '<div class="box" id="album-credits" hidden></div>' : ''}
        <div class="box about"><h3>Über das Album</h3>${a.label ? `<p>Label: ${esc(a.label)}</p>` : ''}<div class="mb-info" id="album-mb"></div>${wikiLinks(wikiQ + ' Album', wikiQ + ' album')}${albumRefs(a.artist, a.title)}</div>
      </aside>
    </div>`;
    albumMb(a);
    if (isLocalId(a.id)) credits.albumBox(a);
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
        syncSpotify(true, a.spotify.uri);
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
      if (!sid) { const found = await findOnSpotify(a, true); if (found) { sid = found.spotify.id; a.spotify = found.spotify; } }
      if (sid) { a.sources.Spotify = (await spAlbum(sid)).trackList; spState = 'ok'; } else spState = 'missing';
    } catch (e) { spState = 'error'; spProblem = e.status === 429 ? e.message : 'Spotify gerade nicht erreichbar.'; }
    if (current.key === r.key) { const top = content.scrollTop; render(); content.scrollTop = top; }
  }
}

function markPlaying() {
  const id = String(player.current?.id ?? '');
  $$('.track', content).forEach((b) => b.classList.toggle('playing', b.dataset.id === id));
}

// ---------------------------------------------------------------- Mitwirkende und Fassungen (credits.js)

const credits = initCredits({ content, player, sheet, remember, menuBtn, artistLinks, albumTile, markPlaying,
  isOwn: (t) => isOwnTrack(t), current: () => current, album: (id) => lib.byId.get(id), ready: () => (lib.version ? null : loadLibrary()) });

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
    <div id="artist-credits"></div>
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
  credits.artistHint($('#artist-credits'), d.name);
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
    const more = content.querySelector('.bio [data-more]');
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
  if (el && info?.partial && (info.missing ?? ['disco']).includes('disco') && !info.discography?.length && current.key === artistPage.key) {
    el.innerHTML = '<p class="muted">Die Diskografie ist vorübergehend nicht verfügbar. Bitte später erneut öffnen.</p>';
    return;
  }
  if (!el || !info?.found || !info.discography?.length || current.key !== artistPage.key) return;
  const list = info.discography.filter((g) => artistPage.discoAll || g.kind === 'studio');
  const spKnown = Array.isArray(artistPage.sp);
  // „fehlt überall“ nur, wenn Spotifys Liste ganz da ist; sonst könnte das Album dort noch kommen
  const all = spKnown ? !artistPage.spOpen : !spotify.isConnected() && Array.isArray(artistPage.td);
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
      status = `<span class="st miss">${all ? 'fehlt überall' : spKnown ? 'bisher nicht gefunden' : 'nicht in deiner Sammlung'}</span>`;
    }
    const inner = `<span class="y">${g.year || '–'}</span><span class="t">${esc(g.title)}${g.kind !== 'studio' ? `<span class="k">${esc(g.kind)}</span>` : ''}</span><span class="s">${status}</span>`;
    return href ? `<a class="disco-row" href="${href}">${inner}</a>` : `<div class="disco-row miss">${inner}</div>`;
  }).join('');
  const what = artistPage.discoAll ? 'Alben' : 'Studioalben';
  const stream = [spKnown && 'Spotify', Array.isArray(artistPage.td) && 'Tidal'].filter(Boolean).join(' oder ');
  const sum = [`${nOwn} hast du`, stream ? `${nSp} nur bei ${stream}` : '', `${nMiss} ${all ? 'fehlen überall' : spKnown ? 'bisher nicht gefunden (die Spotify-Liste ist noch nicht vollständig)' : 'fehlen in deiner Sammlung'}`].filter(Boolean).join(', ');
  el.innerHTML = `<section class="stack" style="gap:12px"><div class="row" style="justify-content:space-between;align-items:baseline;gap:12px">
      <h2 class="section">Diskografie</h2>
      <button class="link" data-disco-all>${artistPage.discoAll ? 'Nur Studioalben' : 'Auch Live-Alben und Zusammenstellungen'}</button></div>
    <p class="muted" style="margin:0">${list.length} ${what} laut MusicBrainz: ${sum}.</p>
    <div class="disco">${rows}</div></section>`;
  el.querySelector('[data-disco-all]').onclick = () => { artistPage.discoAll = !artistPage.discoAll; renderDisco(); };
}

/** Albumseite: Erstveröffentlichung und Label laut MusicBrainz. */
const albumMbCache = new Map();
async function albumMb(a, tries = 0) {
  const el = $('#album-mb');
  if (!el) return;
  const k = `${a.artist}|${a.title}`;
  let d = albumMbCache.get(k);
  if (!d) {
    if (!tries) el.innerHTML = '<p class="muted">MusicBrainz wird gefragt …</p>';
    d = await api.albumInfo(a.artist, a.title).catch(() => ({ found: false, error: 'nicht erreichbar' }));
    if (!d.partial && !d.error && !d.pending) albumMbCache.set(k, d); // bei einer Störung nächstes Mal neu fragen
  }
  const now = $('#album-mb');
  if (!now || now !== el) return;
  // Der Server holt den Rest im Hintergrund: ein paarmal nachsehen, solange die Seite offen ist
  const more = d.pending && tries < 8;
  if (more) setTimeout(() => { if ($('#album-mb') === el) albumMb(a, tries + 1); }, 8000);
  if (!d.found && more) { now.innerHTML = '<p class="muted">Nicht in deiner MusicBrainz-Kopie. Im Internet wird noch gesucht …</p>'; return; }
  if (!d.found) {
    const q = new URLSearchParams({ query: `${a.title} ${/^(various|verschiedene)/i.test(a.artist || '') ? '' : a.artist}`.trim(), type: 'release_group', method: 'indexed' });
    now.innerHTML = d.error || d.pending ? '<p class="muted">MusicBrainz konnte die Albumdaten gerade nicht laden. <button class="link" data-mb-retry>Erneut versuchen</button></p>' : `<p class="muted">Bei MusicBrainz nicht automatisch gefunden. <a href="https://musicbrainz.org/search?${q}" target="_blank" rel="noopener">Selbst bei MusicBrainz suchen ↗</a></p>`;
    now.querySelector('[data-mb-retry]')?.addEventListener('click', () => albumMb(a));
    return;
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? new Date(d.date + 'T12:00:00').toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' }) : (d.date || '').slice(0, 4);
  const local = !a.id.includes(':');
  const applied = local && a.mb;
  now.innerHTML = [d.partial && `<p class="muted">${more ? 'Label und Ausgaben werden noch geladen …' : 'Label und Ausgaben lassen sich gerade nicht laden. Beim nächsten Öffnen wird erneut geprüft.'}</p>`, d.fuzzy && `<p class="muted">Bei MusicBrainz gefunden als „${esc(d.title)}“</p>`, date && `<p>Erstveröffentlichung: ${esc(date)}</p>`, d.label && !a.label && `<p>Label: ${esc(d.label)}</p>`,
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
  const el = () => (current.key === key ? $('#artist-spotify') : null);
  const small = (html) => `<p class="muted" style="margin:0;font-size:13px">${html}</p>`;
  const draw = ({ ar, albums, partial, at }) => {
    if (!el()) return;
    if (!ar) { el().innerHTML = '<div data-more><button class="link">Spotify-Interpret erneut suchen</button></div>'; el().querySelector('[data-more] button').onclick = () => load({}); return; }
    const photo = content.querySelector('.artist-photo');
    if (photo && ar.image && !artistPage.spPhoto) {
      photo.querySelectorAll('img').forEach((i) => i.remove());
      photo.insertAdjacentHTML('beforeend', heroImgs(ar.image));
      artistPage.spPhoto = true;
    }
    artistPage.sp = albums;
    artistPage.spOpen = !!partial;
    renderDisco();
    const seen = new Set(shown.map(keyOf));
    const missing = [];
    for (const a of albums) {
      const k = keyOf(a);
      if (seen.has(k)) continue;
      seen.add(k);
      missing.push({ ...a, artists: a.artist, artist: a.artist.split(', ')[0] });
    }
    missing.sort((x, y) => (x.year || 0) - (y.year || 0));
    el().innerHTML = missing.length || partial || Date.now() - (at || 0) > 30 * 864e5 ? `<section class="stack" style="gap:14px"><h2 class="section">Bei Spotify, nicht in deiner Sammlung</h2>
      <div class="grid">${missing.map((a) => albumTile(a, a.year || '')).join('')}</div><div data-more></div></section>` : '';
  };
  el().innerHTML = small('Alben bei Spotify werden geladen …');
  async function load(previous = null) {
    if (!el()) return;
    const target = previous ? el().querySelector('[data-more]') : el();
    if (!target) return;
    target.innerHTML = small(previous ? 'Weitere Alben werden geladen …' : 'Alben bei Spotify werden geladen …');
    try {
      const res = await spotify.artistWithAlbums(name, previous);
      if (!el()) return;
      draw(res);
      const more = el().querySelector('[data-more]');
      const old = Date.now() - (res.at || 0) > 30 * 864e5;
      // Eigene Interpreten vollständig laden, damit die Lückenanzeige stimmt; bei fremden reicht die erste Seite
      if (more && shown.length && ((res.partial && res.offset && res.offset < 100) || (old && !previous))) return load(res);
      if (more && (res.partial || old)) {
        more.innerHTML = `<button class="link" data-next>${res.partial && res.offset ? 'Weitere Spotify-Alben laden' : 'Spotify-Alben aktualisieren'}</button>`;
        more.querySelector('[data-next]').onclick = () => load(res);
      }
    } catch (e) {
      if (!el() || !target.isConnected) return;
      target.innerHTML = small(`${esc(e.status === 429 ? e.message : 'Spotify-Alben gerade nicht erreichbar.')} <button class="link" data-again>Erneut versuchen</button>`);
      target.querySelector('[data-again]').onclick = () => load(previous);
    }
  }
  await load();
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

// Wo gesucht wird: beides, nur eigene Mediathek (FLAC, MP3, gespeicherte Spotify-Alben) oder nur Spotify.
const SCOPES = { beides: 'Beides', mediathek: 'Mediathek', spotify: 'Spotify' };
const searchScope = () => { const s = store.get('searchScope', 'beides'); return SCOPES[s] ? s : 'beides'; };
const showScope = () => $$('[data-scope]').forEach((s) => { s.value = searchScope(); });
document.addEventListener('change', (e) => {
  if (!e.target.matches?.('[data-scope]')) return;
  store.set('searchScope', e.target.value);
  showScope();
  if (current.view === 'suche') viewSearch(parseHash());
});

let searchTimer;
let searchRun = 0; // nur die jüngste Suche darf anzeigen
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
  const run = ++searchRun;
  const scope = searchScope();
  const own = scope !== 'spotify', online = scope !== 'mediathek';
  if (!mobile() && document.activeElement !== $('#search')) $('#search').value = q;
  const box = `<div class="mobile-search" style="margin-bottom:18px"><label class="searchbox"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
    <input id="msearch" type="search" placeholder="Alben, Interpreten, Titel" value="${esc(q)}" autocomplete="off" aria-label="Suchen">
    <select class="search-scope" data-scope aria-label="Wo suchen">${Object.entries(SCOPES).map(([k, l]) => `<option value="${k}"${k === scope ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>`;
  // Das Suchfeld (iPhone) bleibt stehen, sonst verliert es bei jedem Ergebnis den Fokus.
  const show = (html) => {
    const old = content.querySelector('.mobile-search + .search-body');
    if (old) { old.innerHTML = html; return; }
    content.innerHTML = `${box}<div class="search-body">${html}</div>`;
    bindMobileSearch();
  };
  if (!q.trim()) {
    show(`<h1 class="page">Suche</h1><p class="muted">Tippe einen Interpreten, ein Album oder einen Titel ein. ${mobile() ? '' : 'Mit ⌘F kommst du jederzeit ins Suchfeld.'}</p>`);
    return;
  }
  const spQuery = online && spotify.isConnected() ? spotify.search(q).catch((e) => ({ error: e.message })) : Promise.resolve(null);
  const tdQuery = scope === 'beides' && tidal.isConnected() ? tidal.search(q).catch((e) => ({ error: e.message })) : Promise.resolve(null);
  const [res, sp, td, ppl] = await Promise.all([own ? api.search(q) : { albums: [], tracks: [] }, spQuery, tdQuery, own ? credits.find(q) : [], lib.version ? null : loadLibrary()]);
  if (current.key !== key || run !== searchRun) return;
  const norm = (s) => String(s).toLocaleLowerCase('de').normalize('NFD').replace(/\p{M}/gu, '');
  const nq = norm(q);
  const names = new Set((own ? lib.albums : []).map((a) => a.artist).filter((n) => n !== VA && nq.split(/\s+/).every((w) => norm(n).includes(w))));
  for (const ar of sp?.artists?.items ?? []) if (ar) names.add(ar.name);
  for (const ar of td?.artists ?? []) names.add(ar.name);
  const artists = [...names].slice(0, 14);

  const tracksById = new Map();
  const group = (fmt, al, tr, note = '') => {
    tr.forEach((t) => { tracksById.set(String(t.id), t); remember(t); });
    if (!al.length && !tr.length && !note) return '';
    return `<section class="result-group">
      <div class="row"><span class="group-badge badge ${fmt}">${fmt}</span><span class="muted" style="font-size:13px">${note || `${al.length} ${al.length === 1 ? 'Album' : 'Alben'}${tr.length ? ` · ${tr.length} Titel` : ''}`}</span></div>
      ${al.length || tr.length ? `<div class="result-cols">
        <div class="grid">${al.slice(0, 12).map((a) => albumTile(a)).join('')}</div>
        <div class="tracks">${tr.map(trackRow).join('')}</div>
      </div>` : ''}</section>`;
  };
  let spGroup = '';
  if (scope === 'spotify' && !spotify.isConnected()) spGroup = group('Spotify', [], [], 'Spotify ist nicht verbunden. Bitte zuerst verbinden oder im Suchfeld „Mediathek“ wählen.');
  else if (scope === 'mediathek') {
    // Bei Spotify gespeicherte Alben gehören zur Mediathek; was auch als Datei da ist, steht schon bei FLAC/MP3.
    const words = nq.split(/\s+/).filter(Boolean);
    spGroup = group('Spotify', lib.albums.filter((a) => a.formats.includes('Spotify') && !isLocal(a) && words.every((w) => norm(`${a.artist} ${a.title}`).includes(w))), []);
  } else if (sp?.error) spGroup = group('Spotify', [], [], 'Spotify antwortet gerade nicht: ' + sp.error);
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
  const body = (scope === 'mediathek' ? [local('FLAC'), local('MP3'), spGroup] : [spGroup, local('FLAC'), local('MP3'), tdGroup]).join('');
  const order = [spotify.isConnected() ? 'Spotify, dann FLAC, dann MP3' : 'FLAC, dann MP3 (Spotify ist nicht verbunden)', tidal.isConnected() ? ', dann Tidal' : ''].join('');
  show(`<div class="stack" style="gap:30px">
    <div class="stack" style="gap:6px"><h1 class="page" style="font-size:30px">Ergebnisse für „${esc(q)}“</h1>
      <span class="muted">${scope === 'mediathek' ? 'Nur in deiner Mediathek gesucht.' : scope === 'spotify' ? 'Nur bei Spotify gesucht.' : `Reihenfolge: ${order}. Alle Treffer werden gezeigt.`}</span></div>
    ${artists.length ? `<section class="result-group"><h2 class="section" style="font-size:18px">Interpreten</h2><div class="chips">${artists.map((n) => `<a class="chip" href="#/interpret/${encodeURIComponent(n)}">${esc(n)}</a>`).join('')}</div></section>` : ''}
    ${credits.searchRow(ppl)}
    ${body || (artists.length || ppl.length ? '' : '<p class="muted">Nichts gefunden.</p>')}
  </div>`);
  $$('.track', content).forEach((b) => b.addEventListener('click', () => {
    const t = tracksById.get(b.dataset.id);
    if (t) player.playList([t], 0);
  }));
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
const spotifyTarget = () => (spotify.playbackMode() === 'connect' ? `Spotify-App auf ${spotify.chosenDevice()?.name || 'deinem Gerät'}` : spotify.playbackMode() === 'mac' ? 'über die Spotify-App auf diesem Mac' : 'auf diesem Gerät');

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
      <div id="song-credits"></div>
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
        <button class="link" data-party>Partymodus</button>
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
  content.querySelector('[data-party]').onclick = () => party.open();
  content.querySelector('[data-prev]').onclick = () => player.prev();
  content.querySelector('[data-next]').onclick = () => player.next();
  content.querySelector('[data-play]').onclick = () => player.toggle();
  bindSeek(content.querySelector('[data-seek]'));
  updatePlayState();
  updateTime();
  if (tab === 'lyrics') loadLyrics(t);
  if (tab === 'info') credits.songInto($('#song-credits'), t);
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

// ---------------------------------------------------------------- Partymodus (party.js)

/** Liedtext für den Partymodus. `early` bekommt den Originaltext schon, während die Übersetzung noch lädt. */
async function partyLyrics(t, early) {
  let d = lyricsCache.get(t.id);
  if (!d) {
    d = await api.lyrics({ artist: t.artist, title: t.title, album: t.album || '', duration: Math.round(t.duration || 0), track: t.source === 'spotify' ? '' : t.id });
    if (!d.error) lyricsCache.set(t.id, d);
  }
  if (!d.found || !(d.synced || d.plain)) return null;
  const build = () => {
    const de = showDe() && Array.isArray(d.trans?.lines) ? d.trans.lines : [];
    const lines = lyricLines(d).map((l, i) => ({ ...l, de: de[i] || '' }));
    return { synced: !!d.synced, lines: d.synced ? lines.filter((l) => l.t != null && l.text) : lines };
  };
  if (showDe() && !d.trans) {
    early(build());
    const tr = await api.lyricsDe(t.artist, t.title).catch(() => null);
    if (tr && !tr.error) d.trans = tr;
  }
  return build();
}
const party = createParty({ player, albumFor, lyrics: partyLyrics, showDe, setDe: (on) => store.set('lyricsDe', on), toast });
$('#btn-party').onclick = () => party.open();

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
    // Erst nachschlagen, wenn das Lied ein paar Sekunden läuft: Beim Durchklicken kostete sonst jedes Lied
    // bis zu 11 Anfragen, und Spotify bremste dann auch das Abspielen.
    if (spotify.isConnected()) await new Promise((ok) => setTimeout(ok, 5000));
    if (!content.querySelector('#stage .stage-show') || String(player.current?.id) !== String(t.id)) return;
    const [sp, info] = await Promise.all([
      spotify.isConnected() ? spotify.artistPics(artist).catch(() => null) : null,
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
let plList = null; // zuletzt geladene Spotify-Playlists (für die Seitenleiste)
async function loadPlaylists(force = false) {
  if (!playlistCache || force) playlistCache = spotify.playlists().then((l) => (plList = l)).catch((e) => { playlistCache = null; throw e; });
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

// ---------------------------------------------------------------- Playlists ordnen und spiegeln (Jürgen 20.12.2026)
// Ordner, eigene Reihenfolge, Favoriten und „Zuletzt gelöscht“ stehen nur in BulldogBeats (Spotify gibt
// beides über seine Schnittstelle nicht heraus). Spiegel sind eigene Spotify-Playlists, die der Server
// jeden Morgen aus einer Quelle füllt (Spotify-Charts über kworb.net oder die Playlist eines anderen Nutzers).

let plOrg = null; // { folders, meta, trash, mirrors, server, countries }
let plOrgLoading = null;
let plPage = null; // zuletzt gezeigte Playlist-Seite (für schnelles Neuzeichnen nach dem Ziehen)
async function loadOrg(force = false) {
  if (!plOrgLoading || force) plOrgLoading = api.plOrg().then((d) => (plOrg = d)).catch((e) => { plOrgLoading = null; throw e; });
  return plOrgLoading;
}
const PL_SORTS = { own: 'Eigene Reihenfolge', az: 'A–Z', za: 'Z–A', spotify: 'Wie in Spotify', count: 'Titelzahl', owner: 'Ersteller' };
const PL_FILTERS = { alle: ['Alle', () => true], eigene: ['Eigene', (p) => p.mine], fremde: ['Fremde', (p) => !p.mine], spiegel: ['Spiegel', (p) => !!mirrorOf(p.id)] };
const MODE_TEXT = { replace: 'ersetzt täglich', collect: 'sammelt neue Titel', once: 'einmal kopiert' };
const plSort = () => (PL_SORTS[store.get('plSort', 'own')] ? store.get('plSort', 'own') : 'own');
const mirrorOf = (pid) => plOrg?.mirrors.find((m) => m.playlist === pid);
const metaOf = (pid) => plOrg?.meta[pid] || {};
const folderById = (id) => (id == null ? null : plOrg?.folders.find((f) => f.id === id) || null);
const childFolders = (parent) => (plOrg?.folders || []).filter((f) => (folderById(f.parent) ? f.parent : null) === parent);
const plFolder = (pid) => (folderById(metaOf(pid).folder) ? metaOf(pid).folder : null);
const isPinned = (pid) => !!metaOf(pid).pinned;

function folderChain(id) {
  const out = [];
  for (let f = folderById(id); f && !out.includes(f); f = folderById(f.parent)) out.unshift(f);
  return out;
}

function sortPl(xs, sort, list) {
  const idx = new Map(list.map((p, i) => [p.id, i]));
  const by = {
    own: (a, b) => (metaOf(a.id).pos ?? 1e9) - (metaOf(b.id).pos ?? 1e9) || idx.get(a.id) - idx.get(b.id),
    az: (a, b) => collator.compare(a.name, b.name),
    spotify: (a, b) => idx.get(a.id) - idx.get(b.id),
    za: (a, b) => collator.compare(b.name, a.name),
    count: (a, b) => b.count - a.count || collator.compare(a.name, b.name),
    owner: (a, b) => Number(b.mine) - Number(a.mine) || collator.compare(a.owner || '', b.owner || '') || collator.compare(a.name, b.name),
  }[sort] || ((a, b) => idx.get(a.id) - idx.get(b.id));
  return xs.slice().sort(by);
}
/** Playlists eines Ordners (null = ohne Ordner), ohne die angehefteten Favoriten. */
const playlistsIn = (list, folder, sort = plSort()) => sortPl(list.filter((p) => plFolder(p.id) === folder && !isPinned(p.id)), sort, list);
const pinnedPl = (list) => sortPl(list.filter((p) => isPinned(p.id)), 'own', list);

function fmtWhen(ts) {
  if (!ts) return 'noch nie';
  const d = new Date(ts * 1000), now = new Date();
  const time = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  return days === 0 ? `heute ${time}` : days === 1 ? `gestern ${time}` : `${d.toLocaleDateString('de-DE')} ${time}`;
}
const fmtChartDay = (s) => (s ? s.split('-').reverse().join('.') : '');

/** Fragt nach einem Namen. Ergebnis: der Name oder null. */
function askName(title, value = '', placeholder = 'Name', button = 'Speichern') {
  return new Promise((resolve) => {
    let done = false;
    const el = sheet(title, `<form class="stack" style="gap:12px" data-ask>
      <input class="field" name="name" placeholder="${esc(placeholder)}" required autocomplete="off" value="${esc(value)}">
      <button class="btn primary" style="align-self:flex-start">${esc(button)}</button></form>`, (back) => {
      const f = back.querySelector('[data-ask]');
      f.name.focus(); f.name.select();
      f.onsubmit = (e) => { e.preventDefault(); const v = f.name.value.trim(); if (!v) return; done = true; closeSheet(); resolve(v); };
    });
    new MutationObserver((_, obs) => { if (!el.isConnected) { obs.disconnect(); if (!done) resolve(null); } }).observe(document.body, { childList: true });
  });
}

/** Auswahlfenster mit Einträgen { label, sub, run, danger }. */
function actionSheet(title, items) {
  const list = items.filter(Boolean);
  sheet(title, list.map((x, i) => `<button class="sheet-item${x.danger ? ' danger-item' : ''}${x.indent ? ' sub' : ''}" data-i="${i}"${x.style ? ` style="${x.style}"` : ''}><b>${esc(x.label)}</b>${x.sub ? `<span class="muted">${esc(x.sub)}</span>` : ''}</button>`).join(''), (el) => {
    $$('[data-i]', el).forEach((b) => b.addEventListener('click', async () => { closeSheet(); try { await list[+b.dataset.i].run(); } catch (e) { toast('Das hat nicht geklappt: ' + e.message); } }));
  });
}

async function afterPlChange({ playlists = false, org = false } = {}) {
  if (playlists) { playlistCache = null; await loadPlaylists(true).catch(() => {}); }
  if (org) await loadOrg(true).catch(() => {});
  renderNavPlaylists();
  if (current.view === 'playlists') redrawPlaylists();
  else if (current.view === 'playlist') route();
}

// ---------------------------------------------------------------- Seitenleiste: Playlists aufklappbar

let plOpen = new Set(store.get('plNavOpen', []));
const plFoldIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
function foldToggle(open, label, onToggle) {
  const t = document.createElement('span');
  t.className = 'nav-fold'; t.setAttribute('role', 'button'); t.tabIndex = 0;
  t.setAttribute('aria-expanded', String(open));
  t.setAttribute('aria-label', `${open ? 'Einklappen' : 'Aufklappen'}: ${label}`);
  t.title = open ? 'Einklappen' : 'Aufklappen';
  t.innerHTML = plFoldIcon;
  const go = (e) => { e.preventDefault(); e.stopPropagation(); onToggle(); };
  t.addEventListener('click', go);
  t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') go(e); });
  return t;
}

function dropTarget(el, folder, { pin = false } = {}) {
  el.addEventListener('dragover', (e) => { if (!e.dataTransfer.types.includes('text/bb-pl')) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; el.classList.add('drop-into'); });
  el.addEventListener('dragleave', () => el.classList.remove('drop-into'));
  el.addEventListener('drop', (e) => {
    const ids = (e.dataTransfer.getData('text/bb-pl') || '').split(',').filter(Boolean);
    el.classList.remove('drop-into');
    if (!ids.length) return;
    e.preventDefault(); e.stopPropagation();
    if (pin) { if (ids.length > 1) pinMany(ids, true); else setPinned(ids[0], true); }
    else if (ids.length > 1) movePlMany(ids, folder, null); else movePl(ids[0], folder, null);
  });
}

function renderNavPlaylists() {
  const head = $('.nav-link[data-nav="playlists"]');
  if (!head) return;
  $$('.nav-link.pl').forEach((a) => a.remove());
  head.querySelector('.nav-fold')?.remove();
  const list = plList;
  if (!spotify.isConnected() || !list || !plOrg || !list.length) { head.classList.remove('has-subs'); return; }
  head.classList.add('has-subs');
  const r = parseHash();
  const activeId = r.view === 'playlist' ? r.arg : null;
  const focusId = r.view === 'playlists' ? +r.params.get('ordner') || null : null;
  const activeChain = activeId ? folderChain(plFolder(activeId)).map((f) => `f${f.id}`) : focusId ? folderChain(focusId).slice(0, -1).map((f) => `f${f.id}`) : [];
  if (activeId && !plFolder(activeId) && !isPinned(activeId) && plOrg.folders.length) activeChain.push('none');
  const folded = navFolded.has('playlists') && !activeId && !focusId;
  head.append(foldToggle(!folded, 'Playlists', () => {
    if (navFolded.has('playlists')) navFolded.delete('playlists'); else navFolded.add('playlists');
    store.set('navFolded', [...navFolded]);
    renderNavPlaylists();
  }));
  if (folded) return;
  const toggleOpen = (key) => { if (plOpen.has(key)) plOpen.delete(key); else plOpen.add(key); store.set('plNavOpen', [...plOpen]); renderNavPlaylists(); };
  let after = head;
  const add = (cls, text, depth, href, nav) => {
    const a = document.createElement('a');
    a.className = `nav-link sub pl ${cls}`;
    if (href) a.href = href;
    if (nav) a.dataset.nav = nav;
    a.style.paddingLeft = `${26 + depth * 14}px`;
    a.textContent = text;
    a.title = text;
    after.after(a); after = a;
    return a;
  };
  const addPl = (p, depth, pin) => add(`pl-item${pin ? ' pin' : ''}`, `${pin ? '★ ' : ''}${p.name}`, depth, `#/playlist/${encodeURIComponent(p.id)}`, `playlist:${p.id}`);
  for (const p of pinnedPl(list)) addPl(p, 0, true);
  const addFolder = (f, depth, guard = new Set()) => {
    if (guard.has(f.id)) return;
    guard.add(f.id);
    const key = `f${f.id}`;
    const open = plOpen.has(key) || activeChain.includes(key);
    const a = add('pl-folder has-subs', f.name, depth, `#/playlists?ordner=${f.id}`, `plf:${f.id}`);
    a.addEventListener('click', () => { if (!plOpen.has(key)) { plOpen.add(key); store.set('plNavOpen', [...plOpen]); } });
    a.append(foldToggle(open, f.name, () => toggleOpen(key)));
    dropTarget(a, f.id);
    if (!open) return;
    for (const c of childFolders(f.id)) addFolder(c, depth + 1, guard);
    for (const p of playlistsIn(list, f.id, 'own')) addPl(p, depth + 1);
  };
  for (const f of childFolders(null)) addFolder(f, 0);
  const loose = playlistsIn(list, null, 'own');
  if (!plOrg.folders.length) { for (const p of loose) addPl(p, 0); }
  else if (loose.length) {
    const open = plOpen.has('none') || activeChain.includes('none');
    const a = add('pl-folder has-subs muted-folder', 'Ohne Ordner', 0, '#/playlists', null);
    a.addEventListener('click', (e) => { e.preventDefault(); toggleOpen('none'); });
    a.append(foldToggle(open, 'Ohne Ordner', () => toggleOpen('none')));
    dropTarget(a, null);
    if (open) for (const p of loose) addPl(p, 1);
  }
  $$('.nav-link.pl-item').forEach((a) => a.classList.toggle('active', a.dataset.nav === `playlist:${activeId}`));
  $$('.nav-link.pl-folder').forEach((a) => a.classList.toggle('active', !!focusId && a.dataset.nav === `plf:${focusId}`));
  if ((activeId && $(`.nav-link.pl-item[data-nav="playlist:${CSS.escape(activeId)}"]`)) || (focusId && $(`.nav-link.pl-folder[data-nav="plf:${focusId}"]`))) head.classList.remove('active');
}

// ---------------------------------------------------------------- Seite „Playlists“

async function viewPlaylists(r) {
  if (!spotify.isConnected()) {
    content.innerHTML = `<h1 class="page">Playlists</h1><p class="muted">Lädt …</p>`;
    const td = await tidalPlaylistsSection(r.params.has('neu'));
    if (current.key === r.key) content.innerHTML = `<div class="stack" style="gap:24px"><h1 class="page">Playlists</h1>${connectPrompt('Spotify-Playlists')}${td}</div>`;
    return;
  }
  if (!plPage?.list) content.innerHTML = '<h1 class="page">Playlists</h1><p class="muted">Lädt …</p>';
  const [list, td] = await Promise.all([loadPlaylists(r.params.has('neu')), tidalPlaylistsSection(r.params.has('neu')), loadOrg(true).catch(() => null)]);
  if (current.key !== r.key) return;
  const focus = folderById(+r.params.get('ordner') || null)?.id ?? null;
  if (focus !== plPage?.focus) { plPick = null; plQuery = ''; }
  plPage = { list, td, key: r.key, focus };
  await applyFolderRules(list).catch(() => {});
  drawPlaylists();
  renderNavPlaylists();
  if (r.params.has('spiegel')) { history.replaceState(null, '', '#/playlists'); current.key = '/playlists'; plPage.key = current.key; mirrorDialog(); }
  if (plOrg?.mirrors.some((m) => m.running)) watchMirrors();
}

function redrawPlaylists() {
  if (!plPage || current.view !== 'playlists') return;
  plPage.list = plList || plPage.list;
  const top = content.scrollTop;
  const q = content.querySelector('[data-plq]');
  const hadFocus = q && document.activeElement === q, caret = q?.selectionStart;
  drawPlaylists();
  content.scrollTop = top;
  if (hadFocus) { const n = content.querySelector('[data-plq]'); n.focus(); n.setSelectionRange(caret, caret); }
}

const folderPathText = (pid) => folderChain(plFolder(pid)).map((f) => f.name).join(' › ') || (isPinned(pid) ? 'Favoriten' : 'Ohne Ordner');

function plBadge(p) {
  const m = mirrorOf(p.id);
  return m ? `<span class="badge mirror" title="${esc(m.label || '')}">↻ Spiegel${m.running ? ' · läuft' : m.last_error ? ' · Fehler' : m.active ? '' : ' · pausiert'}</span>`
    : !p.mine ? `<span class="badge foreign" title="Gehört ${esc(p.owner || 'jemand anderem')}">${esc(p.owner || 'fremd')}</span>` : '';
}

function plTile(p, drag, showPath) {
  const m = mirrorOf(p.id);
  const badge = plBadge(p);
  const picked = plPick?.has(p.id);
  return `<div class="tile pl-tile${picked ? ' picked' : ''}" data-pl="${esc(p.id)}"${drag ? ' draggable="true"' : ''}>
    <a class="pl-link" href="#/playlist/${encodeURIComponent(p.id)}" draggable="false">${coverHtml({ id: 'pl:' + p.id, title: p.name, artist: p.owner || '', image: p.image }, 300)}
    <span class="t1">${isPinned(p.id) ? '★ ' : ''}${esc(p.name)}</span><span class="t2">${showPath ? `${esc(folderPathText(p.id))} · ` : ''}${nf.format(p.count)} Titel${m?.last_ok ? ` · ${esc(fmtWhen(m.last_ok))}` : ''}</span></a>
    ${badge ? `<div class="badges">${badge}</div>` : ''}
    ${plPick ? `<span class="pl-check" aria-hidden="true">${picked ? '✓' : ''}</span>` : `<button class="pl-more" data-plmenu="${esc(p.id)}" aria-label="Mehr zu ${esc(p.name)}" title="Ordner, Favorit, Löschen …">⋯</button>`}</div>`;
}

/** Kompakte Zeile für die Listenansicht (bei vielen Playlists übersichtlicher). */
function plRow(p, drag, showPath) {
  const picked = plPick?.has(p.id);
  return `<div class="pl-tile pl-row${picked ? ' picked' : ''}" data-pl="${esc(p.id)}"${drag ? ' draggable="true"' : ''}>
    ${plPick ? `<span class="pl-check" aria-hidden="true">${picked ? '✓' : ''}</span>` : ''}
    <a class="pl-link" href="#/playlist/${encodeURIComponent(p.id)}" draggable="false">${coverHtml({ id: 'pl:' + p.id, title: p.name, artist: '', image: p.image }, 120)}
      <span class="t1">${isPinned(p.id) ? '★ ' : ''}${esc(p.name)}</span>
      <span class="pl-row-badge">${plBadge(p)}</span>
      <span class="t2 pl-row-path">${showPath ? esc(folderPathText(p.id)) : esc(p.mine ? '' : p.owner || '')}</span>
      <span class="t2 pl-row-n">${nf.format(p.count)} Titel</span></a>
    ${plPick ? '' : `<button class="pl-more" data-plmenu="${esc(p.id)}" aria-label="Mehr zu ${esc(p.name)}" title="Ordner, Favorit, Löschen …">⋯</button>`}</div>`;
}

const normQ = (s) => String(s).toLocaleLowerCase('de').normalize('NFD').replace(/\p{M}/gu, '');

function drawPlaylists() {
  const { list, td, focus } = plPage;
  const sort = plSort();
  const filter = PL_FILTERS[store.get('plFilter', 'alle')] ? store.get('plFilter', 'alle') : 'alle';
  const asList = store.get('plView', 'kacheln') === 'liste';
  const nq = normQ(plQuery.trim());
  const ok = (p) => PL_FILTERS[filter][1](p) && (!nq || normQ(p.name).includes(nq) || normQ(p.owner || '').includes(nq));
  const drag = sort === 'own' && !mobile() && !nq;
  const pageFolded = new Set(store.get('plPageFolded', []));
  const grid = (xs, showPath = false) => (xs.length ? (asList ? `<div class="pl-list">${xs.map((p) => plRow(p, drag, showPath)).join('')}</div>`
    : `<div class="grid pl-grid">${xs.map((p) => plTile(p, drag, showPath)).join('')}</div>`) : '');
  const countIn = (fid) => playlistsIn(list, fid).filter(ok).length + childFolders(fid).reduce((s, c) => s + countIn(c.id), 0);
  const section = (key, title, depth, folder, body, n, extra = '') => {
    const open = !pageFolded.has(key);
    const H = depth ? 'h3' : 'h2';
    const link = folder != null && folder !== focus ? `<a class="pl-open" href="#/playlists?ordner=${folder}" title="Nur diesen Ordner zeigen">öffnen</a>` : '';
    return `<section class="pl-section depth-${Math.min(depth, 3)}" data-sec="${key}" data-folder="${folder ?? ''}">
      <div class="pl-head" data-drop="${folder ?? ''}">
        <button class="pl-fold" data-fold="${key}" aria-expanded="${open}" aria-label="${open ? 'Einklappen' : 'Aufklappen'}: ${esc(title)}">${plFoldIcon}</button>
        <${H} class="${depth ? 'pl-sub' : 'section'}">${esc(title)}</${H}><span class="muted pl-count">${n === 1 ? '1 Playlist' : `${nf.format(n)} Playlists`}</span>${extra}${link}
      </div>
      ${open ? `<div class="pl-body">${body || `<p class="muted pl-empty" data-drop="${folder ?? ''}">Leer. ${drag ? 'Playlists hierher ziehen oder' : 'Playlists'} über ⋯ oder „Auswählen“ hierher verschieben.</p>`}</div>` : ''}
    </section>`;
  };
  const folderSection = (f, depth, guard = new Set()) => {
    if (guard.has(f.id)) return '';
    guard.add(f.id);
    const own = playlistsIn(list, f.id, sort).filter(ok);
    const subs = childFolders(f.id).map((c) => folderSection(c, depth + 1, guard)).filter(Boolean).join('');
    if ((filter !== 'alle' || nq) && !own.length && !subs) return '';
    const rule = f.rule ? `<span class="pl-rule" title="Neue Playlists mit diesem Namensteil kommen automatisch hierher">Regel: ${esc(f.rule)}</span>` : '';
    return section(`f${f.id}`, f.name, depth, f.id, grid(own) + subs, countIn(f.id),
      `${rule}<button class="icon-btn pl-fmenu" data-fmenu="${f.id}" aria-label="Ordner ${esc(f.name)}: mehr" title="Umbenennen, Regel, Unterordner, Löschen …">⋯</button>`);
  };
  // Sichtbare Reihenfolge (für Umschalt-Klick in der Auswahl)
  let body;
  const focusF = folderById(focus);
  if (nq) {
    const hits = sortPl(list.filter(ok), sort === 'own' ? 'az' : sort, list);
    body = `<section class="stack" style="gap:14px"><h2 class="section">${hits.length ? `${nf.format(hits.length)} Treffer` : 'Keine Treffer'}</h2>${grid(hits, true)}</section>`;
  } else if (focusF) {
    body = folderSection(focusF, 0);
  } else {
    const pins = pinnedPl(list).filter(ok);
    const loose = playlistsIn(list, null, sort).filter(ok);
    const folders = childFolders(null).map((f) => folderSection(f, 0)).join('');
    body = `${pins.length ? section('pins', 'Favoriten', 0, null, grid(pins), pins.length).replace('data-drop=""', 'data-drop-pin') : ''}
      ${folders}
      ${loose.length || !plOrg?.folders.length ? (plOrg?.folders.length ? section('none', 'Ohne Ordner', 0, null, grid(loose), loose.length) : grid(loose) || '<p class="muted">Noch keine Playlists.</p>') : ''}`;
  }
  const srv = plOrg?.server;
  const srvWarn = plOrg?.mirrors.length && srv && (!srv.connected || srv.error)
    ? `<div class="box warn-box"><h3>Spiegel stehen still</h3><span>${esc(srv.error || 'Der Server ist nicht mit Spotify verbunden.')} Ohne diese Verbindung kann er die Spiegel morgens nicht auffrischen.</span>
      <button class="btn" data-srv-login style="align-self:flex-start">Server mit Spotify verbinden</button></div>` : '';
  const trash = plOrg?.trash || [];
  const crumbs = focusF ? `<nav class="pl-crumbs"><a href="#/playlists">Alle Playlists</a>${folderChain(focusF.id).map((f) => f.id === focusF.id ? ` › <b>${esc(f.name)}</b>` : ` › <a href="#/playlists?ordner=${f.id}">${esc(f.name)}</a>`).join('')}</nav>` : '';
  const pickBar = plPick ? `<div class="pl-pickbar" role="toolbar" aria-label="Auswahl">
      <b>${plPick.size ? `${nf.format(plPick.size)} ausgewählt` : 'Playlists antippen, um sie auszuwählen'}</b>
      <button class="btn" data-pk="all">Alle sichtbaren</button>${plPick.size ? `<button class="btn" data-pk="none">Keine</button>
      <button class="btn primary" data-pk="move">In Ordner verschieben …</button><button class="btn" data-pk="pin">★ Anheften</button><button class="btn" data-pk="unpin">Lösen</button>
      <button class="btn danger" data-pk="del">Löschen …</button>` : ''}<button class="btn" data-pk="done">Fertig</button></div>` : '';
  content.innerHTML = `<div class="stack" style="gap:20px">
    ${crumbs}
    <div class="row" style="gap:18px;justify-content:space-between"><h1 class="page">${focusF ? esc(focusF.name) : 'Playlists'}</h1>
      <div class="row"><button class="btn" data-act="reload" title="Playlists neu von Spotify laden">Neu laden</button><button class="btn" data-act="folder">${focusF ? 'Neuer Unterordner' : 'Neuer Ordner'}</button>
        <button class="btn" data-act="tidy">Ordnen …</button>
        <button class="btn" data-act="mirror">↻ Playlist spiegeln</button><a class="btn" href="#/import">Gespeicherte übernehmen</a><button class="btn primary" data-act="new">Neue Playlist</button></div></div>
    <div class="row pl-tools" style="gap:14px">
      <label class="pl-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
        <input data-plq type="search" placeholder="Playlists durchsuchen (${nf.format(list.length)})" value="${esc(plQuery)}" autocomplete="off" aria-label="Playlists durchsuchen"></label>
      <div class="seg" role="group" aria-label="Ansicht"><button data-plview="kacheln" aria-pressed="${!asList}">Kacheln</button><button data-plview="liste" aria-pressed="${asList}">Liste</button></div>
      <button class="btn${plPick ? ' primary' : ''}" data-act="pick">${plPick ? 'Auswahl beenden' : 'Auswählen'}</button>
    </div>
    <div class="row" style="gap:18px">
      <div class="seg pl-sortseg" role="group" aria-label="Sortieren">${Object.entries(PL_SORTS).map(([k, l]) => `<button data-plsort="${k}" aria-pressed="${sort === k}">${l}</button>`).join('')}</div>
      <div class="chips"><span class="label">Zeigen:</span>${Object.entries(PL_FILTERS).map(([k, [l]]) => `<button class="chip" data-plfilter="${k}" aria-pressed="${filter === k}">${l}</button>`).join('')}</div>
    </div>
    ${pickBar}
    ${plPick || nq ? '' : `<span class="muted">${drag ? 'Zum Umsortieren Playlists ziehen, auch auf Ordner in der Seitenleiste. ' : ''}Ordner und Reihenfolge gelten nur in BulldogBeats. Neue Playlists landen auch bei Spotify.</span>`}
    ${srvWarn}
    ${body}
    ${focusF || nq ? '' : td}
    ${trash.length && !focusF && !nq ? `<details class="pl-trash"><summary><h2 class="section">Zuletzt gelöscht</h2><span class="muted pl-count">${trash.length} · 90 Tage wiederherstellbar</span></summary>
      <div class="pl-trash-list">${trash.map((t) => `<div class="pl-trash-row"><span class="tt"><b>${esc(t.name || 'Playlist')}</b><span class="muted">${[t.owner, t.count ? `${nf.format(t.count)} Titel` : '', `gelöscht ${fmtWhen(t.deleted)}`].filter(Boolean).map(esc).join(' · ')}</span></span>
        <button class="btn" data-restore="${esc(t.playlist)}">Wiederherstellen</button><button class="btn quiet" data-forget="${esc(t.playlist)}" title="Aus dieser Liste entfernen">Vergessen</button></div>`).join('')}</div></details>` : ''}
  </div>`;
  bindPlaylistsPage(list);
}

function bindPlaylistsPage(list) {
  const q = (s) => content.querySelector(s);
  q('[data-act=reload]').onclick = async () => { await Promise.all([loadPlaylists(true), tidal.isConnected() && tidalPlaylistsSection(true)]); route(); };
  q('[data-act=new]').onclick = () => newPlaylistDialog();
  q('[data-act=folder]').onclick = () => newFolderDialog(plPage.focus);
  q('[data-act=mirror]').onclick = () => mirrorDialog();
  q('[data-act=tidy]').onclick = () => tidyMenu();
  q('[data-act=pick]').onclick = () => { plPick = plPick ? null : new Set(); plLastPick = null; redrawPlaylists(); };
  q('[data-srv-login]')?.addEventListener('click', () => spotify.serverLogin('#/playlists').catch((e) => toast(e.message)));
  let qt;
  q('[data-plq]').addEventListener('input', (e) => { clearTimeout(qt); qt = setTimeout(() => { plQuery = e.target.value; redrawPlaylists(); }, 150); });
  q('[data-plq]').addEventListener('keydown', (e) => { if (e.key === 'Escape' && plQuery) { e.preventDefault(); plQuery = ''; redrawPlaylists(); } });
  $$('[data-plview]', content).forEach((b) => b.addEventListener('click', () => { store.set('plView', b.dataset.plview); redrawPlaylists(); }));
  $$('[data-plsort]', content).forEach((b) => b.addEventListener('click', () => { store.set('plSort', b.dataset.plsort); redrawPlaylists(); }));
  $$('[data-plfilter]', content).forEach((b) => b.addEventListener('click', () => { store.set('plFilter', b.dataset.plfilter); redrawPlaylists(); }));
  $$('[data-fold]', content).forEach((b) => b.addEventListener('click', () => {
    const s = new Set(store.get('plPageFolded', []));
    if (s.has(b.dataset.fold)) s.delete(b.dataset.fold); else s.add(b.dataset.fold);
    store.set('plPageFolded', [...s]);
    redrawPlaylists();
  }));
  const byId = new Map(list.map((p) => [p.id, p]));
  $$('[data-plmenu]', content).forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); const p = byId.get(b.dataset.plmenu); if (p) plMenu(p); }));
  $$('[data-fmenu]', content).forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); const f = folderById(+b.dataset.fmenu); if (f) folderMenu(f); }));
  $$('[data-restore]', content).forEach((b) => b.addEventListener('click', () => restorePl(b.dataset.restore)));
  $$('[data-forget]', content).forEach((b) => b.addEventListener('click', async () => { await api.plTrashDel(b.dataset.forget, false); afterPlChange({ org: true }); }));
  if (plPick) bindPick(list);
  // Ziehen: auf eine Playlist = davor einsortieren, auf eine Überschrift = ans Ende dieses Ordners
  $$('.pl-tile[draggable]', content).forEach((t) => {
    t.addEventListener('dragstart', (e) => {
      const ids = plPick?.has(t.dataset.pl) && plPick.size > 1 ? [...plPick] : [t.dataset.pl];
      e.dataTransfer.setData('text/bb-pl', ids.join(',')); e.dataTransfer.effectAllowed = 'move'; t.classList.add('dragging'); document.body.classList.add('pl-dragging');
    });
    t.addEventListener('dragend', () => { t.classList.remove('dragging'); document.body.classList.remove('pl-dragging'); $$('.drop-before,.drop-into').forEach((x) => x.classList.remove('drop-before', 'drop-into')); });
    t.addEventListener('dragover', (e) => { if (!e.dataTransfer.types.includes('text/bb-pl')) return; e.preventDefault(); t.classList.add('drop-before'); });
    t.addEventListener('dragleave', () => t.classList.remove('drop-before'));
    t.addEventListener('drop', (e) => {
      e.preventDefault(); e.stopPropagation();
      t.classList.remove('drop-before');
      const ids = (e.dataTransfer.getData('text/bb-pl') || '').split(',').filter((x) => x && x !== t.dataset.pl);
      if (!ids.length) return;
      if (ids.length > 1) { movePlMany(ids, isPinned(t.dataset.pl) ? null : plFolder(t.dataset.pl), t.dataset.pl); return; }
      if (isPinned(t.dataset.pl)) { setPinned(ids[0], true, t.dataset.pl); return; }
      movePl(ids[0], plFolder(t.dataset.pl), t.dataset.pl);
    });
  });
  $$('[data-drop]', content).forEach((h) => dropTarget(h, h.dataset.drop === '' ? null : +h.dataset.drop));
  $$('[data-drop-pin]', content).forEach((h) => dropTarget(h, null, { pin: true }));
}

// ---------------------------------------------------------------- Mehrere Playlists auf einmal (Auswahl)

let plPick = null, plLastPick = null, plQuery = '';

function bindPick(list) {
  const visible = () => $$('.pl-tile', content).map((t) => t.dataset.pl);
  $$('.pl-tile', content).forEach((t) => t.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    const id = t.dataset.pl, on = !plPick.has(id);
    if (e.shiftKey && plLastPick) {
      const v = visible(), a = v.indexOf(plLastPick), b = v.indexOf(id);
      if (a >= 0 && b >= 0) v.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => (on ? plPick.add(x) : plPick.delete(x)));
    } else if (on) plPick.add(id); else plPick.delete(id);
    plLastPick = id;
    redrawPlaylists();
  }, true));
  const byId = new Map(list.map((p) => [p.id, p]));
  const act = { all: () => { visible().forEach((x) => plPick.add(x)); redrawPlaylists(); }, none: () => { plPick.clear(); redrawPlaylists(); },
    done: () => { plPick = null; redrawPlaylists(); },
    move: () => pickFolder(`${nf.format(plPick.size)} Playlists verschieben`, null, (fid) => movePlMany([...plPick], fid, null)),
    pin: () => pinMany([...plPick], true), unpin: () => pinMany([...plPick], false),
    del: () => deleteMany([...plPick].map((x) => byId.get(x)).filter(Boolean)) };
  $$('[data-pk]', content).forEach((b) => b.addEventListener('click', () => act[b.dataset.pk]()));
}

/** Ordner wählen (null = ohne Ordner); bietet auch einen neuen Ordner an. */
function pickFolder(title, current_, done) {
  actionSheet(title, [
    { label: 'Ohne Ordner', run: () => done(null) },
    ...folderChoices().map(({ f, depth }) => ({ label: `${current_ === f.id ? '✓ ' : ''}${f.name}`, style: `padding-left:${10 + depth * 18}px`, run: () => done(f.id) })),
    { label: 'Neuer Ordner …', sub: 'Ordner anlegen und dorthin verschieben', run: async () => { const f = await newFolderDialog(plPage?.focus ?? null); if (f) done(f); } },
  ]);
}

/** Mehrere Playlists in einen Ordner, vor beforeId oder ans Ende; behält ihre Reihenfolge untereinander. */
async function movePlMany(ids, folder, beforeId) {
  const list = plList || plPage?.list || [];
  const order = new Map(list.map((p, i) => [p.id, i]));
  ids = ids.slice().sort((a, b) => (metaOf(a).pos ?? 1e9) - (metaOf(b).pos ?? 1e9) || order.get(a) - order.get(b));
  const set = new Set(ids);
  const rest = playlistsIn(list, folder, 'own').map((p) => p.id).filter((x) => !set.has(x));
  const at = beforeId ? rest.indexOf(beforeId) : -1;
  const all = at >= 0 ? [...rest.slice(0, at), ...ids, ...rest.slice(at)] : [...rest, ...ids];
  const unpin = ids.filter((x) => isPinned(x));
  all.forEach((x, i) => { plOrg.meta[x] = { ...metaOf(x), folder, pos: i }; });
  ids.forEach((x) => { plOrg.meta[x].pinned = false; });
  if (plPick) plPick.clear();
  renderNavPlaylists(); redrawPlaylists();
  try {
    await api.plOrder(folder, all);
    for (const x of unpin) await api.plMeta(x, { pinned: false });
    const f = folderById(folder);
    toast(`${nf.format(ids.length)} Playlists liegen jetzt ${f ? `im Ordner „${f.name}“` : 'ohne Ordner'}.`, 3500);
  } catch (e) { toast('Verschieben hat nicht geklappt: ' + e.message); await afterPlChange({ org: true }); }
}

async function pinMany(ids, on) {
  ids.forEach((x) => { plOrg.meta[x] = { ...metaOf(x), pinned: on }; });
  plPick?.clear();
  renderNavPlaylists(); redrawPlaylists();
  try { for (const x of ids) await api.plMeta(x, { pinned: on }); }
  catch (e) { toast('Das hat nicht geklappt: ' + e.message); await afterPlChange({ org: true }); }
}

function deleteMany(ps) {
  if (!ps.length) return;
  const mine = ps.filter((p) => p.mine).length;
  sheet(`${nf.format(ps.length)} Playlists löschen`, `<p style="margin:0 0 12px;line-height:1.5">${nf.format(ps.length)} Playlists ${mine === ps.length ? 'löschen' : 'löschen bzw. nicht mehr folgen'}?
    Das gilt auch in der Spotify-App. Unter „Zuletzt gelöscht“ kannst du sie 90 Tage lang zurückholen.</p>
    <p class="muted" style="margin:0 0 12px;font-size:13px;line-height:1.5">${ps.slice(0, 12).map((p) => esc(p.name)).join(' · ')}${ps.length > 12 ? ` · und ${ps.length - 12} weitere` : ''}</p>
    <button class="sheet-item danger-item" data-yes><b>Alle ${nf.format(ps.length)} löschen</b></button><button class="sheet-item" data-close-sheet><b>Abbrechen</b></button>`, (el) => {
    el.querySelector('[data-yes]').onclick = async () => {
      closeSheet();
      let ok = 0; const bad = [];
      for (const p of ps) {
        try {
          await spotify.deletePlaylist(p.id);
          await api.plTrash(p.id, { name: p.name, image: p.image || '', owner: p.owner || '', count: p.count || 0, mine: !!p.mine });
          ok++;
        } catch (e) { bad.push(p.name); }
      }
      plPick = null;
      toast(bad.length ? `${ok} gelöscht, ${bad.length} nicht: ${bad.slice(0, 3).join(', ')}` : `${ok} Playlists gelöscht. Zurückholen geht unter „Zuletzt gelöscht“.`);
      await afterPlChange({ playlists: true, org: true });
    };
  });
}

// ---------------------------------------------------------------- Ordnen: alphabetisch, alles auf-/zuklappen, Regeln

function tidyMenu() {
  const keys = ['pins', 'none', ...(plOrg?.folders || []).map((f) => `f${f.id}`)];
  actionSheet('Ordnen', [
    { label: 'Alle Ordner aufklappen', run: () => { store.set('plPageFolded', []); redrawPlaylists(); } },
    { label: 'Alle Ordner zuklappen', sub: 'Nur die Überschriften, gut zum Umsortieren', run: () => { store.set('plPageFolded', keys); redrawPlaylists(); } },
    { label: 'Ordner alphabetisch ordnen', sub: 'Alle Ebenen, A–Z', run: () => sortFoldersAz(null, true) },
    { label: 'Playlists in allen Ordnern alphabetisch ordnen', sub: 'Setzt die eigene Reihenfolge auf A–Z', run: () => sortPlaylistsAz(null, true) },
    { label: 'Ordner-Regeln jetzt anwenden', sub: 'Playlists ohne Ordner nach Namen einsortieren', run: () => applyFolderRules(plList || [], true) },
    { label: 'Seitenleiste: alle Ordner zuklappen', run: () => { plOpen.clear(); store.set('plNavOpen', []); renderNavPlaylists(); } },
  ]);
}

async function sortFoldersAz(parent, deep) {
  const kids = childFolders(parent).slice().sort((a, b) => collator.compare(a.name, b.name));
  if (kids.length) plOrg.folders = (await api.plFolderOrder(parent, kids.map((f) => f.id))).folders;
  if (deep) for (const f of kids) await sortFoldersAz(f.id, true);
  if (parent === null || !deep) { renderNavPlaylists(); redrawPlaylists(); toast('Ordner sind jetzt alphabetisch geordnet.', 3000); }
}

async function sortPlaylistsAz(folder, all) {
  const list = plList || [];
  const targets = all ? [null, ...(plOrg?.folders || []).map((f) => f.id)] : [folder];
  for (const fid of targets) {
    const ids = playlistsIn(list, fid, 'az').map((p) => p.id);
    ids.forEach((x, i) => { plOrg.meta[x] = { ...metaOf(x), folder: fid, pos: i }; });
    if (ids.length) await api.plOrder(fid, ids);
  }
  store.set('plSort', 'own');
  renderNavPlaylists(); redrawPlaylists();
  toast('Playlists sind jetzt alphabetisch geordnet. Du kannst danach weiter von Hand umsortieren.', 4000);
}

/** Ordner-Regeln: Playlists ohne Ordner, deren Name einen der Begriffe enthält, kommen in den Ordner.
 *  Automatisch nur für Playlists, die noch nie einsortiert wurden; mit all=true für alle ohne Ordner. */
async function applyFolderRules(list, all = false) {
  const rules = [];
  const walk = (parent) => childFolders(parent).forEach((f) => {
    const words = String(f.rule || '').split(',').map((w) => normQ(w.trim())).filter(Boolean);
    if (words.length) rules.push({ f, words });
    walk(f.id);
  });
  walk(null);
  if (!rules.length) { if (all) toast('Noch keine Regeln. Eine Regel legst du im ⋯-Menü eines Ordners fest.', 4000); return 0; }
  const moves = new Map();
  for (const p of list) {
    const m = plOrg.meta[p.id];
    if (m ? (!all || m.folder != null && folderById(m.folder) || m.pinned) : false) continue;
    const name = normQ(p.name);
    const hit = rules.find((r) => r.words.some((w) => name.includes(w)));
    if (hit) { if (!moves.has(hit.f.id)) moves.set(hit.f.id, []); moves.get(hit.f.id).push(p.id); }
  }
  let n = 0;
  for (const [fid, ids] of moves) {
    const all2 = [...playlistsIn(list, fid, 'own').map((p) => p.id).filter((x) => !ids.includes(x)), ...ids];
    all2.forEach((x, i) => { plOrg.meta[x] = { ...metaOf(x), folder: fid, pos: i }; });
    await api.plOrder(fid, all2);
    n += ids.length;
  }
  if (all || n) { toast(n ? `${n} Playlists nach Regeln einsortiert.` : 'Keine Playlist passte zu den Regeln.', 3500); if (all) { renderNavPlaylists(); redrawPlaylists(); } }
  return n;
}

async function folderRuleDialog(f) {
  const v = await askName(`Regel für „${f.name}“`, f.rule || '', 'Namensteile mit Komma, z. B. 80er, Eighties', 'Speichern');
  if (v === null) return;
  plOrg.folders = (await api.plFolderPut(f.id, { rule: v })).folders;
  const n = await applyFolderRules(plList || [], true);
  if (!n) toast(`Regel gespeichert. Neue Playlists mit „${v}“ im Namen kommen künftig automatisch in „${f.name}“.`, 4500);
}

/** Playlist in einen Ordner (null = ohne Ordner) legen, vor beforeId oder ans Ende. */
async function movePl(id, folder, beforeId) {
  const list = plList || plPage?.list || [];
  const wasPinned = isPinned(id);
  const ids = playlistsIn(list, folder, 'own').map((p) => p.id).filter((x) => x !== id);
  const at = beforeId ? ids.indexOf(beforeId) : -1;
  if (at >= 0) ids.splice(at, 0, id); else ids.push(id);
  ids.forEach((x, i) => { plOrg.meta[x] = { ...metaOf(x), folder, pos: i }; });
  plOrg.meta[id].pinned = false;
  if (plSort() !== 'own' && beforeId) store.set('plSort', 'own');
  renderNavPlaylists(); redrawPlaylists();
  try {
    await api.plOrder(folder, ids);
    if (wasPinned) await api.plMeta(id, { pinned: false });
    const f = folderById(folder);
    if (!beforeId) toast(`„${list.find((p) => p.id === id)?.name || 'Playlist'}“ liegt jetzt ${f ? `im Ordner „${f.name}“` : 'ohne Ordner'}.`, 3500);
  } catch (e) { toast('Verschieben hat nicht geklappt: ' + e.message); await afterPlChange({ org: true }); }
}

async function setPinned(id, on, beforeId) {
  const list = plList || plPage?.list || [];
  plOrg.meta[id] = { ...metaOf(id), pinned: on };
  let ids = null;
  if (on) {
    ids = pinnedPl(list).map((p) => p.id).filter((x) => x !== id);
    const at = beforeId ? ids.indexOf(beforeId) : -1;
    if (at >= 0) ids.splice(at, 0, id); else ids.push(id);
    ids.forEach((x, i) => { plOrg.meta[x] = { ...metaOf(x), pos: i }; });
  }
  renderNavPlaylists(); redrawPlaylists();
  try {
    await api.plMeta(id, { pinned: on });
    if (ids) for (const [i, x] of ids.entries()) await api.plMeta(x, { pos: i });
  } catch (e) { toast('Das hat nicht geklappt: ' + e.message); await afterPlChange({ org: true }); }
}

/** Eine Stelle nach vorn (-1) oder hinten (+1) in der eigenen Reihenfolge. */
async function nudgePl(p, dir) {
  const list = plList || [];
  const pin = isPinned(p.id);
  const ids = (pin ? pinnedPl(list) : playlistsIn(list, plFolder(p.id), 'own')).map((x) => x.id);
  const i = ids.indexOf(p.id), j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  ids.forEach((x, k) => { plOrg.meta[x] = { ...metaOf(x), pos: k }; });
  store.set('plSort', 'own');
  renderNavPlaylists(); redrawPlaylists();
  if (pin) for (const [k, x] of ids.entries()) await api.plMeta(x, { pos: k });
  else await api.plOrder(plFolder(p.id), ids);
}

function folderChoices(exclude) {
  const out = [];
  const walk = (parent, depth) => {
    for (const f of childFolders(parent)) {
      if (exclude != null && (f.id === exclude)) continue;
      out.push({ f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function moveDialog(p) {
  const cur = plFolder(p.id);
  actionSheet(`„${p.name}“ verschieben`, [
    { label: `${cur == null ? '✓ ' : ''}Ohne Ordner`, run: () => movePl(p.id, null, null) },
    ...folderChoices().map(({ f, depth }) => ({ label: `${cur === f.id ? '✓ ' : ''}${f.name}`, style: `padding-left:${10 + depth * 18}px`, run: () => movePl(p.id, f.id, null) })),
    { label: 'Neuer Ordner …', sub: 'Ordner anlegen und die Playlist hineinlegen', run: async () => { const f = await newFolderDialog(null); if (f) movePl(p.id, f, null); } },
  ]);
}

async function newFolderDialog(parent) {
  const name = await askName(parent ? `Unterordner in „${folderById(parent)?.name}“` : 'Neuer Ordner', '', 'Name des Ordners, z. B. Charts', 'Anlegen');
  if (!name) return null;
  try {
    const d = await api.plFolderAdd(name, parent);
    plOrg.folders = d.folders;
    plOpen.add(`f${d.id}`); store.set('plNavOpen', [...plOpen]);
    renderNavPlaylists(); redrawPlaylists();
    toast(`Ordner „${name}“ angelegt.`, 3000);
    return d.id;
  } catch (e) { toast('Ordner anlegen: ' + e.message); return null; }
}

function folderMenu(f) {
  const sib = childFolders(f.parent ?? null);
  const i = sib.findIndex((x) => x.id === f.id);
  const reorder = async (dir) => {
    const ids = sib.map((x) => x.id);
    [ids[i], ids[i + dir]] = [ids[i + dir], ids[i]];
    plOrg.folders = (await api.plFolderOrder(f.parent ?? null, ids)).folders;
    renderNavPlaylists(); redrawPlaylists();
  };
  const desc = new Set();
  const walk = (id) => childFolders(id).forEach((c) => { desc.add(c.id); walk(c.id); });
  walk(f.id);
  actionSheet(`Ordner „${f.name}“`, [
    { label: 'Umbenennen …', run: async () => { const n = await askName('Ordner umbenennen', f.name); if (n) { plOrg.folders = (await api.plFolderPut(f.id, { name: n })).folders; renderNavPlaylists(); redrawPlaylists(); } } },
    { label: 'Unterordner anlegen …', run: () => newFolderDialog(f.id) },
    { label: f.rule ? `Regel ändern … (${f.rule})` : 'Regel festlegen …', sub: 'Playlists mit bestimmten Namensteilen automatisch hierher', run: () => folderRuleDialog(f) },
    { label: 'Playlists darin alphabetisch ordnen', run: () => sortPlaylistsAz(f.id, false) },
    childFolders(f.id).length > 1 && { label: 'Unterordner alphabetisch ordnen', run: () => sortFoldersAz(f.id, false) },
    { label: 'Nur diesen Ordner zeigen', run: () => { location.hash = `#/playlists?ordner=${f.id}`; } },
    i > 0 && { label: 'Nach oben', run: () => reorder(-1) },
    i < sib.length - 1 && { label: 'Nach unten', run: () => reorder(1) },
    { label: 'In anderen Ordner legen …', run: () => actionSheet(`„${f.name}“ verschieben nach`, [
      { label: `${f.parent == null ? '✓ ' : ''}Oberste Ebene`, run: async () => { plOrg.folders = (await api.plFolderPut(f.id, { parent: null })).folders; renderNavPlaylists(); redrawPlaylists(); } },
      ...folderChoices(f.id).filter(({ f: x }) => !desc.has(x.id)).map(({ f: x, depth }) => ({ label: `${f.parent === x.id ? '✓ ' : ''}${x.name}`, style: `padding-left:${10 + depth * 18}px`,
        run: async () => { plOrg.folders = (await api.plFolderPut(f.id, { parent: x.id })).folders; renderNavPlaylists(); redrawPlaylists(); } })),
    ]) },
    { label: 'Ordner löschen …', sub: 'Die Playlists darin bleiben erhalten', danger: true, run: () => {
      sheet('Ordner löschen', `<p style="margin:0 0 12px;line-height:1.5">Ordner „${esc(f.name)}“ löschen? Die Playlists und Unterordner darin rücken eine Ebene nach oben, gelöscht wird keine Playlist.</p>
        <button class="sheet-item danger-item" data-yes><b>Ordner löschen</b></button><button class="sheet-item" data-close-sheet><b>Abbrechen</b></button>`, (el) => {
        el.querySelector('[data-yes]').onclick = async () => { closeSheet(); await api.plFolderDel(f.id); if (plPage?.focus === f.id) location.hash = '#/playlists'; await afterPlChange({ org: true }); toast(`Ordner „${f.name}“ gelöscht.`, 3000); };
      });
    } },
  ]);
}

function plMenu(p) {
  const m = mirrorOf(p.id);
  const own = plSort() === 'own';
  actionSheet(p.name, [
    { label: isPinned(p.id) ? 'Favorit lösen' : '★ Als Favorit oben anheften', run: () => setPinned(p.id, !isPinned(p.id)) },
    { label: 'In Ordner verschieben …', sub: (folderChain(plFolder(p.id)).map((f) => f.name).join(' › ') || 'Ohne Ordner'), run: () => moveDialog(p) },
    own && { label: 'Eine Stelle nach vorn', run: () => nudgePl(p, -1) },
    own && { label: 'Eine Stelle nach hinten', run: () => nudgePl(p, 1) },
    p.mine && { label: 'Umbenennen …', sub: 'Gilt auch in Spotify', run: () => renamePl(p) },
    m && { label: 'Spiegel jetzt auffrischen', sub: m.label, run: () => runMirror(m) },
    m && { label: 'Spiegel-Einstellungen …', run: () => mirrorSettings(m, p) },
    { label: p.mine ? 'Löschen …' : 'Nicht mehr folgen …', sub: 'Auch in Spotify, 90 Tage wiederherstellbar', danger: true, run: () => deletePl(p) },
  ]);
}

async function renamePl(p) {
  const name = await askName('Playlist umbenennen', p.name);
  if (!name || name === p.name) return;
  await spotify.renamePlaylist(p.id, name);
  toast(`Umbenannt in „${name}“.`, 3000);
  await afterPlChange({ playlists: true });
}

function deletePl(p) {
  const m = mirrorOf(p.id);
  sheet(p.mine ? 'Playlist löschen' : 'Nicht mehr folgen', `<p style="margin:0 0 12px;line-height:1.5">„${esc(p.name)}“ ${p.mine ? 'löschen' : 'aus deiner Bibliothek entfernen'}?
    Das gilt auch in der Spotify-App.${m ? ' Der Spiegel wird angehalten.' : ''} Unter „Zuletzt gelöscht“ kannst du sie 90 Tage lang zurückholen.</p>
    <button class="sheet-item danger-item" data-yes><b>${p.mine ? 'Löschen' : 'Nicht mehr folgen'}</b></button><button class="sheet-item" data-close-sheet><b>Abbrechen</b></button>`, (el) => {
    el.querySelector('[data-yes]').onclick = async () => {
      closeSheet();
      try {
        await spotify.deletePlaylist(p.id);
        await api.plTrash(p.id, { name: p.name, image: p.image || '', owner: p.owner || '', count: p.count || p.tracks?.length || 0, mine: !!p.mine });
      } catch (e) { toast('Löschen hat nicht geklappt: ' + e.message); return; }
      toast(`„${p.name}“ ist gelöscht. Zurückholen geht unter Playlists → Zuletzt gelöscht.`);
      if (current.view === 'playlist') location.hash = '#/playlists';
      await afterPlChange({ playlists: true, org: true });
    };
  });
}

async function restorePl(id) {
  const t = plOrg?.trash.find((x) => x.playlist === id);
  try {
    await spotify.restorePlaylist(id);
    await api.plTrashDel(id, true);
  } catch (e) { toast('Wiederherstellen hat nicht geklappt: ' + e.message); return; }
  toast(`„${t?.name || 'Playlist'}“ ist wieder da.`, 3500);
  await afterPlChange({ playlists: true, org: true });
}

// ---------------------------------------------------------------- Spiegel

let mirrorWatch = null;
/** Solange ein Spiegel läuft, alle paar Sekunden nachsehen und danach die Ansicht auffrischen. */
function watchMirrors(tries = 0) {
  clearTimeout(mirrorWatch);
  mirrorWatch = setTimeout(async () => {
    const before = new Set((plOrg?.mirrors || []).filter((m) => m.running).map((m) => m.id));
    await loadOrg(true).catch(() => {});
    const still = (plOrg?.mirrors || []).filter((m) => m.running);
    const finished = (plOrg?.mirrors || []).filter((m) => before.has(m.id) && !m.running);
    for (const m of finished) toast(m.last_error ? `Spiegel „${m.name}“: ${m.last_error}` : `Spiegel „${m.name}“ ist aufgefrischt (${nf.format(m.last_count || 0)} Titel).`);
    if (finished.length) await afterPlChange({ playlists: true });
    if (still.length && tries < 60) watchMirrors(tries + 1);
  }, 4000);
}

async function runMirror(m) {
  await api.mirrorRun(m.id);
  m.running = true;
  toast(`„${m.name}“ wird aufgefrischt …`, 3000);
  watchMirrors();
}

function serverConnectBox() {
  const s = plOrg?.server;
  if (s?.connected && !s.error) return '';
  return `<div class="box warn-box"><h3>Einmalig: Server mit Spotify verbinden</h3>
    <span>Damit der Server die Spiegel jeden Morgen um 6 Uhr auffrischt, auch wenn kein Browser offen ist, braucht er eine eigene Spotify-Anmeldung. Danach kommst du hierher zurück.</span>
    <button class="btn primary" data-srv-login style="align-self:flex-start">Server mit Spotify verbinden</button></div>`;
}

async function mirrorDialog(prefill = '') {
  await loadOrg(true).catch(() => null);
  if (!plOrg) { toast('Der Server antwortet nicht.'); return; }
  const countries = plOrg.countries || [['de', 'Deutschland'], ['us', 'USA']];
  const charts = plOrg.folders.find((f) => /chart/i.test(f.name));
  const srvOk = plOrg.server?.connected && !plOrg.server?.error;
  const html = `${serverConnectBox()}
    <form class="stack mirror-form" style="gap:10px" data-mirror${srvOk ? '' : ' inert style="opacity:.45"'}>
    <span class="muted step">1. Woher soll die Playlist kommen?</span>
    <div class="seg mirror-src"><button type="button" data-src="kworb" aria-pressed="true">Spotify-Charts</button><button type="button" data-src="spotify" aria-pressed="false">Spotify-Link</button></div>
    <div data-pane="kworb" class="stack" style="gap:8px">
      <div class="row"><select class="field" name="country" style="flex:1;min-width:160px">${countries.map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('')}</select>
        <div class="seg" data-group="size">${[10, 50, 100, 200].map((n) => `<button type="button" data-v="${n}" aria-pressed="${n === 50}">Top ${n}</button>`).join('')}</div></div>
      <div class="seg" data-group="per"><button type="button" data-v="daily" aria-pressed="true">Täglich</button><button type="button" data-v="weekly" aria-pressed="false">Wöchentlich</button></div>
      <span class="muted small">Quelle: die offiziellen Spotify-Charts, abgeschrieben von der Fan-Seite kworb.net. Spotify selbst gibt seine Chart-Playlists an fremde Apps nicht heraus.</span>
    </div>
    <div data-pane="spotify" class="stack" style="gap:8px" hidden>
      <input class="field" name="link" placeholder="Spotify-Link der Playlist, z. B. https://open.spotify.com/playlist/…" autocomplete="off">
      <span class="muted small">Für Playlists anderer Nutzer, z. B. von Radiosendern. In der Spotify-App: ⋯ → Teilen → Link kopieren. Playlists, die Spotify selbst gehört („Hot Hits Deutschland“ …), gibt Spotify nicht heraus: dort in der Spotify-App alle Titel markieren (⌘A) und in eine eigene Playlist kopieren.</span>
    </div>
    <span class="muted step">2. Wie auffrischen?</span>
    <div class="stack" style="gap:0" data-group="mode">
      <button type="button" class="sheet-item" data-v="replace" aria-pressed="true"><b>Ersetzen</b><span class="muted">Jeden Morgen genau der aktuelle Stand</span></button>
      <button type="button" class="sheet-item" data-v="collect" aria-pressed="false"><b>Sammeln</b><span class="muted">Neue Titel kommen dazu, alte bleiben (z. B. „Alle Hits 2027“)</span></button>
      <button type="button" class="sheet-item" data-v="once" aria-pressed="false"><b>Einmal kopieren</b><span class="muted">Schnappschuss von heute, danach eine normale eigene Playlist</span></button>
    </div>
    <span class="muted step">3. Name und Ordner</span>
    <div class="row"><input class="field" name="name" placeholder="Name (leer = automatisch, z. B. Top 50 Deutschland)" autocomplete="off" style="flex:2;min-width:200px">
      <select class="field" name="folder" style="flex:1;min-width:140px"><option value="">Ohne Ordner</option>${folderChoices().map(({ f, depth }) => `<option value="${f.id}"${charts?.id === f.id ? ' selected' : ''}>${'  '.repeat(depth)}${esc(f.name)}</option>`).join('')}${charts ? '' : '<option value="new:Charts">Neuer Ordner „Charts“</option>'}</select></div>
    <span class="muted small">Der Spiegel wird als private Playlist auch in Spotify angelegt, damit du ihn am iPhone und in der Spotify-App hast.</span>
    <button class="btn primary" style="align-self:flex-end">Spiegel anlegen</button></form>`;
  sheet('Playlist spiegeln', html, (el) => {
    el.querySelector('.sheet').classList.add('wide');
    el.querySelector('[data-srv-login]')?.addEventListener('click', () => spotify.serverLogin('#/playlists?spiegel').catch((e) => toast(e.message)));
    const f = el.querySelector('[data-mirror]');
    let src = 'kworb';
    const pick = (group, btn) => $$(`[data-group="${group}"] [data-v]`, f).forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    const val = (group) => $(`[data-group="${group}"] [aria-pressed="true"]`, f)?.dataset.v;
    $$('[data-group] [data-v]', f).forEach((b) => b.addEventListener('click', () => pick(b.closest('[data-group]').dataset.group, b)));
    $$('[data-src]', f).forEach((b) => b.addEventListener('click', () => {
      src = b.dataset.src;
      $$('[data-src]', f).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      $$('[data-pane]', f).forEach((p) => { p.hidden = p.dataset.pane !== src; });
      if (src === 'spotify') f.link.focus();
    }));
    if (prefill) { f.querySelector('[data-src="spotify"]').click(); f.link.value = prefill; }
    f.onsubmit = async (e) => {
      e.preventDefault();
      const btn = f.querySelector('.btn.primary');
      let folder = f.folder.value;
      const body = { source: src, mode: val('mode'), name: f.name.value.trim() };
      if (src === 'kworb') Object.assign(body, { ref: `${f.country.value}_${val('per')}`, size: +val('size') });
      else {
        if (!/[0-9A-Za-z]{22}/.test(f.link.value)) { toast('Bitte den Spotify-Link der Playlist einfügen.'); f.link.focus(); return; }
        body.ref = f.link.value.trim();
      }
      btn.disabled = true; btn.textContent = 'Wird angelegt …';
      try {
        if (folder.startsWith('new:')) { const d = await api.plFolderAdd(folder.slice(4), null); plOrg.folders = d.folders; folder = d.id; }
        body.folder = folder ? +folder : null;
        const d = await api.mirrorAdd(body);
        closeSheet();
        toast(`Spiegel „${d.mirror.name}“ angelegt. Er wird gerade gefüllt …`);
        if (body.folder) { plOpen.add(`f${body.folder}`); store.set('plNavOpen', [...plOpen]); }
        await afterPlChange({ playlists: true, org: true });
        watchMirrors();
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Spiegel anlegen';
        toast('Spiegel anlegen: ' + err.message);
      }
    };
  });
}

function mirrorSettings(m, p) {
  const html = `<div class="stack" style="gap:10px">
    <span class="muted">${esc(m.label || '')}</span>
    <span class="muted small">Zuletzt aufgefrischt: ${esc(fmtWhen(m.last_ok))}${m.chart_day ? ` · Chart-Stand ${esc(fmtChartDay(m.chart_day))}` : ''}${m.last_change ? ` · zuletzt geändert ${esc(fmtWhen(m.last_change))}` : ''}</span>
    ${m.last_error ? `<div class="box warn-box"><span>${esc(m.last_error)}</span></div>` : ''}
    <div class="stack" style="gap:0" data-group="mode">${Object.entries({ replace: ['Ersetzen', 'Jeden Morgen genau der aktuelle Stand'], collect: ['Sammeln', 'Neue Titel kommen dazu, alte bleiben'], once: ['Einmal kopieren', 'Nicht mehr auffrischen'] })
      .map(([k, [l, s]]) => `<button type="button" class="sheet-item" data-v="${k}" aria-pressed="${m.mode === k}"><b>${l}</b><span class="muted">${s}</span></button>`).join('')}</div>
    ${m.source === 'kworb' ? `<div class="seg" data-group="size">${[10, 50, 100, 200].map((n) => `<button type="button" data-v="${n}" aria-pressed="${m.size === n}">Top ${n}</button>`).join('')}</div>` : ''}
    <div class="row" style="gap:8px;margin-top:6px">
      <button class="btn primary" data-run>Jetzt auffrischen</button>
      <button class="btn" data-pause>${m.active ? 'Anhalten' : 'Wieder jeden Morgen auffrischen'}</button>
      <button class="btn danger" data-end title="Die Playlist bleibt mit dem letzten Stand erhalten">Spiegel beenden</button>
    </div></div>`;
  sheet(`Spiegel „${p?.name || m.name}“`, html, (el) => {
    const save = async (body) => { Object.assign(m, await api.mirrorPut(m.id, body)); };
    $$('[data-group] [data-v]', el).forEach((b) => b.addEventListener('click', async () => {
      const g = b.closest('[data-group]');
      $$('[data-v]', g).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      try { await save(g.dataset.group === 'mode' ? { mode: b.dataset.v, active: b.dataset.v !== 'once' } : { size: +b.dataset.v }); toast('Gespeichert. Gilt ab dem nächsten Auffrischen.', 3000); }
      catch (e) { toast(e.message); }
    }));
    el.querySelector('[data-run]').onclick = () => { closeSheet(); runMirror(m).catch((e) => toast(e.message)); };
    el.querySelector('[data-pause]').onclick = async () => { closeSheet(); await save({ active: !m.active }); toast(m.active ? 'Der Spiegel wird wieder jeden Morgen aufgefrischt.' : 'Spiegel angehalten.', 3500); afterPlChange({ org: true }); };
    el.querySelector('[data-end]').onclick = async () => {
      closeSheet();
      await api.mirrorDel(m.id);
      toast(`Spiegel beendet. „${m.name}“ bleibt als normale Playlist.`, 4000);
      afterPlChange({ org: true });
    };
  });
}

/** Kasten auf der Seite einer Spiegel-Playlist. */
function mirrorBox(m) {
  if (!m) return '';
  const state = m.running ? 'wird gerade aufgefrischt …' : !m.active ? (m.mode === 'once' ? 'einmal kopiert' : 'angehalten') : MODE_TEXT[m.mode];
  return `<div class="box mirror-box"><h3>↻ Spiegel: ${esc(m.label || m.name)}</h3>
    <span class="muted">${[state, `zuletzt aufgefrischt ${fmtWhen(m.last_ok)}`, m.chart_day ? `Chart-Stand ${fmtChartDay(m.chart_day)}` : ''].filter(Boolean).map(esc).join(' · ')}</span>
    ${m.last_error ? `<span class="mirror-err">${esc(m.last_error)}</span>` : ''}
    <div class="row" style="gap:8px"><button class="btn" data-mrun${m.running ? ' disabled' : ''}>Jetzt auffrischen</button><button class="btn" data-mset>Einstellungen</button></div></div>`;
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
        await afterPlChange({ playlists: true });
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
  const [entries] = await Promise.all([p.mine ? api.plLocal(p.id).then((d) => d.entries).catch(() => []) : [], loadOrg().catch(() => null)]);
  if (current.key !== r.key) return;
  const mirror = mirrorOf(p.id);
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
      <button class="btn" data-act="plmenu" aria-label="Mehr zu dieser Playlist" title="Ordner, Favorit, Umbenennen, Löschen …">⋯</button>
    </div>
    ${mirrorBox(mirror)}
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
  const asItem = { id: p.id, name: p.name, owner: p.owner, image: p.image, mine: p.mine, count: tracks.length };
  content.querySelector('[data-act=plmenu]').onclick = () => plMenu(asItem);
  content.querySelector('[data-mrun]')?.addEventListener('click', () => runMirror(mirror).then(() => route()).catch((e) => toast(e.message)));
  content.querySelector('[data-mset]')?.addEventListener('click', () => mirrorSettings(mirror, asItem));
  markPlaying();
  mountStage(coverSrc({ id: 'pl:' + p.id, image: p.image }, 600));
}

/** Fremde Playlists (z. B. von Radiosendern oder Spotify selbst): Spotify gibt deren Titel
 *  an Apps im Entwicklungsmodus nicht heraus. Dann wenigstens zeigen, was los ist. */
async function lockedPlaylist(id) {
  const info = (await loadPlaylists().catch(() => [])).find((x) => x.id === id) || { name: 'Playlist' };
  setTimeout(() => content.querySelector('[data-mirror-this]')?.addEventListener('click', () => mirrorDialog(`https://open.spotify.com/playlist/${id}`)));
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
      <p style="margin:0;line-height:1.6">Als Spiegel kopiert BulldogBeats sie in eine eigene Playlist, sofern Spotify die Titel dem Server freigibt (bei Playlists anderer Nutzer meist ja, bei Playlists von Spotify selbst nein).</p>
      <div class="row" style="gap:8px;margin-top:6px"><button class="btn primary" data-mirror-this>↻ Als Spiegel übernehmen</button>
      <a class="btn" href="https://open.spotify.com/playlist/${encodeURIComponent(id)}" target="_blank" rel="noopener">In Spotify öffnen ↗</a></div>
    </div>
  </div>`;
}

function viewOffline() {
  content.innerHTML = `<h1 class="page">Mehr</h1>
    <div class="stack" style="gap:10px;max-width:560px;margin-bottom:28px">
      <a class="box more-link" href="#/neu"><b>Neuerscheinungen</b><span class="muted">Neue und angekündigte Alben deiner Interpreten</span></a>
      <a class="box more-link" href="#/mitwirkende"><b>Mitwirkende</b><span class="muted">Komponisten, Musiker und Produzenten in deiner Sammlung</span></a>
      <a class="box more-link" href="#/statistik"><b>Hörstatistik</b><span class="muted">Meistgespielt, lange nicht gehört und Jahresrückblick</span></a>
      <a class="box more-link" href="#/musikordner"><b>Musikordner</b><span class="muted">Welche Ordner auf dem Server eingelesen werden</span></a>
      <a class="box more-link" href="#/spotifyordner"><b>Spotify-Ordner</b><span class="muted">Eigene Titel für die Spotify-App bereitstellen, auch unterwegs am iPhone</span></a>
      <button class="box more-link" data-manage-cats style="text-align:left"><b>Kategorien</b><span class="muted">Eigene Kategorien wie „Solo Deutsch“ umbenennen oder löschen</span></button>
      <a class="box more-link" href="#/klang"><b>Klang</b><span class="muted">Lautstärkeangleich und Überblenden</span></a>
      <a class="box more-link" href="#/aufraeumen"><b>Aufräumliste</b><span class="muted">Alben ohne Cover oder Jahr, doppelte Alben, kaputte Dateien</span></a>
      <a class="box more-link" href="#/sicherung"><b>Sicherung</b><span class="muted">Meine Änderungen, nächtliche Sicherung und Cloud</span></a>
      <a class="box more-link" href="#/verbindungen"><b>Verbindungen</b><span class="muted">Wie gut Spotify, MusicBrainz und die anderen Dienste gerade antworten</span></a>
    </div>
    <h2 class="sec">Offline</h2><div class="empty" style="text-align:left;padding:0">Hier kannst du später FLAC- und MP3-Alben aufs iPhone laden.
    FLAC wird dafür kleiner umgewandelt, damit es unterwegs weniger Platz braucht.</div>`;
  content.querySelector('[data-manage-cats]').onclick = () => manageCatsDialog();
}

// ---------------------------------------------------------------- Hörstatistik (stats.js)

const viewStats = createStats({ content, player, lib, keyOf, albumTile, artistCover, artistLinks, menuBtn, remember, markPlaying, loadLibrary,
  isCurrent: (key) => current.key === key });

// ---------------------------------------------------------------- Verbindungen (verbindungen.js)

const viewConnections = createConnections({ content, toast, isCurrent: (key) => current.key === key });

// ---------------------------------------------------------------- Neuerscheinungen (neu.js)

const viewReleases = createReleases({ content, lib, keyOf, albumTile, loadLibrary, toast, isCurrent: (key) => current.key === key,
  findOnSpotify: (a) => (spotify.isConnected() ? findOnSpotify(a) : null), canSearch: () => searchScope() !== 'mediathek' && (spotify.isConnected() || tidal.isConnected()),
  spotifyArtists: () => [...new Set(lib.albums.filter((a) => a.id.startsWith('sp:') && a.artist !== VA).map((a) => a.artist))] });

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

const DUP_LEVELS = [
  ['same', 'Doppelt vorhanden', 'Dieselben Lieder liegen mehrmals im selben Format auf der Platte.'],
  ['format', 'Als FLAC und als MP3', 'Dasselbe Album in beiden Formaten.'],
  ['maybe', 'Vielleicht doppelt', 'Gleicher Name, aber nur ein Teil der Lieder ist gleich: eine andere Ausgabe oder eine unvollständige Kopie.'],
  ['split', 'Gleicher Name, andere Lieder', 'Vielleicht ist ein Album auf zwei Ordner verteilt, vielleicht sind es wirklich verschiedene Alben.'],
];
const CLEAN_TABS = [['no_cover', 'Ohne Cover'], ['no_year', 'Ohne Jahr'], ['dup_albums', 'Doppelte Alben'], ['dup_tracks', 'Doppelte Titel'], ['bad_files', 'Nicht lesbar']];

async function viewCleanup(r) {
  const wanted = r.params.get('tab') || 'no_cover';
  const tab = CLEAN_TABS.some(([k]) => k === wanted) ? wanted : 'dup_albums';
  content.innerHTML = '<h1 class="page">Aufräumliste</h1><p class="muted">Wird zusammengestellt …</p>';
  const d = await fetch('/api/cleanup').then((x) => { if (!x.ok) throw new Error(x.status); return x.json(); });
  if (current.view !== 'aufraeumen') return;
  const count = { no_cover: d.no_cover.length, no_year: d.no_year.length, dup_albums: d.dup_albums.filter((g) => !g.ignored).length, dup_tracks: d.dup_tracks.length, bad_files: d.bad_files.length };
  const tagLink = (id) => `<a class="btn" href="#/tags/${encodeURIComponent(id)}">Tags bearbeiten</a>`;
  const albumRow = (a, extra = '') => `<div class="clean-row">
      <a href="#/album/${encodeURIComponent(a.id)}" class="clean-cover">${coverHtml(a, 120)}</a>
      <div class="clean-main"><a href="#/album/${encodeURIComponent(a.id)}"><b>${esc(a.title)}</b></a>
        <span class="muted">${esc(a.artist)}${a.year ? ` · ${a.year}` : ''} · ${a.tracks} Titel · ${esc((a.formats || []).join(', '))}</span>${extra}</div>
      <div class="clean-act">${tagLink(a.id)}</div></div>`;
  const mb = (n) => n >= 1e9 ? `${(n / 1e9).toLocaleString('de-DE', { maximumFractionDigits: 1 })} GB` : `${nf.format(Math.max(1, Math.round(n / 1e6)))} MB`;
  const dupGroup = (g) => `<div class="clean-group dup">${g.copies.map((a) => albumRow({ ...a, formats: [a.formats[0] + (a.quality ? ` ${a.quality}` : '')] },
      `<span class="dup-path">${a.paths.map(esc).join('<br>')}</span>
       <span class="muted">${mb(a.size)}${a.best ? ' <span class="badge dup-best">Beste Fassung</span>' : ''}${a.other ? ' <span class="badge foreign">weicht ab</span>' : ''}</span>`)).join('')}
      <div class="dup-foot"><span class="muted">${g.identical ? 'Alle Dateien sind gleich groß, sehr wahrscheinlich eine reine Kopie.' : ''}</span>
        <button class="btn" data-dup="${g.key}" data-ignore="${g.ignored ? '' : '1'}">${g.ignored ? 'Wieder anzeigen' : 'So gewollt, ausblenden'}</button></div></div>`;
  const empty = (msg) => `<div class="empty">${msg}</div>`;
  const hint = {
    no_cover: 'Tipp: Im Tag-Editor kannst du ein Cover hochladen oder es von MusicBrainz holen.',
    no_year: 'Tipp: Im Tag-Editor trägt „Titel und Jahr von MusicBrainz eintragen“ das Jahr oft gleich ein.',
dup_albums: 'Alben, die in deinen eingelesenen Musikordnern mehrfach liegen, auch unter anderem Namen. Verglichen werden die Lieder und ihre Länge. Die App löscht nichts: Den überflüssigen Ordner entfernst du selbst und klickst danach auf „Neu einlesen“.',
    dup_tracks: 'Titel, die im selben Album doppelt liegen (z. B. „01.flac“ und „01 (1).flac“). Die Dateien bleiben unangetastet, löschen musst du selbst.',
    bad_files: 'Diese Dateien ließen sich beim Einlesen oder beim Messen der Lautstärke nicht (ganz) lesen. Oft hilft nur, das Album neu zu rippen oder neu herunterzuladen.',
  }[tab];
  const panes = {
    no_cover: () => d.no_cover.length ? d.no_cover.map((a) => albumRow(a)).join('') : empty('Alle Alben haben ein Cover.'),
    no_year: () => d.no_year.length ? d.no_year.map((a) => albumRow(a)).join('') : empty('Alle Alben haben ein Jahr.'),
    dup_albums: () => {
      const shown = d.dup_albums.filter((g) => !g.ignored), hidden = d.dup_albums.filter((g) => g.ignored);
      const secs = DUP_LEVELS.map(([lv, name, text]) => {
        const gs = shown.filter((g) => g.level === lv);
        return gs.length ? `<section class="dup-sec"><h2 class="sec">${name} <span class="muted">${nf.format(gs.length)}</span></h2><p class="muted">${text}</p>${gs.map(dupGroup).join('')}</section>` : '';
      }).join('');
      return (secs || empty('Keine doppelten Alben gefunden.'))
        + (hidden.length ? `<details class="dup-hidden"><summary>Ausgeblendet <span class="muted">${nf.format(hidden.length)}</span></summary>${hidden.map(dupGroup).join('')}</details>` : '');
    },
    dup_tracks: () => d.dup_tracks.length ? d.dup_tracks.map((a) => albumRow(a, `<ul class="clean-files">${a.files.map((fs) => `<li><b>${esc(fs[0].title)}</b> <span class="muted">${fs.length}× (${fs.map((f) => esc(f.file)).join(', ')})</span></li>`).join('')}</ul>`)).join('') : empty('Keine doppelten Titel gefunden.'),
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
  $$('[data-dup]', content).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await fetch('/api/cleanup/dup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: b.dataset.dup, ignore: !!b.dataset.ignore }) });
      if (!res.ok) throw new Error(`Fehler ${res.status}`);
      const y = content.scrollTop;
      if (current.view === 'aufraeumen') { await viewCleanup(r); content.scrollTop = y; }
    } catch (e) { toast('Ausblenden: ' + e.message); b.disabled = false; }
  }));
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

// ---------------------------------------------------------------- Sicherung und Änderungsprotokoll

const fmtBytes = (n) => (n == null ? '–' : n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2).replace('.', ',')} GB`
  : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmtStamp = (iso) => {
  if (!iso) return '–';
  const d = new Date(iso);
  return isNaN(d) ? esc(iso) : d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' Uhr';
};
const showVal = (v) => (v === null || v === undefined || v === '' ? '<span class="muted">(leer)</span>' : esc(typeof v === 'object' ? JSON.stringify(v) : v));
const jsonOrThrow = async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(d.detail || r.status); e.status = r.status; throw e; } return d; };

let backupPoll;
async function viewBackup(r) {
  clearTimeout(backupPoll);
  const key = r.key;
  const [st, ch] = await Promise.all([fetch('/api/sicherung').then(jsonOrThrow), fetch('/api/aenderungen?limit=300').then(jsonOrThrow)]);
  if (current.key !== key) return;
  const b = st.backup, c = st.cloud, n = st.changes;
  const cloudLine = !st.cloud_ready
    ? `<span class="muted">Nicht eingerichtet. Das ist freiwillig und schützt auch, wenn der ganze Server ausfällt.</span>`
    : !c ? '<span class="muted">Noch nicht gespiegelt</span>'
    : c.ok ? `<span><span class="bk-ok">✓ ${fmtStamp(c.at)}</span> <span class="muted">· ${fmtBytes(c.size)} nach ${esc(st.remote)}</span></span>`
    : `<span class="bk-warn">Fehlgeschlagen am ${fmtStamp(c.at)}: ${esc(c.error)}</span>`;
  const tooBig = st.cloud_ready && st.upload_size > st.cloud_max;
  const cp = st.copy;
  const copyLine = !cp ? '<span class="muted">Folgt mit der nächsten Sicherung</span>'
    : cp.ok ? `<b>${fmtStamp(cp.at)}</b><span class="muted">${esc(cp.folder || '')} · ${nf.format(cp.count)} ${cp.count === 1 ? 'Stand' : 'Stände'}</span>`
    : `<span class="bk-warn">Ging nicht (${fmtStamp(cp.at)}): ${esc(cp.error)}</span>`;
  const kinds = { tag: 'Tag', cover: 'Cover', art: 'Art', kategorie: 'Kategorie', 'kategorie-liste': 'Kategorien', musicbrainz: 'MusicBrainz' };
  const row = (e) => {
    const where = e.art === 'tag' ? esc(e.datei) : e.art === 'kategorie-liste' ? `Kategorie „${esc(e.neu || e.alt)}“ ${esc(e.aktion)}`
      : String(e.album_id || '').startsWith('sp:') ? `Spotify-Album <span class="muted">${esc(e.album_id.slice(3))}</span>`
      : `${esc(e._album || e._ordner || e.datei || e.album_id || '')}${e._interpret ? ` <span class="muted">· ${esc(e._interpret)}</span>` : ''}`;
    const vals = e.art === 'cover'
      ? `${e.alt ? 'anderes Cover' : '<span class="muted">(kein eigenes Cover)</span>'} → neues Cover <span class="muted">(${esc(e.quelle || '')}${e.eingebettet ? ', eingebettet' : ''})</span>`
      : e.art === 'kategorie-liste' ? (e.aktion === 'umbenannt' ? `${showVal(e.alt)} → ${showVal(e.neu)}` : '')
      : `${showVal(e.alt)} → <b>${showVal(e.neu)}</b>`;
    return `<div class="bk-row${e.rueckgaengig ? ' undone' : ''}">
      <div class="bk-main"><span class="muted bk-meta">${fmtStamp(e.datum)} · ${kinds[e.art] || esc(e.art)}${e.art === 'tag' ? ` · ${esc(e.feld_name)}` : e.art !== 'kategorie-liste' ? '' : ''}</span>
        <span class="bk-where">${where}</span><span class="bk-vals">${e.art !== 'tag' && e.art !== 'kategorie-liste' ? `${esc(e.feld_name)}: ` : ''}${vals}</span>
        ${e.rueckgaengig ? `<span class="muted bk-meta">rückgängig gemacht am ${fmtStamp(e.rueckgaengig)}</span>` : ''}</div>
      <div>${e.undo ? `<button class="btn" data-undo="${esc(e.id)}">Rückgängig</button>` : ''}</div></div>`;
  };
  content.innerHTML = `<h1 class="page">Sicherung</h1>
    <div class="bk-grid">
      <section class="box"><span class="kicker">Letzte Sicherung</span>
        ${b && b.file ? `<b>${fmtStamp(b.at)}</b><span class="muted">${esc(b.file)} · ${fmtBytes(b.size)} · ${b.count} von ${st.keep} Ständen</span>${st.stale ? '<span class="bk-warn">Die letzte Sicherung ist älter als zwei Tage.</span>' : ''}` : '<span class="muted">Noch keine</span>'}
        ${b && b.error ? `<span class="bk-warn">${b.error.startsWith('Pausiert') ? '' : `Letzter Versuch fehlgeschlagen (${fmtStamp(b.failed_at)}): `}${esc(b.error)}</span>` : ''}
        <span class="muted">Jede Nacht um ${esc(st.time)} Uhr: Datenbank (${fmtBytes(st.db_size)}) und meine Änderungen nach data/backup.</span></section>
      <section class="box"><span class="kicker">Zweite Kopie auf der Musikplatte</span>${copyLine}
        <span class="muted">Damit überlebt die Sicherung auch, wenn die Platte im Server kaputtgeht.</span></section>
      <section class="box"><span class="kicker">Cloud-Spiegelung</span>${cloudLine}
        ${tooBig ? `<span class="bk-warn">Zu groß für die Cloud: ${fmtBytes(st.upload_size)} (erlaubt ${fmtBytes(st.cloud_max)}). Es wird nichts hochgeladen.</span>` : !st.cloud_ready ? '' : `<span class="muted">Hochzuladen: ${fmtBytes(st.upload_size)} von höchstens ${fmtBytes(st.cloud_max)}</span>`}</section>
      <section class="box"><span class="kicker">Meine Änderungen</span>
        <b>${nf.format(n.aktiv)} gespeichert</b>
        <span class="muted">${nf.format(n.tags)} Tags · ${nf.format(n.cover)} Cover · ${nf.format(n.app)} Zuordnungen · ${fmtBytes(st.changes_size)}</span>
        <span class="muted">${n.ausgangsstand ? `Ausgangsstand aller Tags vom ${esc(n.ausgangsstand.split('-').reverse().join('.'))}` : st.baseline?.running ? `Ausgangsstand wird gespeichert (${nf.format(st.baseline.done)} von ${nf.format(st.baseline.total)} Dateien) …` : 'Ausgangsstand folgt nach dem Einlesen'}</span></section>
    </div>
    <div class="row" style="gap:10px;margin:16px 0 30px;flex-wrap:wrap">
      <button class="btn primary" id="bk-now" ${st.running ? 'disabled' : ''}>${st.running ? esc(st.phase || 'Läuft …') : 'Jetzt sichern'}</button>
      <span class="muted" style="align-self:center">Einstellungen (Sortierung, Lautstärke, Farbschema …) liegen auch auf dem Server und gelten auf jedem Gerät.</span>
    </div>

    <h2 class="sec">Änderungen erneut anwenden</h2>
    <p class="muted" style="max-width:760px;line-height:1.55;margin:0 0 10px">Wenn die Musik-SSD aus einer älteren Sicherung zurückgespielt wurde: BulldogBeats vergleicht die Dateien mit dem Protokoll und zeigt vorher, was es wieder hineinschreiben würde.</p>
    <label class="check-row" style="margin-bottom:10px"><input type="checkbox" id="ra-base"><span>Auch den Ausgangsstand einbeziehen <span class="muted">(Änderungen von vor dem Protokoll; setzt aber auch Tags zurück, die du seitdem außerhalb der App geändert hast)</span></span></label>
    <div id="ra"><button class="btn" id="ra-check">Vorschau erstellen</button></div>

    <h2 class="sec" style="margin-top:30px">Protokoll <span class="muted" style="font-weight:500">${nf.format(ch.total)}</span></h2>
    <div class="bk-list">${ch.entries.length ? ch.entries.map(row).join('') : '<div class="empty" style="text-align:left;padding:0">Noch keine Änderungen. Alles, was du ab jetzt im Tag-Editor, bei Kategorien oder mit MusicBrainz änderst, landet hier und im Ordner data/meine-aenderungen.</div>'}</div>
    ${ch.total > ch.entries.length ? `<p class="muted">Gezeigt werden die letzten ${ch.entries.length}. Alle stehen in data/meine-aenderungen.</p>` : ''}`;

  $('#bk-now').onclick = async (e) => {
    e.target.disabled = true; e.target.textContent = 'Läuft …';
    await fetch('/api/sicherung', { method: 'POST' }).catch(() => null);
    const wait = async () => {
      const s = await fetch('/api/sicherung').then(jsonOrThrow).catch(() => null);
      if (current.key !== key) return;
      if (s?.running) { $('#bk-now').textContent = s.phase || 'Läuft …'; backupPoll = setTimeout(wait, 1500); return; }
      toast(!s || s.backup?.error ? 'Die Sicherung ging nicht.' : s.copy && !s.copy.ok ? 'Gesichert, aber die zweite Kopie ging nicht.' : s.cloud && !s.cloud.ok && s.cloud_ready ? 'Gesichert, aber die Cloud-Spiegelung ging nicht.' : 'Gesichert.');
      viewBackup(r);
    };
    backupPoll = setTimeout(wait, 1000);
  };
  $$('[data-undo]', content).forEach((btn) => btn.addEventListener('click', () => undoChange(btn, r)));
  $('#ra-check').onclick = () => reapplyCheck(key);
  const pending = await fetch('/api/aenderungen/pruefen').then(jsonOrThrow).catch(() => null);
  if (pending?.running || pending?.count != null) reapplyShow(key, pending);
}

async function undoChange(btn, r, force = false) {
  btn.disabled = true;
  try {
    await fetch(`/api/aenderungen/${encodeURIComponent(btn.dataset.undo)}/rueckgaengig${force ? '?force=1' : ''}`, { method: 'POST' }).then(jsonOrThrow);
    toast('Rückgängig gemacht.');
    lib.version = null;
    loadLibrary().catch(() => {});
    viewBackup(r);
  } catch (e) {
    btn.disabled = false;
    if (e.status === 409 && !force && /Trotzdem/.test(e.message)) {
      sheet('Inzwischen geändert', `<p style="margin:0 0 14px;line-height:1.55">${esc(e.message)}</p>
        <div class="row" style="gap:10px"><button class="btn primary" data-force>Ja, zurücksetzen</button><button class="btn" data-close-sheet>Abbrechen</button></div>`, (el) => {
        $('[data-force]', el).onclick = () => { closeSheet(); undoChange(btn, r, true); };
      });
    } else toast('Rückgängig ging nicht: ' + e.message);
  }
}

async function reapplyCheck(key) {
  await fetch(`/api/aenderungen/pruefen?ausgangsstand=${$('#ra-base').checked ? 1 : 0}`, { method: 'POST' });
  reapplyShow(key, { running: true, done: 0, total: 0 });
}

function reapplyShow(key, st) {
  const box = $('#ra');
  if (!box || current.key !== key) return;
  if (st.running) {
    box.innerHTML = `<p class="muted">Dateien werden verglichen … ${st.total ? `${nf.format(st.done)} von ${nf.format(st.total)}` : ''}</p>`;
    backupPoll = setTimeout(async () => reapplyShow(key, await fetch('/api/aenderungen/pruefen').then(jsonOrThrow).catch(() => ({ error: 'Server nicht erreichbar' }))), 1200);
    return;
  }
  if (st.error) { box.innerHTML = `<p class="bk-warn">Vergleich ging nicht: ${esc(st.error)}</p><button class="btn" id="ra-check">Noch einmal</button>`; $('#ra-check').onclick = () => reapplyCheck(key); return; }
  const done = st.applied ? `<p class="bk-ok">Zuletzt angewendet ${fmtStamp(st.applied.at)}: ${nf.format(st.applied.dateien)} Dateien, ${st.applied.cover} Cover${st.applied.fehler?.length ? `, ${st.applied.fehler.length} Fehler (${esc(st.applied.fehler[0])})` : ''}.</p>` : '';
  if (st.count == null) { box.innerHTML = `${done}<button class="btn" id="ra-check">Vorschau erstellen</button>`; $('#ra-check').onclick = () => reapplyCheck(key); return; }
  const items = st.items || [];
  const ok = items.filter((i) => !i.fehlt && !i.fehler);
  const bad = items.filter((i) => i.fehlt || i.fehler);
  if ($('#ra-base')) $('#ra-base').checked = !!st.baseline;
  box.innerHTML = `${done}${!items.length ? '<p class="bk-ok">✓ Alles stimmt: Die Dateien enthalten alle protokollierten Änderungen.</p><button class="btn" id="ra-check">Neu vergleichen</button>' : `
    <p style="margin:0 0 10px"><b>${nf.format(ok.length)} Abweichungen</b> in ${nf.format(st.files)} Dateien${bad.length ? `, ${nf.format(bad.length)} Dateien fehlen oder sind nicht lesbar` : ''}. <span class="muted">Stand ${fmtStamp(st.at)}</span></p>
    <div class="row" style="gap:10px;margin-bottom:10px;flex-wrap:wrap">
      <button class="btn primary" id="ra-apply" ${ok.length ? '' : 'disabled'}>Ausgewählte in die Dateien schreiben</button>
      <button class="btn" id="ra-all">Alle / keine</button><button class="btn" id="ra-check">Neu vergleichen</button></div>
    <div class="bk-table"><table><thead><tr><th></th><th>Datei</th><th>Feld</th><th>Jetzt in der Datei</th><th>Wird zu</th><th>Quelle</th></tr></thead><tbody>
    ${items.map((i) => `<tr class="${i.fehlt || i.fehler ? 'bad' : ''}"><td>${i.fehlt || i.fehler ? '' : `<input type="checkbox" data-nr="${i.nr}" checked>`}</td>
      <td class="f">${esc(i.datei)}</td><td>${i.fehlt ? 'Datei fehlt' : i.fehler ? 'nicht lesbar' : esc(FIELD_DE[i.feld] || i.feld)}</td>
      <td>${i.fehlt || i.fehler ? esc(i.fehler || '') : showVal(i.jetzt)}</td><td>${i.feld === 'cover' ? 'gespeichertes Cover' : i.fehlt ? '' : `<b>${showVal(i.soll)}</b>`}</td>
      <td class="muted">${esc(i.quelle || '')}${i.datum ? `, ${fmtStamp(i.datum)}` : ''}</td></tr>`).join('')}
    </tbody></table></div>${st.count > items.length ? `<p class="muted">Gezeigt werden ${nf.format(items.length)} von ${nf.format(st.count)}. „Ausgewählte“ schreibt nur die gezeigten.</p>` : ''}`}`;
  $('#ra-check').onclick = () => reapplyCheck(key);
  if (!items.length) return;
  $('#ra-all').onclick = () => { const cb = $$('[data-nr]', box); const on = !cb.every((x) => x.checked); cb.forEach((x) => { x.checked = on; }); };
  $('#ra-apply').onclick = async (e) => {
    const nrs = $$('[data-nr]', box).filter((x) => x.checked).map((x) => +x.dataset.nr);
    if (!nrs.length) return toast('Nichts ausgewählt.');
    e.target.disabled = true; e.target.textContent = 'Wird geschrieben …';
    try {
      const res = await fetch('/api/aenderungen/anwenden', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nrs }) }).then(jsonOrThrow);
      toast(`${res.dateien} Dateien und ${res.cover} Cover geschrieben${res.fehler.length ? `, ${res.fehler.length} Fehler` : ''}.`);
      lib.version = null;
      loadLibrary().catch(() => {});
      reapplyShow(key, await fetch('/api/aenderungen/pruefen').then(jsonOrThrow));
    } catch (err) { toast('Schreiben ging nicht: ' + err.message); e.target.disabled = false; e.target.textContent = 'Ausgewählte in die Dateien schreiben'; }
  };
}
const FIELD_DE = { title: 'Titel', artist: 'Interpret', albumartist: 'Albuminterpret', album: 'Album', year: 'Jahr', genre: 'Genre', track: 'Titelnummer', disc: 'CD-Nummer', compilation: 'Sampler', cover: 'Cover' };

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

// ---------------------------------------------------------------- Begleitspalte rechts (Dreiteilung A, Jürgen 22.12.)

const npArtists = new Map();
const npInfo = (name) => { if (!npArtists.has(name)) npArtists.set(name, api.artistInfo(name).catch(() => null).then((d) => { if (!d || d.error || d.partial) npArtists.delete(name); return d; })); return npArtists.get(name); };
let npPref = store.get('npPanel', true);
function npSync() {
  document.body.classList.toggle('np-on', npPref && !!player.current);
  $('#btn-panel')?.setAttribute('aria-pressed', String(npPref));
}
function renderPanel() {
  npSync();
  const el = $('#np-panel'), t = player.current;
  if (!el || !t || !npPref) return;
  const al = albumFor(t);
  const name = String(t.artist || '').split(/\s*(?:,|;|\s+feat\.?\s+|\s+ft\.?\s+|\s+&\s+)\s*/i)[0].trim();
  const yr = t.year ? ' · ' + t.year : '';
  const albumLine = !t.album ? '' : t.album_id
    ? `<a class="muted" href="#/album/${encodeURIComponent(t.album_id)}">${esc(t.album)}${yr}</a>`
    : `<span class="muted">${esc(t.album)}${yr}</span>`;
  const solo = name && name !== VA;
  el.innerHTML = `<span class="kicker">Jetzt läuft</span>
    <a class="npp-cover" href="#/wiedergabe" aria-label="Wiedergabe öffnen">${coverHtml(al, 600)}</a>
    <div class="stack" style="gap:4px;min-width:0"><span class="npp-title">${esc(t.title)}</span><span class="npp-sub">${artistLinks(t.artist)}</span>${albumLine}</div>
    ${solo ? `<section class="npp-artist" id="npp-artist"><div class="npp-artist-body"><span class="kicker">Über den Interpreten</span><a class="npp-name" href="#/interpret/${encodeURIComponent(name)}">${esc(name)}</a><span class="muted" style="font-size:13px">Wird bei Wikipedia nachgeschlagen …</span></div></section>` : ''}
    <section class="npp-next"><span class="kicker">Als Nächstes</span><div id="npp-queue"></div></section>`;
  renderPanelQueue();
  coverColor(coverSrc(al, 120)).then((rgb) => {
    if (player.current !== t) return;
    rgb = rgb || hexRgb(colorsFor(al.id || al.title)[0]);
    if (rgb) el.style.setProperty('--pv', tintOf(rgb).cv); else el.style.removeProperty('--pv');
  });
  if (!solo) return;
  npInfo(name).then((info) => {
    const box = $('#npp-artist');
    if (!box || player.current !== t) return;
    const b = info?.found ? info.bio : null;
    const y = (v) => (v || '').slice(0, 4);
    const meta = info?.found ? [{ Group: 'Band', Person: 'Musiker', Orchestra: 'Orchester', Choir: 'Chor' }[info.type], info.area,
      info.begin && (info.type === 'Person' ? `geboren ${y(info.begin)}` : `gegründet ${y(info.begin)}`)].filter(Boolean).join(' · ') : '';
    box.innerHTML = `${b?.image ? `<img class="npp-photo" src="${esc(b.image)}" alt="" onerror="this.remove()">` : ''}<div class="npp-artist-body"><span class="kicker">Über den Interpreten</span>
      <a class="npp-name" href="#/interpret/${encodeURIComponent(name)}">${esc(name)}</a>${meta ? `<span class="muted" style="font-size:13px">${esc(meta)}</span>` : ''}
      ${b?.text ? `<p class="npp-bio">${esc(b.text.split(/\n+/)[0])}</p>` : ''}
      <a href="#/interpret/${encodeURIComponent(name)}" style="font-size:13px;font-weight:600">Zur Interpretenseite</a></div>`;
  });
}
function renderPanelQueue() {
  const box = $('#npp-queue');
  if (!box) return;
  const up = player.upcoming().slice(1, 7);
  box.innerHTML = up.length
    ? up.map(({ track: q, orderPos }) => `<button class="npp-q" data-pos="${orderPos}">${coverHtml(albumFor(q), 120)}<span class="qt"><b>${esc(q.title)}</b><span>${esc(q.artist || '')}</span></span></button>`).join('')
    : '<p class="muted" style="margin:0;font-size:13.5px">Danach ist die Warteschlange leer.</p>';
  $$('[data-pos]', box).forEach((b) => b.addEventListener('click', () => player.jump(+b.dataset.pos)));
}
$('#btn-panel').onclick = () => { npPref = !npPref; store.set('npPanel', npPref); renderPanel(); };
player.addEventListener('track', renderPanel);
player.addEventListener('queue', renderPanelQueue);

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

showScope();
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
// Seitenleiste breiter/schmaler ziehen (Jürgen 22.12.); Breite bleibt gemerkt (bb.sideW).
(() => {
  const MIN = 200, MAX = 420, DEF = 236, h = $('#side-resizer');
  if (!h) return;
  const set = (w, save) => {
    w = Math.round(Math.min(MAX, Math.max(MIN, w)));
    document.documentElement.style.setProperty('--side-w', w + 'px');
    h.setAttribute('aria-valuenow', w);
    if (save) store.set('sideW', w);
    return w;
  };
  h.setAttribute('aria-valuemin', MIN); h.setAttribute('aria-valuemax', MAX);
  set(store.get('sideW', DEF), false);
  const width = () => $('.sidebar').getBoundingClientRect().width;
  h.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX, w0 = width();
    h.setPointerCapture(e.pointerId);
    h.classList.add('dragging'); document.body.classList.add('resizing-side');
    const move = (ev) => set(w0 + ev.clientX - x0, false);
    const up = () => {
      h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up);
      h.classList.remove('dragging'); document.body.classList.remove('resizing-side');
      set(width(), true);
    };
    h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
  });
  h.addEventListener('dblclick', () => set(DEF, true));
  h.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (d) { e.preventDefault(); e.stopPropagation(); set(width() + d, true); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); set(e.key === 'Home' ? MIN : MAX, true); }
  });
})();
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
  const typing = e.target.closest('input, textarea, select, [contenteditable]') && e.target.type !== 'range';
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
  const n = syncing ? 0 : lib.albums.filter((a) => a.formats.includes('Spotify')).length;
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
  try {
    st = await api.status();
    lastStatus = st;
    renderSources();
    if (st.version !== lib.version) {
      const changed = await loadLibrary();
      if (changed && LIB_VIEWS.includes(current.view)) route();
    }
  } catch { clearTimeout(statusTimer); statusTimer = setTimeout(pollStatus, 15000); return; } // Server kurz weg: weiter versuchen
  if (!document.hidden) syncSpotify();
  clearTimeout(statusTimer); // falls inzwischen eine zweite Abfrage gestartet wurde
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
  const library = loadLibrary().catch((e) => console.error(e)); // gleichzeitig mit dem Status laden, nicht danach
  try { lastStatus = await api.status(); } catch (e) { console.error(e); }
  try { await spotify.init(lastStatus?.spotify_client_id); } catch (e) { toast(e.message); }
  const srv = spotify.takeServerLoginResult();
  if (srv) toast(srv.ok ? 'Der Server ist jetzt mit Spotify verbunden. Spiegel werden ab jetzt jeden Morgen aufgefrischt.' : srv.error, 8000);
  if (spotify.isConnected()) Promise.all([loadPlaylists(), loadOrg()]).then(renderNavPlaylists).catch(() => {});
  try { await tidal.init(lastStatus?.tidal_client_id); } catch (e) { toast(e.message); }
  tidal.on(() => renderSources());
  await library;
  if (spotify.isConnected()) merge(); // die gespeicherten Spotify-Alben dazunehmen
  renderDevice();
  loadSq();
  route();
  pollStatus();
  updatePlayState();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
