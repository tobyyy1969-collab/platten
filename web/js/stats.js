// Hörstatistik, „Lange nicht gehört“ und Jahresrückblick (Jürgen 21.12.2026).
// Gezählt wird in listen.js, zusammengefasst auf dem Server (backend/app/stats.py).
import { coverHtml, esc, fmtDuration } from './lib.js';

const TABS = [['uebersicht', 'Meistgespielt'], ['lange', 'Lange nicht gehört'], ['jahr', 'Jahresrückblick']];
const PERIODS = [['7', '7 Tage'], ['30', '30 Tage'], ['jahr', 'Dieses Jahr'], ['alles', 'Gesamt']];
const AGES = [['30', '1 Monat'], ['90', '3 Monate'], ['180', '6 Monate'], ['365', '1 Jahr']];
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const nf = new Intl.NumberFormat('de-DE');
const PLAY = '<svg viewBox="0 0 24 24" class="fill" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>';

const times = (n) => `${nf.format(n)}×`;
const songsN = (n) => `${nf.format(n)} ${n === 1 ? 'Lied' : 'Lieder'}`;
const dayLong = (key) => new Date(`${key}T12:00:00`).toLocaleDateString('de-DE', { day: 'numeric', month: 'long' });
const date = (ts) => new Date(ts * 1000).toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
const hours = (sec) => (sec < 3600 ? [nf.format(Math.round(sec / 60)), 'Minuten'] : [nf.format(Math.round(sec / 3600)), Math.round(sec / 3600) === 1 ? 'Stunde' : 'Stunden']);

function ago(ts) {
  const days = Math.floor((Date.now() / 1000 - ts) / 86400);
  if (days < 1) return 'heute';
  if (days < 45) return `vor ${days} ${days === 1 ? 'Tag' : 'Tagen'}`;
  const m = Math.round(days / 30.4);
  return m < 24 ? `vor ${m} Monaten` : `vor ${Math.floor(days / 365)} Jahren`;
}
function when(ts) {
  const d = new Date(ts * 1000), day = new Date(d).setHours(0, 0, 0, 0), today = new Date().setHours(0, 0, 0, 0);
  const t = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const diff = Math.round((today - day) / 864e5);
  return diff === 0 ? `heute, ${t}` : diff === 1 ? `gestern, ${t}` : `${d.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric' })}, ${t}`;
}

const barName = (key, unit, long) => {
  if (unit === 'year') return key;
  if (unit === 'month') { const m = MONTHS[+key.slice(5, 7) - 1]; return long ? `${m} ${key.slice(0, 4)}` : m.slice(0, 3); }
  return long ? dayLong(key) : `${+key.slice(8, 10)}.${+key.slice(5, 7)}.`;
};

/** Säulen für die Hördauer. Eine Farbe, Achse in Minuten oder Stunden, Wert beim Überfahren und als Tabelle. */
function columns(series, unit, title) {
  const max = Math.max(...series.map((s) => s.seconds), 0);
  const per = max >= 7200 ? 3600 : 60;
  const raw = Math.max(1, max / per), mag = 10 ** Math.floor(Math.log10(raw));
  const top = [1, 2, 4, 5, 10].map((x) => x * mag).find((x) => x >= raw);
  const every = series.length > 14 ? Math.ceil(series.length / 7) : 1;
  const tick = (v) => `${nf.format(v)} ${per === 3600 ? 'Std.' : 'Min.'}`;
  return `<section class="box st-chart"><h3>${esc(title)}</h3>
    <div class="st-plot"><div class="st-axis" aria-hidden="true"><span>${tick(top)}</span><span>${tick(top / 2)}</span><span>0</span></div>
      <div class="st-cols">${series.map((s, i) => `<div class="st-col" tabindex="0" role="img" aria-label="${esc(barName(s.key, unit, true))}: ${esc(fmtDuration(s.seconds))}" data-tip="${esc(barName(s.key, unit, true))}|${esc(fmtDuration(s.seconds))} · ${songsN(s.count)}">
        <span class="st-area"><i style="height:${s.seconds ? Math.max(1.5, (s.seconds / per / top) * 100).toFixed(1) : 0}%"></i></span>
        <span class="st-x" aria-hidden="true">${(series.length - 1 - i) % every === 0 ? esc(barName(s.key, unit)) : ''}</span></div>`).join('')}</div></div>
    <details class="st-table"><summary>Als Tabelle</summary><table>${series.filter((s) => s.count).map((s) => `<tr><th>${esc(barName(s.key, unit, true))}</th><td>${esc(fmtDuration(s.seconds))}</td><td>${songsN(s.count)}</td></tr>`).join('')}</table></details>
  </section>`;
}

