// Neuerscheinungen der eigenen Interpreten (Jürgen 29.12.2026). Die Liste stellt der Server zusammen (backend/app/releases.py).
import { api, coverHtml, esc } from './lib.js';

const KINDS = [['album', 'Alben'], ['mehr', 'Live, Best-of und Remixe'], ['single', 'Singles und EPs'], ['alle', 'Alles']];
const EMPTY = { album: 'keine neuen Alben', mehr: 'keine neuen Live-Alben, Best-ofs oder Remixe', single: 'keine neuen Singles oder EPs', alle: 'keine Neuerscheinungen' };
const nf = new Intl.NumberFormat('de-DE');
const at = (d) => new Date(`${d}T12:00:00`);
const month = (d) => at(`${d.slice(0, 7)}-01`).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
const day = (d) => (d.length === 10 ? at(d).toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' }) : d.length === 7 ? month(d) : d);

/** d: Bausteine aus app.js (content, lib, keyOf, albumTile, loadLibrary, isCurrent, toast, findOnSpotify, spotifyArtists, canSearch). */
export function createReleases(d) {
  const { content, lib } = d;
  let timer = 0;

  const tile = (x) => {
    const own = lib.byKey?.get(d.keyOf({ artist: x.main, title: x.title }));
    if (own) return d.albumTile(own, `${own.artist} · ${day(x.date)}`);
    const image = `https://coverartarchive.org/release-group/${encodeURIComponent(x.id)}/front-250`;
    return `<a class="tile" data-neu="${esc(x.id)}" href="#/suche?q=${encodeURIComponent(`${x.main} ${x.title}`)}">${coverHtml({ ...x, image }, 300)}
      <span class="t1">${esc(x.title)}</span><span class="t2">${esc(x.artist)}</span><span class="t2">${esc(day(x.date))}</span></a>`;
  };

  /** Klick: noch nicht erschienen → Datum nennen, sonst das Album bei Spotify öffnen oder danach suchen. */
  async function open(x, link, today) {
    if (x.date > today) { d.toast(`„${x.title}“ von ${x.artist} erscheint ${x.date.length === 10 ? 'am ' : ''}${day(x.date)}.`); return; }
    const from = location.hash;
    link.setAttribute('aria-busy', 'true');
    const hit = await d.findOnSpotify({ artist: x.main, title: x.title });
    link.removeAttribute('aria-busy');
    if (location.hash !== from) return; // inzwischen woanders hingeklickt
    location.hash = hit ? `#/album/${encodeURIComponent(hit.id)}` : d.canSearch() ? link.getAttribute('href') : `#/interpret/${encodeURIComponent(x.own[0])}`;
  }

  return async function viewReleases(r) {
    clearTimeout(timer);
    if (!lib.version) await d.loadLibrary();
    const names = d.spotifyArtists();
    if (names.length) await api.newNames(names).catch(() => {});
    const res = await api.newReleases();
    if (!d.isCurrent(r.key)) return;
    const kind = KINDS.some(([k]) => k === r.params.get('art')) ? r.params.get('art') : 'album';
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const of = (k) => (k === 'alle' ? res.releases : res.releases.filter((x) => x.kind === k));
    const list = of(kind);
    const groups = new Map();
    const put = (name, x) => { if (!groups.has(name)) groups.set(name, []); groups.get(name).push(x); };
    list.filter((x) => x.date > today).sort((x, y) => x.date.padEnd(10, '~').localeCompare(y.date.padEnd(10, '~'))).forEach((x) => put('Demnächst', x));
    list.filter((x) => x.date <= today && x.date.length > 4).forEach((x) => put(month(x.date), x));
    list.filter((x) => x.date <= today && x.date.length === 4).forEach((x) => put(`${x.date}, genaues Datum nicht bekannt`, x));

    const busy = res.state.running || !res.checked;
    const status = busy
      ? `MusicBrainz wird gerade durchgesehen${res.state.total ? ` (${nf.format(res.state.done)} von ${nf.format(res.state.total)} Schritten)` : ''}. Die Liste füllt sich von selbst.`
      : `Zuletzt nachgesehen: ${new Date(res.checked * 1000).toLocaleString('de-DE', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })} Uhr. Quelle: MusicBrainz.`;
    content.innerHTML = `<div class="stack" style="gap:26px">
      <div class="stack" style="gap:10px"><h1 class="page">Neuerscheinungen</h1>
        <span class="muted">Was deine ${nf.format(res.artists)} Interpreten in den letzten zwölf Monaten veröffentlicht haben und was angekündigt ist.</span>
        <div class="chips">${KINDS.map(([k, l]) => `<button class="chip" data-art="${k}" aria-pressed="${k === kind}">${l} <span class="chip-n">${nf.format(of(k).length)}</span></button>`).join('')}</div></div>
      ${[...groups].map(([name, xs]) => `<section class="stack" style="gap:14px"><h2 class="section">${esc(name)}</h2><div class="grid">${xs.map(tile).join('')}</div></section>`).join('')
        || `<div class="empty">${busy ? 'Noch nichts gefunden.' : `Zurzeit sind ${EMPTY[kind]} bekannt.`}</div>`}
      <p class="muted" style="margin:0;font-size:12.5px">${status}</p></div>`;
    content.querySelectorAll('[data-art]').forEach((b) => b.addEventListener('click', () => { location.hash = `#/neu?art=${b.dataset.art}`; }));
    const byId = new Map(list.map((x) => [x.id, x]));
    content.querySelectorAll('[data-neu]').forEach((a) => a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      if (!a.hasAttribute('aria-busy')) open(byId.get(a.dataset.neu), a, today);
    }));
    // Solange noch gesucht wird, von selbst auffrischen, ohne die Stelle auf der Seite zu verlieren
    if (busy) {
      timer = setTimeout(async () => {
        if (!d.isCurrent(r.key)) return;
        const top = content.scrollTop;
        await viewReleases(r).catch(() => {});
        if (d.isCurrent(r.key)) content.scrollTop = top;
      }, 15000);
    }
  };
}
