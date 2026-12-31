// Seite „Verbindungen“: wie gut Spotify, MusicBrainz & Co. gerade antworten (Jürgen 31.12.2026). Zahlen: backend/app/verbindungen.py
import { esc, sendReports } from './lib.js';

const nf = new Intl.NumberFormat('de-DE');
const AREA = { player: 'Abspielen', search: 'Suche', artists: 'Interpreten', albums: 'Alben', playlists: 'Playlists', tracks: 'Titel', me: 'Bibliothek', all: 'Alle Bereiche' };
const LIGHT = { gruen: '●', gelb: '▲', rot: '■', grau: '○' }; // Form zusätzlich zur Farbe
const clock = (t) => {
  const d = new Date(t * 1000), time = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `${time} Uhr` : `${d.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric' })} ${time} Uhr`;
};
const span = (s) => { const m = Math.round(s / 60); return s < 90 ? `${Math.max(1, Math.round(s))} Sekunden` : m < 90 ? `${m} Minuten` : `${nf.format(Math.round(s / 360) / 10)} Stunden`; };
const ms = (v) => (v < 1000 ? `${nf.format(v)} ms` : `${(v / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })} s`);
const gb = (b) => `${nf.format(Math.round(b / 1e9))} GB`;
const n = (v, one, many) => `${nf.format(v)} ${v === 1 ? one : many}`;
const copyBox = (c) => {
  const pct = c.running && c.total ? ` (${Math.floor((100 * c.done) / c.total)} %)` : '';
  const day = (t) => new Date(t * 1000).toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
  const stand = /^\d{8}/.test(c.folder || '') ? day(Date.parse(`${c.folder.slice(0, 4)}-${c.folder.slice(4, 6)}-${c.folder.slice(6, 8)}T12:00:00`) / 1000) : '';
  return `<section class="box"><span class="kicker">Eigene MusicBrainz-Kopie</span>
    <b>${c.running ? `${esc(c.phase || 'Läuft')}${pct}` : c.ready ? 'Aktiv' : 'Noch nicht geladen'}</b>
    ${c.ready && c.groups ? `<span class="muted">${nf.format(c.artists)} Interpreten, ${nf.format(c.groups)} Alben${c.full && c.recordings ? ` und ${nf.format(c.recordings)} Aufnahmen` : ''}${stand ? `, Stand ${stand}` : ''}</span>` : ''}
    ${c.error && !c.running ? `<span class="bk-warn">Letzter Versuch ging nicht: ${esc(c.error)}</span>` : ''}
    <span class="muted">${c.ready && !c.full ? 'Bisher stehen darin nur Interpreten und Alben. Lieder, Mitwirkende, Label und Ausgaben kommen mit dem nächsten Laden dazu.' : 'Interpreten, Alben, Label, Ausgaben, Lieder und Mitwirkende kommen damit sofort vom eigenen Server. Nur was dort fehlt, wird im Internet gesucht.'} Sie erneuert sich alle vier Wochen.</span>
    ${c.running ? '' : `<button class="btn" data-copy style="align-self:flex-start">${c.ready ? 'Jetzt erneuern (etwa 28 GB)' : 'Jetzt laden (etwa 28 GB)'}</button>`}</section>`;
};
const why = (s) => (s === 0 ? 'keine Antwort' : s === 429 ? 'zu viele Anfragen (429)' : s === 503 ? 'überlastet (503)' : `Fehler ${s}`);

function card(s) {
  const lock = s.locks.map((l) => `<b class="bk-warn">${esc(AREA[l.area] || l.area)}: noch ${span(l.left)} gesperrt</b>`).join('');
  return `<section class="box"><span class="kicker">${esc(s.name)}</span>
    <b class="vb-light ${s.light}"><span aria-hidden="true">${LIGHT[s.light]}</span> ${esc(s.text)}</b>${lock}
    ${s.count ? `<span class="muted">${s.ms != null ? `Antwortet in etwa ${ms(s.ms)}, ` : ''}${s.ok} % von ${n(s.count, 'Anfrage', 'Anfragen')} geglückt (24 Stunden)</span>` : ''}
    ${s.last_error ? `<span class="muted">Letzter Fehler: ${clock(s.last_error.at)}, ${why(s.last_error.status)}</span>` : ''}</section>`;
}

const bars = (rows, label) => {
  const max = Math.max(...rows.map((r) => r[1]), 1);
  return rows.map(([k, v]) => `<div class="vb-bar"><span>${esc(label(k))}</span><i><u style="width:${(100 * v) / max}%"></u></i><b>${nf.format(v)}</b></div>`).join('');
};

