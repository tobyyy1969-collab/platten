// Mitwirkende und Fassungen: wer an einem Lied beteiligt war, von wem das Original ist, welche Fassungen es gibt.
import { api, esc, fmtTime, store } from './lib.js';

const nf = new Intl.NumberFormat('de-DE');
const songs = (n) => `${nf.format(n)} ${n === 1 ? 'Lied' : 'Lieder'}`;
const personHref = (p) => `#/person/${encodeURIComponent(p.name)}${p.mbid ? `?id=${encodeURIComponent(p.mbid)}` : ''}`;
const plain = (s) => String(s || '').toLocaleLowerCase('de').normalize('NFD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const FIRST = 150; // Lieder, die eine Personenseite zuerst zeigt

export function initCredits(app) {
  const { content, player } = app;
  const cache = new Map(); // kurz merken: die Albumseite zeichnet sich beim Laden mehrmals neu
  const remembered = (key, load) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.p;
    const p = load().then((d) => { if (d.error) cache.delete(key); return d; }, (e) => { cache.delete(key); throw e; });
    cache.set(key, { at: Date.now(), p });
    return p;
  };

  const personLink = (p) => (p.name === 'Traditionell' ? 'Traditionell' : `<a href="${personHref(p)}">${esc(p.name)}</a>`);
  const groupHtml = (groups, total = 0) => groups.map((g) => `<div class="cr-group"><h4>${esc(g.label)}</h4>
    ${g.people.map((p) => `<div class="cr-person"><span>${personLink(p)}</span><span class="muted">${esc(p.roles.join(', '))}${total > 1 && p.tracks < total ? ` · ${songs(p.tracks)}` : ''}</span></div>`).join('')}</div>`).join('');

  const versionRow = (t, i) => `<button class="track cr-track" data-v="${i}" data-id="${esc(t.id)}"><span class="n">${esc(t.year || '')}</span>
    <span class="tt">${esc(t.title)}<span class="ta">${app.artistLinks(t.artist)} · ${esc(t.album || '')}</span></span>${app.menuBtn(t.id)}<span class="d">${fmtTime(t.duration)}</span></button>`;

  // ---------------------------------------------------------------- Lied

  const songData = (t) => {
    const p = app.isOwn(t) ? { track: t.id } : { artist: t.artist, title: t.title, duration: Math.round(t.duration || 0) };
    return remembered('song|' + JSON.stringify(p), () => api.song(p));
  };

  /** Mitwirkende, Original und Fassungen eines Liedes in ein Element schreiben. */
  async function songInto(box, t, tries = 0) {
    if (!box) return;
    if (!tries) box.innerHTML = '<p class="muted">Mitwirkende werden nachgeschlagen …</p>';
    const d = await songData(t).catch(() => ({ groups: [], versions: [], works: [], based: [], error: 'Die Mitwirkenden ließen sich gerade nicht laden.' }));
    if (!box.isConnected) return;
    // Der Server sucht im Hintergrund weiter: ein paarmal nachsehen, solange dasselbe Lied offen ist
    const mark = box.dataset.song = `${t.id}|${t.title}`;
    if (d.pending && tries < 6) setTimeout(() => { if (box.isConnected && box.dataset.song === mark && box.querySelector('[data-pending]')) songInto(box, t, tries + 1); }, 10000);
    d.versions.forEach(app.remember);
    const empty = d.error || 'Zu diesem Lied sind keine Mitwirkenden bekannt.';
    box.innerHTML = `<section class="cr-song"${d.pending ? ' data-pending' : ''}><h3>Mitwirkende</h3>
        ${d.groups.length ? `<div class="cr-groups">${groupHtml(d.groups)}</div>` : `<p class="muted">${esc(empty)}</p>`}</section>
      ${d.versions.length ? `<section class="cr-song"><h3>Andere Fassungen in deiner Sammlung</h3><div class="tracks">${d.versions.map(versionRow).join('')}</div></section>` : ''}
      ${d.works.length ? '<section class="cr-song" data-origin><h3>Original und andere Fassungen</h3><p class="muted">Das Original wird gesucht. Bei sehr bekannten Liedern dauert das einige Sekunden.</p></section>' : ''}`;
    box.querySelectorAll('[data-v]').forEach((b) => b.addEventListener('click', () => player.playList([d.versions[+b.dataset.v]], 0)));
    if (d.works.length) origin(box.querySelector('[data-origin]'), t, d);
  }

  async function origin(el, t, d) {
    // Beruht das Lied auf einem anderen (etwa eine deutsche Fassung), zählt dessen erste Aufnahme als Original.
    // Bei einem Medley gibt es kein einzelnes Original, dann wird nur das erste Lied gezeigt.
    const load = (id) => remembered('work|' + id, () => api.work(id)).catch(() => ({ found: false, error: true }));
    const [own, source] = await Promise.all([load(d.works[0]), d.based.length ? load(d.based[0]) : null]);
    if (!el.isConnected) return;
    const main = source?.found ? source : own;
    if (!main.found) {
      el.innerHTML = `<h3>Original und andere Fassungen</h3><p class="muted">${main.error ? 'MusicBrainz antwortet gerade nicht. Bitte später noch einmal öffnen.' : 'Dazu ist nichts bekannt.'}</p>`;
      return;
    }
    const o = main.original;
    const year = (e) => (e.date || '').slice(0, 4);
    const me = plain(t.artist);
    const byMe = o && (me === plain(o.artist) || me.startsWith(plain(o.artist) + ' '));
    const line = !o ? 'Von wem das Original ist, ist nicht bekannt.'
      : source?.found ? `Beruht auf „${esc(o.title)}“ von <b>${esc(o.artist)}</b>${year(o) ? ` (${year(o)})` : ''}.`
        : byMe ? `Das Original ist von <b>${esc(o.artist)}</b> selbst${year(o) ? ` (${year(o)})` : ''}.`
          : `Das Original ist von <b>${esc(o.artist)}</b>${year(o) ? ` (${year(o)})` : ''}.`;
    const search = (e) => `#/suche?q=${encodeURIComponent(`${e.title} ${e.artist}`)}`;
    const others = [...(source?.found ? source.versions : []), ...(own.found ? own.versions : [])]
      .filter((e) => !(o && e.artist === o.artist && e.title === o.title) && plain(e.artist) !== me);
    const row = (e) => `<a class="cr-version" href="${search(e)}"><span class="y">${year(e) || '–'}</span><span>${esc(e.artist)}${plain(e.title) !== plain(t.title) ? ` <span class="muted">„${esc(e.title)}“</span>` : ''}</span></a>`;
    el.innerHTML = `<h3>Original und andere Fassungen</h3>
      <p>${line}${o && !byMe ? ` <a class="cr-find" href="${search(o)}">Suchen und anhören</a>` : ''}</p>
      ${others.length ? `<div class="cr-versions">${others.slice(0, 8).map(row).join('')}</div>${others.length > 8 ? `<button class="link" data-all>Alle ${nf.format(others.length)} weiteren Fassungen zeigen</button>` : ''}` : '<p class="muted">Weitere Fassungen sind nicht bekannt.</p>'}
      <p class="muted cr-src">Laut MusicBrainz, nach dem frühesten bekannten Erscheinungsdatum.${main.complete ? '' : ` Es gibt ${nf.format(main.recordings)} Aufnahmen, durchgesehen sind die ersten 1.000. Das Original kann deshalb älter sein.`}</p>`;
    const all = el.querySelector('[data-all]');
    if (all) all.onclick = () => { el.querySelector('.cr-versions').innerHTML = others.map(row).join(''); all.remove(); };
  }

  function songSheet(t) {
    const el = app.sheet(t.title, `<p class="muted" style="margin:0">${esc(t.artist)}</p><div data-song></div>`);
    el.querySelector('.sheet').classList.add('wide');
    songInto(el.querySelector('[data-song]'), t);
  }

  // ---------------------------------------------------------------- Album

  async function albumBox(a) {
    const first = document.getElementById('album-credits');
    if (!first) return;
    first.hidden = false;
    first.innerHTML = '<h3>Mitwirkende</h3><p class="muted" style="margin:0">Werden nachgeschlagen …</p>';
    const d = await remembered('album|' + a.id, () => api.albumCredits(a.id)).catch(() => ({ groups: [], error: 'Die Mitwirkenden ließen sich gerade nicht laden.' }));
    const el = document.getElementById('album-credits');
    if (!el || app.current().arg !== a.id) return;
    const wait = d.open ? `<p class="muted cr-src">${d.open === d.tracks ? 'Die Lieder dieses Albums' : songs(d.open)} werden noch einzeln im Hintergrund nachgeschlagen.</p>` : '';
    if (!d.groups.length) {
      el.innerHTML = `<h3>Mitwirkende</h3>${d.error ? `<p class="muted" style="margin:0">${esc(d.error)}</p>` : wait || '<p class="muted" style="margin:0">Zu diesem Album sind keine Mitwirkenden bekannt.</p>'}`;
      return;
    }
    const short = d.groups.map((g) => ({ ...g, people: g.people.slice(0, 4) }));
    const more = d.groups.some((g) => g.people.length > 4);
    el.innerHTML = `<h3>Mitwirkende</h3>${groupHtml(short, d.tracks)}
      ${more ? '<button class="link" data-more>Alle Mitwirkenden zeigen</button>' : ''}${wait}`;
    if (more) {
      el.querySelector('[data-more]').onclick = () => {
        const s = app.sheet(`Mitwirkende: ${a.title}`, groupHtml(d.groups, d.tracks));
        s.querySelector('.sheet').classList.add('wide');
      };
    }
  }

  // ---------------------------------------------------------------- Person

  async function viewPerson(r) {
    const [d] = await Promise.all([api.person(r.arg, r.params.get('id')), app.ready()]);
    if (app.current().key !== r.key) return;
    let group = '', limit = FIRST;
    const draw = () => {
      const list = d.tracks.filter((t) => !group || t.groups.includes(group));
      const ids = [...new Set(list.map((t) => t.album_id))];
      const albums = ids.map((id) => app.album(id)).filter(Boolean);
      const roles = [...new Set(list.flatMap((t) => t.roles))].slice(0, 6);
      content.innerHTML = `<div class="stack" style="gap:28px">
        <div class="stack" style="gap:10px"><span class="kicker">Mitwirkende</span><h1 class="page">${esc(d.name)}</h1>
          <span class="muted">${list.length ? `An ${songs(list.length)} auf ${nf.format(ids.length)} ${ids.length === 1 ? 'Album' : 'Alben'} in deiner Sammlung beteiligt${roles.length ? `: ${esc(roles.join(', '))}` : ''}` : 'In deiner Sammlung ist noch kein Lied mit dieser Person bekannt.'}</span>
          <div class="row" style="margin-top:4px">
            ${list.length ? '<button class="btn primary" data-play>Alles abspielen</button><button class="btn" data-shuffle>Zufällig</button>' : ''}
            <a class="btn" href="#/interpret/${encodeURIComponent(d.name)}">Als Interpret ansehen</a>
            ${d.mbid ? `<a class="btn" href="https://musicbrainz.org/artist/${encodeURIComponent(d.mbid)}" target="_blank" rel="noopener">MusicBrainz ↗</a>` : ''}
          </div></div>
        ${d.groups.length > 1 ? `<div class="chips"><span class="label">Rolle:</span>${[{ id: '', label: 'Alle', tracks: d.tracks.length }, ...d.groups].map((g) => `<button class="chip" data-group="${g.id}" aria-pressed="${group === g.id}">${esc(g.label)} <span class="chip-n">${nf.format(g.tracks)}</span></button>`).join('')}</div>` : ''}
        ${albums.length ? `<section class="stack" style="gap:14px"><h2 class="section">Alben</h2><div class="grid">${albums.map((a) => app.albumTile(a)).join('')}</div></section>` : ''}
        ${list.length ? `<section class="stack" style="gap:14px"><h2 class="section">Lieder</h2><div class="tracks">${list.slice(0, limit).map((t, i) => `<button class="track" data-i="${i}" data-id="${esc(t.id)}"><span class="n">${esc(t.year || '')}</span>
          <span class="tt">${esc(t.title)}<span class="ta">${app.artistLinks(t.artist)} · ${esc(t.album || '')}</span><span class="ta cr-roles">${esc(t.roles.join(', '))}</span></span>${app.menuBtn(t.id)}<span class="d">${fmtTime(t.duration)}</span></button>`).join('')}</div>
          ${list.length > limit ? `<button class="btn" data-rest style="align-self:flex-start">Alle ${songs(list.length)} zeigen</button>` : ''}</section>` : ''}
      </div>`;
      list.forEach(app.remember);
      const on = (sel, fn) => content.querySelectorAll(sel).forEach((b) => b.addEventListener('click', () => fn(b)));
      on('[data-group]', (b) => { group = b.dataset.group; limit = FIRST; draw(); });
      on('[data-rest]', () => { limit = Infinity; const top = content.scrollTop; draw(); content.scrollTop = top; });
      on('.track', (b) => player.playList(list, +b.dataset.i));
      on('[data-play]', () => { if (player.shuffle) player.toggleShuffle(); player.playList(list, 0); });
      on('[data-shuffle]', () => { if (!player.shuffle) player.toggleShuffle(); player.playList(list, Math.floor(Math.random() * list.length)); });
      app.markPlaying();
    };
    draw();
  }

  // ---------------------------------------------------------------- Übersicht

  async function viewPeople(r) {
    let group = store.get('peopleGroup', ''), q = '', timer = null, run = 0;
    const d = await api.people({ group });
    if (app.current().key !== r.key) return;
    content.innerHTML = `<div class="stack" style="gap:20px">
      <div class="stack" style="gap:6px"><h1 class="page">Mitwirkende</h1>
        <span class="muted">Wer Musik und Text geschrieben, gespielt, gesungen und produziert hat, sortiert nach Zahl der Lieder in deiner Sammlung.</span>
        <span class="muted cr-src">${d.looked_up >= d.total ? 'Alle Lieder sind nachgeschlagen.' : `Bisher sind ${nf.format(d.looked_up)} von ${songs(d.total)} bei MusicBrainz nachgeschlagen. BulldogBeats macht im Hintergrund weiter.`}</span></div>
      <label class="cr-search"><input type="search" placeholder="Name suchen" autocomplete="off" aria-label="Mitwirkende suchen"></label>
      <div class="chips"><span class="label">Rolle:</span>${[{ id: '', label: 'Alle' }, ...d.groups].map((g) => `<button class="chip" data-group="${g.id}" aria-pressed="${group === g.id}">${esc(g.label)}</button>`).join('')}</div>
      <div class="cr-list"></div></div>`;
    const list = content.querySelector('.cr-list');
    const draw = (x) => {
      list.innerHTML = x.people.filter((p) => p.name !== 'Traditionell').map((p) => `<a class="cr-row" href="${personHref(p)}"><b>${esc(p.name)}</b><span class="muted">${esc(p.groups.join(', '))}</span><span class="n">${songs(p.tracks)}</span></a>`).join('')
        || `<p class="muted">${q ? 'Niemand gefunden.' : 'Noch ist niemand bekannt.'}</p>`;
    };
    const load = async () => {
      const mine = ++run;
      const x = await api.people({ group, q }).catch(() => null);
      if (x && mine === run && list.isConnected) draw(x);
    };
    draw(d);
    content.querySelector('.cr-search input').addEventListener('input', (e) => { q = e.target.value.trim(); clearTimeout(timer); timer = setTimeout(load, 200); });
    content.querySelectorAll('[data-group]').forEach((b) => b.addEventListener('click', () => {
      group = b.dataset.group; store.set('peopleGroup', group);
      content.querySelectorAll('[data-group]').forEach((x) => x.setAttribute('aria-pressed', x === b));
      load();
    }));
  }

  // ---------------------------------------------------------------- Suche und Interpretenseite

  const find = (q) => api.people({ q, limit: 12 }).then((d) => d.people, () => []);
  const searchRow = (people) => (people.length ? `<section class="result-group"><h2 class="section" style="font-size:18px">Mitwirkende</h2>
    <div class="chips">${people.map((p) => `<a class="chip" href="${personHref(p)}">${esc(p.name)} <span class="chip-n">${nf.format(p.tracks)}</span></a>`).join('')}</div></section>` : '');

  /** Interpretenseite: Hinweis, wenn der Interpret auch bei Liedern anderer beteiligt war. */
  async function artistHint(el, name) {
    if (!el) return;
    const d = await api.person(name).catch(() => null);
    if (!d || !el.isConnected) return;
    const other = d.tracks.filter((t) => !plain(t.artist).includes(plain(name)));
    if (!other.length) return;
    el.innerHTML = `<a class="box more-link" href="${personHref({ name: d.name })}"><b>Auch bei anderen beteiligt</b><span class="muted">${esc(d.name)} hat an ${songs(other.length)} anderer Interpreten in deiner Sammlung mitgewirkt</span></a>`;
  }

  return { songInto, songSheet, albumBox, viewPerson, viewPeople, find, searchRow, artistHint };
}