/** Waagerechte Balken mit Anteil in Prozent. */
function shares(title, rows) {
  const total = rows.reduce((s, r) => s + r.seconds, 0), max = Math.max(...rows.map((r) => r.seconds));
  if (!total) return '';
  return `<section class="box st-shares"><h3>${esc(title)}</h3>${rows.map((r) => `<div class="st-share" data-tip="${esc(r.name)}|${esc(fmtDuration(r.seconds))}">
      <span>${esc(r.name)}</span><span class="st-track"><i style="width:${((r.seconds / max) * 100).toFixed(1)}%"></i></span><b>${Math.round((r.seconds / total) * 100)} %</b></div>`).join('')}</section>`;
}

/** Tooltip für alles mit data-tip (Maus und Tastatur). */
function bindTips(root) {
  const tip = document.createElement('div');
  tip.className = 'st-tip'; tip.hidden = true;
  root.append(tip);
  const show = (e) => {
    const el = e.target.closest?.('[data-tip]');
    if (!el) { tip.hidden = true; return; }
    const [a, b] = el.dataset.tip.split('|');
    tip.innerHTML = '<b></b><span></span>';
    tip.firstChild.textContent = b; tip.lastChild.textContent = a;
    tip.hidden = false;
    const r = (el.querySelector('i') || el).getBoundingClientRect(), w = tip.offsetWidth;
    tip.style.left = `${Math.min(innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
    tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 8)}px`;
  };
  root.addEventListener('pointerover', show);
  root.addEventListener('focusin', show);
  root.addEventListener('pointerleave', () => { tip.hidden = true; });
}