function page(d) {
  const sp = d.services.find((s) => s.id === 'spotify');
  const re = d.refetch, pre = d.prefetch, sv = d.server;
  const preload = pre.running ? `Vorladen läuft: ${nf.format(pre.done)} von ${nf.format(pre.total)}`
    : pre.last_pass ? `Zuletzt vorgeladen: ${clock(pre.last_pass)}` : 'Das Vorladen beginnt kurz nach dem Start des Servers';
  const missing = re.running ? `Alben werden neu geholt: ${nf.format(re.done)} von ${nf.format(re.total)}`
    : d.incomplete ? `Bei ${n(d.incomplete, 'Album fehlen', 'Alben fehlen')} noch Label oder Ausgaben` : 'Alle gefundenen Alben sind vollständig';
  const eta = re.running && re.done > 2 ? span(((d.now - re.since) / re.done) * (re.total - re.done)) : '';
  const disk = (x, name) => (x ? `<span${x.free / x.total < 0.05 ? ' class="bk-warn"' : ''}>${name}: ${gb(x.free)} von ${gb(x.total)} frei</span>` : '');
  return `<h1 class="page">Verbindungen</h1>
    <div class="bk-grid vb-grid" style="margin-top:14px">${d.services.map(card).join('')}</div>
    <h2 class="sec" style="margin-top:30px">Spotify-Anfragen</h2>
    <div class="bk-grid">
      <section class="box"><span class="kicker">Anzahl</span>
        <div class="vb-nums"><span><b>${nf.format(sp.s30)}</b>letzte 30 Sekunden</span><span><b>${nf.format(sp.hour)}</b>letzte Stunde</span><span><b>${nf.format(sp.today)}</b>heute</span></div>
        <span class="muted">Spotify verrät seine Grenzen nicht.</span></section>
      <section class="box"><span class="kicker">Heute nach Bereich</span>${sp.areas.length ? bars(sp.areas, (k) => AREA[k] || k) : '<span class="muted">Noch keine Anfragen</span>'}</section>
      <section class="box"><span class="kicker">Heute nach Gerät</span>${sp.devices.length ? bars(sp.devices, (k) => k) : '<span class="muted">Noch keine Anfragen</span>'}</section>
      <section class="box"><span class="kicker">Auf dem Server gemerkt</span>
        <b>${n(d.remembered.artists, 'Interpret', 'Interpreten')}, ${n(d.remembered.albums, 'Album', 'Alben')}</b><span class="muted">Diese Seiten öffnen ohne neue Anfrage bei Spotify.</span></section>
      <section class="box"><span class="kicker">Letzte Sperren (7 Tage)</span>
        ${sp.blocked.length ? sp.blocked.map((b) => `<span>${clock(b.at)} · ${esc(AREA[b.area] || b.area)} · ${span(b.wait)}</span>`).join('') : '<span class="muted">Keine</span>'}</section>
    </div>
    <h2 class="sec" style="margin-top:30px">MusicBrainz und Server</h2>
    <div class="bk-grid">
      ${copyBox(d.copy)}
      <section class="box"><span class="kicker">Albumangaben</span><b>${missing}</b>${eta ? `<span class="muted">Dauert noch etwa ${eta}. Du kannst die Seite verlassen.</span>` : ''}
        ${!re.running && re.total ? `<span class="muted">Zuletzt neu geholt: ${nf.format(re.done - re.failed)} von ${nf.format(re.total)}</span>` : ''}
        <span class="muted">${preload}</span>
        ${d.incomplete || re.running ? `<button class="btn" data-refetch style="align-self:flex-start" ${re.running ? 'disabled' : ''}>${re.running ? 'Läuft …' : 'Unvollständige Alben neu holen'}</button>` : ''}</section>
      <section class="box"><span class="kicker">Server</span>
        ${sv.load == null ? '' : `<span>Auslastung: ${nf.format(Math.round((100 * sv.load) / (sv.cpus || 1)))} %</span>`}${disk(sv.data, 'Systemplatte')}${disk(sv.music, 'Musikplatte')}</section>
    </div>`;
}

/** d: { content, toast, isCurrent } aus app.js */
export function createConnections({ content, toast, isCurrent }) {
  let timer = 0;
  const get = async () => {
    const r = await fetch('/api/verbindungen');
    if (!r.ok) throw new Error('Der Server antwortet gerade nicht.');
    return r.json();
  };
  return async function view(r) {
    clearTimeout(timer);
    let shown = '';
    const draw = (d) => {
      const html = page(d);
      if (html === shown) return;
      shown = html;
      content.innerHTML = html;
      for (const [sel, url] of [['[data-refetch]', 'alben'], ['[data-copy]', 'kopie']]) {
        const b = content.querySelector(sel);
        if (b) b.onclick = async () => {
        b.disabled = true;
        const res = await fetch(`/api/verbindungen/${url}`, { method: 'POST' }).catch(() => null);
        if (!res?.ok) toast('Das ließ sich gerade nicht starten.');
        tick();
        };
      }
    };
    const tick = async () => {
      clearTimeout(timer);
      if (!isCurrent(r.key)) return;
      if (!document.hidden) {
        await sendReports();
        const d = await get().catch(() => null); // Server kurz weg: letzten Stand stehen lassen
        if (!isCurrent(r.key)) return;
        if (d) draw(d);
      }
      clearTimeout(timer);
      timer = setTimeout(tick, 5000);
    };
    await sendReports();
    const d = await get();
    if (!isCurrent(r.key)) return;
    draw(d);
    timer = setTimeout(tick, 5000);
  };
}