/** d: Bausteine aus app.js (content, player, lib, keyOf, albumTile, artistCircle, artistLinks, menuBtn, remember, isCurrent, markPlaying, loadLibrary). */
export function createStats(d) {
  const { content } = d;
  const $$ = (s) => [...content.querySelectorAll(s)];

  /** Das Album, wie es jetzt in der Sammlung steht (auch nach Umbenennen), sonst null. */
  const inLib = (a) => (a.title ? d.lib.byId.get(a.id) || d.lib.byKey.get(d.keyOf(a)) || null : null);
  const show = (a) => inLib(a) || a;
  const hrefOf = (a) => {
    const own = inLib(a);
    if (own || String(a.id).startsWith('sp:')) return `#/album/${encodeURIComponent((own || a).id)}`;
    return `#/suche?q=${encodeURIComponent(a.title || a.artist)}`;
  };
  const tile = (a, sub) => {
    const own = inLib(a);
    return own ? d.albumTile(own, sub) : `<a class="tile" href="${hrefOf(a)}">${coverHtml(a, 300)}<span class="t1">${esc(a.title)}</span><span class="t2">${esc(sub)}</span></a>`;
  };
  const artistTile = (x, sub) => `<a class="tile artist-tile" href="#/interpret/${encodeURIComponent(x.name)}">${d.artistCircle(x.name, show(x.album))}
    <span class="t1">${esc(x.name)}</span><span class="t2">${esc(sub)}</span></a>`;

  const songRow = (s, i, right, group) => `<button class="track st-song" data-song="${group}:${i}" ${s.track ? `data-id="${esc(s.track.id)}"` : 'disabled title="Dieses Lied ist nicht mehr in der Sammlung"'}>
    <span class="n">${group === 'recent' ? '' : i + 1}</span><span class="st-cov">${coverHtml(show(s.album), 120)}</span>
    <span class="tt">${esc(s.title)}<span class="ta">${d.artistLinks(s.artist)}</span></span>${s.track ? d.menuBtn(s.track.id) : '<span></span>'}<span class="d">${right}</span></button>`;

  /** Klick auf ein Lied spielt die Liste ab dort. */
  function bindSongs(groups) {
    for (const g of Object.values(groups)) g.forEach((s) => { if (s.track) d.remember(s.track); });
    const play = (list, i = 0) => {
      const ok = list.filter((s) => s.track);
      if (!ok.length) return;
      if (d.player.shuffle && !i) d.player.toggleShuffle();
      d.player.playList(ok.map((s) => s.track), Math.max(0, ok.indexOf(list[i])));
    };
    content.addEventListener('click', songClick);
    function songClick(e) {
      const b = e.target.closest('[data-song], [data-play-songs]');
      if (!b || !content.contains(b)) return;
      if (b.dataset.playSongs) return play(groups[b.dataset.playSongs]);
      const [g, i] = b.dataset.song.split(':');
      play(groups[g], +i);
    }
    unbind = () => content.removeEventListener('click', songClick);
    d.markPlaying();
  }
  let unbind = () => {};

  const head = (tab) => `<h1 class="page">Hörstatistik</h1>
    <div class="seg st-tabs" role="group" aria-label="Bereich">${TABS.map(([k, l]) => `<button data-st="#/statistik?tab=${k}" aria-pressed="${k === tab}">${l}</button>`).join('')}</div>`;
  const chips = (label, items, cur, url) => `<div class="chips"><span class="label">${label}</span>${items.map(([k, l]) => `<button class="chip" data-st="${url(k)}" aria-pressed="${String(k) === String(cur)}">${l}</button>`).join('')}</div>`;
  const since = (ts) => `<p class="muted st-since">Gezählt wird seit dem ${date(ts)}. Ein Lied zählt, sobald du 30 Sekunden davon gehört hast. Gezählt wird, was du in BulldogBeats abspielst, nicht was in der Spotify-App oder in Roon läuft.</p>`;
  const paint = (html) => {
    content.innerHTML = `<div class="st-page">${html}</div>`;
    $$('[data-st]').forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.st; }));
    bindTips(content.firstElementChild);
  };
  const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`Die Hörstatistik ist gerade nicht erreichbar (${r.status}).`); return r.json(); };

  // ---------------------------------------------------------------- Meistgespielt
  async function overview(r) {
    const z = PERIODS.some(([k]) => k === r.params.get('z')) ? r.params.get('z') : '30';
    const s = await get(`/api/stats?zeitraum=${z}`);
    if (!d.isCurrent(r.key)) return;
    const top = `${head('uebersicht')}${chips('Zeitraum:', PERIODS, z, (k) => `#/statistik?z=${k}`)}`;
    const S = s.summary;
    if (!S.count) { paint(`${top}<div class="empty"><strong>In diesem Zeitraum ist noch nichts gezählt.</strong><br>Spiel ein Album ab, dann füllt sich die Statistik von selbst.</div>${since(s.since)}`); return; }
    const kpi = (v, l) => `<div class="box st-kpi"><span class="muted">${l}</span><b>${v}</b></div>`;
    const more = s.songs.length > 10;
    paint(`${top}
      <div class="st-kpis">${kpi(esc(fmtDuration(S.seconds)), 'Hördauer')}${kpi(nf.format(S.count), 'Lieder gespielt')}${kpi(nf.format(S.songs), 'Verschiedene Lieder')}${kpi(nf.format(S.artists), 'Interpreten')}</div>
      <div class="st-two">${columns(s.series, s.unit, `Hördauer je ${{ day: 'Tag', month: 'Monat', year: 'Jahr' }[s.unit]}`)}${shares('Quellen', S.sources)}</div>
      <section class="stack st-sec"><div class="row st-headrow"><h2 class="section">Meistgespielte Lieder</h2><button class="btn" data-play-songs="songs">${PLAY}Alle abspielen</button></div>
        <div class="tracks st-list${more ? ' st-short' : ''}">${s.songs.map((x, i) => songRow(x, i, times(x.count), 'songs')).join('')}</div>
        ${more ? `<button class="btn st-more" data-more>Alle ${s.songs.length} zeigen</button>` : ''}</section>
      ${s.albums.length ? `<section class="stack st-sec"><h2 class="section">Meistgespielte Alben</h2><div class="grid">${s.albums.slice(0, 12).map((a) => tile(a, `${fmtDuration(a.seconds)} · ${a.artist}`)).join('')}</div></section>` : ''}
      <section class="stack st-sec"><h2 class="section">Meistgehörte Interpreten</h2><div class="grid">${s.artists.slice(0, 12).map((a) => artistTile(a, fmtDuration(a.seconds))).join('')}</div></section>
      <section class="stack st-sec"><h2 class="section">Zuletzt gehört</h2><div class="tracks st-list">${s.recent.map((x, i) => songRow(x, i, esc(when(x.started)), 'recent')).join('')}</div></section>
      ${since(s.since)}`);
    content.querySelector('[data-more]')?.addEventListener('click', (e) => { content.querySelector('.st-short')?.classList.remove('st-short'); e.currentTarget.remove(); });
    bindSongs({ songs: s.songs, recent: s.recent });
  }

  // ---------------------------------------------------------------- Lange nicht gehört
  const shuffled = (xs) => { const a = xs.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  async function forgotten(r) {
    const age = AGES.some(([k]) => k === r.params.get('seit')) ? r.params.get('seit') : '90';
    const [s] = await Promise.all([get('/api/stats/albums'), d.lib.version ? null : d.loadLibrary()]);
    if (!d.isCurrent(r.key)) return;
    const heard = new Map();
    for (const a of s.albums) { const own = inLib(a); if (own) heard.set(own.id, Math.max(heard.get(own.id) || 0, a.last)); }
    const limit = Date.now() / 1000 - age * 86400;
    const old = s.albums.filter((a) => a.last < limit && !(inLib(a) && heard.get(inLib(a).id) >= limit)).sort((a, b) => a.last - b.last);
    const never = d.lib.albums.filter((a) => a.kind !== 'single' && !heard.has(a.id));
    const label = AGES.find(([k]) => k === age)[1];
    const size = 12;
    paint(`${head('lange')}
      <section class="stack st-sec">${chips('Nicht gehört seit:', AGES, age, (k) => `#/statistik?tab=lange&seit=${k}`)}
        ${old.length ? `<div class="grid">${old.slice(0, 60).map((a) => tile(a, `zuletzt ${ago(a.last)}`)).join('')}</div>`
    : `<div class="empty">${limit < s.since ? `<strong>Dafür ist es noch zu früh.</strong><br>Gezählt wird erst seit dem ${date(s.since)}. Alben, die du danach gehört und dann ${label} lang liegen gelassen hast, tauchen hier von selbst auf.` : `<strong>Nichts vergessen.</strong><br>Alles Gehörte lief in dieser Zeit mindestens einmal.`}</div>`}</section>
      <section class="stack st-sec"><div class="row st-headrow"><h2 class="section">Noch nie gehört</h2>${never.length > size ? '<button class="btn" data-again>Andere zeigen</button>' : ''}</div>
        <p class="muted st-note">${nf.format(never.length)} von ${nf.format(d.lib.albums.filter((a) => a.kind !== 'single').length)} Alben liefen seit dem ${date(s.since)} noch nicht${never.length > size ? `. Hier sind ${size} zufällige davon` : ''}.</p>
        <div class="grid" data-never></div></section>`);
    const draw = () => { content.querySelector('[data-never]').innerHTML = shuffled(never).slice(0, size).map((a) => tile(a, a.artist)).join(''); };
    draw();
    content.querySelector('[data-again]')?.addEventListener('click', draw);
  }

  // ---------------------------------------------------------------- Jahresrückblick
  async function review(r) {
    const year = +r.params.get('jahr') || new Date().getFullYear();
    const s = await get(`/api/stats/jahr/${year}`);
    if (!d.isCurrent(r.key)) return;
    const top = `${head('jahr')}${s.years.length > 1 ? chips('Jahr:', s.years.slice().reverse().map((y) => [y, y]), year, (y) => `#/statistik?tab=jahr&jahr=${y}`) : ''}`;
    if (!s.summary.count) { paint(`${top}<div class="empty"><strong>Für ${year} ist noch nichts gezählt.</strong><br>Sobald du Musik hörst, wächst hier dein Rückblick.</div>${since(s.since)}`); return; }
    const S = s.summary, [n, unit] = hours(S.seconds);
    const song = s.songs[0], album = s.albums[0], artist = s.artists[0];
    const partial = new Date(s.since * 1000).getFullYear() === year ? ` · gezählt seit ${new Date(s.since * 1000).toLocaleDateString('de-DE', { day: 'numeric', month: 'long' })}` : '';
    const card = (kicker, cover, title, sub, attrs, tag = 'a') => `<${tag} class="st-winner" ${attrs}>${cover}<span class="kicker">${kicker}</span><b>${esc(title)}</b><span class="muted">${esc(sub)}</span></${tag}>`;
    const maxDay = s.weekdays.reduce((a, b) => (b.seconds > a.seconds ? b : a));
    const facts = [
      ['Dein längster Musiktag', dayLong(s.best_day.day), fmtDuration(s.best_day.seconds)],
      ['Dein Musik-Wochentag', maxDay.name, `${fmtDuration(maxDay.seconds)} im Jahr`],
      s.repeat && ['Dauerschleife', `${s.repeat.title}`, `${times(s.repeat.count)} am ${dayLong(s.repeat.day)}`],
      ['Dein erstes Lied', s.first.title, `${s.first.artist}, ${date(s.first.started).replace(` ${year}`, '')}`],
    ].filter(Boolean);
    paint(`${top}
      <section class="st-hero"><span class="kicker">${s.running ? 'Zwischenstand' : 'Dein Musikjahr'} ${year}${partial}</span>
        <p class="st-big"><b>${n}</b> ${unit} Musik</p>
        <p>${songsN(S.songs)} von ${nf.format(S.artists)} Interpreten, an ${nf.format(s.days)} ${s.days === 1 ? 'Tag' : 'Tagen'}.</p></section>
      <div class="st-winners">
        ${card('Lied des Jahres', coverHtml(show(song.album), 600), song.title, `${song.artist} · ${times(song.count)}`, song.track ? 'data-song="songs:0"' : 'disabled', 'button')}
        ${album ? card('Album des Jahres', coverHtml(show(album), 600), album.title, `${album.artist} · ${fmtDuration(album.seconds)}`, `href="${hrefOf(album)}"`) : ''}
        ${card('Interpret des Jahres', `<div class="artist-tile">${d.artistCircle(artist.name, show(artist.album))}</div>`, artist.name, `${fmtDuration(artist.seconds)} · ${songsN(artist.songs)}`, `href="#/interpret/${encodeURIComponent(artist.name)}"`)}
      </div>
      <section class="stack st-sec"><div class="row st-headrow"><h2 class="section">Deine Lieder ${year}</h2><button class="btn primary" data-play-songs="songs">${PLAY}Rückblick abspielen</button></div>
        <div class="tracks st-list">${s.songs.map((x, i) => songRow(x, i, times(x.count), 'songs')).join('')}</div></section>
      ${s.albums.length > 1 ? `<section class="stack st-sec"><h2 class="section">Deine Alben</h2><div class="grid">${s.albums.map((a, i) => tile(a, `${i + 1}. · ${fmtDuration(a.seconds)} · ${a.artist}`)).join('')}</div></section>` : ''}
      ${s.artists.length > 1 ? `<section class="stack st-sec"><h2 class="section">Deine Interpreten</h2><div class="grid">${s.artists.map((a, i) => artistTile(a, `${i + 1}. · ${fmtDuration(a.seconds)}`)).join('')}</div></section>` : ''}
      ${s.new_artists.length ? `<section class="stack st-sec"><h2 class="section">Neu entdeckt</h2><div class="grid">${s.new_artists.map((a) => artistTile(a, fmtDuration(a.seconds))).join('')}</div></section>` : ''}
      <div class="st-facts">${facts.map(([k, v, x]) => `<div class="box"><span class="kicker">${k}</span><b>${esc(v)}</b><span class="muted">${esc(x)}</span></div>`).join('')}</div>
      ${columns(s.series, 'month', `Hördauer je Monat ${year}`)}
      <div class="st-grid3">${shares('Musik aus den', s.decades.map((x) => ({ ...x, name: `${x.name}ern` })))}${shares('Tageszeit', s.parts)}${s.genres.length > 1 ? shares('Genres (eigene Dateien)', s.genres) : ''}${shares('Quellen', S.sources)}</div>
      ${since(s.since)}`);
    bindSongs({ songs: s.songs });
  }

  return async (r) => {
    unbind(); unbind = () => {};
    const tab = r.params.get('tab') || 'uebersicht';
    if (!content.querySelector('.st-page')) content.innerHTML = '<div class="st-page"><h1 class="page">Hörstatistik</h1><p class="muted">Wird zusammengestellt …</p></div>';
    if (!d.lib.version) await d.loadLibrary();
    await ({ lange: forgotten, jahr: review }[tab] || overview)(r);
  };
}
