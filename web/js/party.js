// Partymodus (Jürgen 29.12.2026): Cover, Titel und Liedtext groß im Vollbild.
// Liegt als eigene Ebene über der App. Kann der Browser (oder die Mac-App) echtes Vollbild, wird es
// eingeschaltet; sonst füllt der Partymodus das Fenster bzw. am iPhone den Bildschirm.
import { colorsFor, coverColor, coverHtml, coverSrc, esc, fmtTime, hexRgb } from './lib.js';

const icon = (d, fill) => `<svg viewBox="0 0 24 24"${fill ? ' class="fill"' : ''} aria-hidden="true"><path d="${d}"/></svg>`;
const PLAY = icon('M7 4.5v15l13-7.5z', true);
const PAUSE = icon('M6 4h4v16H6zM14 4h4v16h-4z', true);
const FULL = icon('M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5');
const WINDOW = icon('M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5');
const BARS = 56;
const HIDE_AFTER = 3000; // Knöpfe und Mauszeiger verschwinden nach 3 Sekunden Ruhe

const root = document.documentElement;
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
const fsPossible = () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const fsEnter = () => Promise.resolve((root.requestFullscreen || root.webkitRequestFullscreen).call(root));
const fsLeave = () => Promise.resolve((document.exitFullscreen || document.webkitExitFullscreen).call(document)).catch(() => {});

/**
 * lyrics(t) liefert { lines: [{ t, text, de }], synced } oder null; `showDe`/`setDe` schalten die Übersetzung.
 */
export function createParty({ player, albumFor, lyrics, showDe, setDe, toast }) {
  let el = null, back = null;
  let song = '';            // Titel, der gerade gezeigt wird
  let text = null;          // Liedtext dazu
  let at = -2;              // hervorgehobene Zeile
  let raf = 0, hideTimer = 0, wake = null;
  let ownFs = false;        // Vollbild vom Partymodus selbst eingeschaltet
  let stamp = 0;            // wann der Player zuletzt eine Zeit gemeldet hat
  let ph = 0, beatAvg = 0, seeking = false;
  const buf = new Uint8Array(128);
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const q = (s) => el.querySelector(s);

  function open() {
    if (el) return;
    if (!player.current) { toast('Starte zuerst ein Lied, dann geht der Partymodus los.'); return; }
    back = document.activeElement;
    el = document.createElement('div');
    el.className = 'party';
    el.id = 'party';
    el.tabIndex = -1;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'Partymodus');
    el.innerHTML = `<div class="party-bg" aria-hidden="true"></div>
      <div class="party-eq" aria-hidden="true">${'<i></i>'.repeat(BARS)}</div>
      <div class="party-top party-ctl">
        <button class="party-btn text" data-p="de" title="Deutsche Übersetzung ein oder aus">Übersetzung</button>
        ${fsPossible() ? '<button class="party-btn" data-p="fs"></button>' : ''}
        <button class="party-btn" data-p="close" aria-label="Partymodus beenden" title="Beenden (Esc)">${icon('M6 6l12 12M18 6L6 18')}</button>
      </div>
      <div class="party-main">
        <div class="party-song"><div class="party-cover"></div>
          <div class="party-names"><div class="party-title"></div><div class="party-artist"></div><div class="party-album"></div></div></div>
        <div class="party-lyrics" hidden><div class="party-roll"></div></div>
      </div>
      <div class="party-foot">
        <div class="party-next"></div>
        <div class="party-buttons party-ctl">
          <button class="party-btn" data-p="prev" aria-label="Vorheriger Titel">${icon('M6 5h2v14H6zM20 5v14L9 12z', true)}</button>
          <button class="party-btn play" data-p="play"></button>
          <button class="party-btn" data-p="next" aria-label="Nächster Titel">${icon('M16 5h2v14h-2zM4 5v14l11-7z', true)}</button>
        </div>
        <div class="party-time"><span data-cur>0:00</span><input type="range" min="0" max="1000" value="0" aria-label="Position im Titel"><span data-dur>0:00</span></div>
      </div>`;
    document.body.append(el);
    document.querySelector('.app').inert = true; // dahinter nichts anklickbar oder vorlesbar
    el.addEventListener('click', onClick);
    el.addEventListener('pointermove', wakeControls);
    el.addEventListener('pointerdown', wakeControls);
    const seek = q('input');
    seek.addEventListener('input', () => { seeking = true; seek.style.setProperty('--p', `${seek.value / 10}%`); wakeControls(); });
    seek.addEventListener('change', () => { player.seekFraction(seek.value / 1000); seeking = false; });
    el.focus({ preventScroll: true });
    player.wantViz(true); // Equalizer nach der echten Musik (nur FLAC/MP3)
    song = '';
    stamp = performance.now();
    onTrack(); onState(); onTime(); fsButton(); wakeControls(); keepAwake();
    raf = requestAnimationFrame(step);
    if (fsPossible()) {
      if (!fsElement()) fullscreen(true);
    } else if (matchMedia('(hover: hover)').matches && innerHeight < screen.height - 40) {
      toast('Für den ganzen Bildschirm: den grünen Knopf oben links am Fenster anklicken.');
    }
  }

  function close() {
    if (!el) return;
    const leave = ownFs && fsElement();
    ownFs = false;
    cancelAnimationFrame(raf);
    clearTimeout(hideTimer);
    el.remove();
    el = null; text = null; song = ''; seeking = false;
    document.querySelector('.app').inert = false;
    wake?.release().catch(() => {});
    wake = null;
    if (leave) fsLeave();
    back?.focus?.({ preventScroll: true });
  }

  function fullscreen(on) {
    if (!on) { ownFs = false; fsLeave(); return; }
    ownFs = true;
    fsEnter().catch(() => { ownFs = false; }); // abgelehnt: dann eben im Fenster
  }

  function fsButton() {
    const b = el && q('[data-p="fs"]');
    if (!b) return;
    const on = !!fsElement();
    b.innerHTML = on ? WINDOW : FULL;
    b.title = on ? 'Im Fenster zeigen (F)' : 'Vollbild (F)';
    b.setAttribute('aria-label', on ? 'Im Fenster zeigen' : 'Vollbild');
  }

  /** Bildschirm nicht dunkel werden lassen, solange der Partymodus läuft (wo der Browser das kann). */
  async function keepAwake() {
    if (!el || document.hidden || !navigator.wakeLock) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (el) { wake?.release().catch(() => {}); wake = lock; } else lock.release().catch(() => {});
    } catch { /* z. B. Stromsparmodus */ }
  }

  function wakeControls() {
    if (!el) return;
    el.classList.remove('quiet');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => el?.classList.add('quiet'), HIDE_AFTER);
  }

  function onClick(e) {
    const what = e.target.closest('[data-p]')?.dataset.p;
    const line = e.target.closest('[data-t]');
    if (what === 'close') close();
    else if (what === 'fs') fullscreen(!fsElement());
    else if (what === 'play') player.toggle();
    else if (what === 'next') player.next();
    else if (what === 'prev') player.prev();
    else if (what === 'de') { setDe(!showDe()); loadText(player.current); }
    else if (line) player.seekTo(+line.dataset.t);
  }

  // ------------------------------------------------------------ Lied

  function onTrack() {
    if (!el) return;
    onQueue();
    const t = player.current;
    if (!t || String(t.id) === song) return;
    song = String(t.id);
    const al = albumFor(t), src = coverSrc(al, 300);
    q('.party-cover').innerHTML = coverHtml(al, 1200);
    q('.party-bg').innerHTML = src ? `<img src="${esc(src)}" alt="" onerror="this.remove()">` : '';
    q('.party-title').textContent = t.title;
    q('.party-title').classList.toggle('long', t.title.length > 34);
    q('.party-artist').textContent = t.artist || '';
    q('.party-album').textContent = [t.album, t.year].filter(Boolean).join(' · ');
    const s = q('.party-song');
    s.classList.remove('in'); void s.offsetWidth; s.classList.add('in');
    coverColor(src).then((rgb) => {
      if (!el || String(player.current?.id) !== String(t.id)) return;
      rgb = rgb || hexRgb(colorsFor(al.id || al.title)[0]);
      // Farbe für Übersetzung und Equalizer stark aufhellen, damit sie auf dunklem Grund lesbar bleibt
      const k = 255 / Math.max(...rgb, 1);
      el.style.setProperty('--party-c', `rgb(${rgb.join(', ')})`);
      el.style.setProperty('--party-glow', `rgb(${rgb.map((v) => Math.round(v * k * 0.5 + 255 * 0.5)).join(', ')})`);
    });
    showText(null);
    loadText(t);
  }

  async function loadText(t) {
    deButton();
    const d = t && await lyrics(t, (early) => { if (el && String(player.current?.id) === String(t.id)) showText(early); }).catch(() => null);
    if (el && t && String(player.current?.id) === String(t.id)) showText(d);
  }

  function deButton() { q('[data-p="de"]').setAttribute('aria-pressed', String(showDe())); }

  function showText(d) {
    text = d?.lines?.length ? d : null;
    at = -2;
    el.classList.toggle('has-text', !!text);
    const box = q('.party-lyrics'), roll = q('.party-roll');
    box.hidden = !text;
    box.classList.toggle('plain', !!text && !text.synced);
    roll.style.transform = '';
    roll.innerHTML = !text ? '' : text.lines.map((l) => (l.text
      ? `<div class="pl"${l.t != null ? ` data-t="${l.t}"` : ''}>${esc(l.text)}${l.de && l.de !== l.text ? `<span>${esc(l.de)}</span>` : ''}</div>`
      : '<div class="pl-gap"></div>')).join('');
    roll.classList.add('jump'); // neuer Text: ohne Fahrt an die richtige Stelle
    follow();
    void roll.offsetWidth;
    roll.classList.remove('jump');
  }

  /** Zwischen zwei Meldungen des Players weiterzählen (Spotify meldet nur jede Sekunde). */
  function now() {
    const { pos, dur } = player.time();
    const ahead = player.playing ? Math.min(1.2, (performance.now() - stamp) / 1000) : 0;
    return { pos: dur ? Math.min(dur, pos + ahead) : pos, dur };
  }

  /** Aktuelle Zeile in die Mitte fahren; Text ohne Zeitmarken wandert gleichmäßig mit dem Lied. */
  function follow() {
    if (!el || !text) return;
    const { pos, dur } = now();
    const box = q('.party-lyrics'), roll = q('.party-roll');
    if (!text.synced) {
      const f = dur ? Math.min(1, pos / dur) : 0;
      const y = Math.round(box.clientHeight * 0.5 - roll.scrollHeight * f);
      if (y !== at) { at = y; roll.style.transform = `translateY(${y}px)`; }
      return;
    }
    let i = -1;
    for (let k = 0; k < text.lines.length; k++) { if (text.lines[k].t <= pos + 0.3) i = k; else break; }
    if (i === at) return;
    at = i;
    const rows = roll.children;
    for (let k = 0; k < rows.length; k++) {
      rows[k].classList.toggle('now', k === i);
      rows[k].classList.toggle('past', k < i);
    }
    const row = rows[Math.max(0, i)];
    if (row) roll.style.transform = `translateY(${Math.round(box.clientHeight * 0.45 - row.offsetTop - row.offsetHeight / 2)}px)`;
  }

  // ------------------------------------------------------------ Player-Ereignisse

  function onQueue() {
    if (!el) return;
    const n = player.upcoming()[1]?.track;
    q('.party-next').innerHTML = n ? `<b>Als Nächstes</b> ${esc(n.title)} · ${esc(n.artist || '')}` : '';
  }

  function onState() {
    if (!el) return;
    stamp = performance.now();
    el.classList.toggle('paused', !player.playing);
    const b = q('[data-p="play"]');
    b.innerHTML = player.playing ? PAUSE : PLAY;
    b.setAttribute('aria-label', player.playing ? 'Pause' : 'Wiedergabe');
  }

  function onTime() {
    if (!el) return;
    stamp = performance.now();
    const { pos, dur } = player.time();
    q('[data-cur]').textContent = fmtTime(pos);
    q('[data-dur]').textContent = fmtTime(dur);
    if (!seeking) {
      const f = dur ? Math.min(1, pos / dur) : 0, s = q('input');
      s.value = Math.round(f * 1000);
      s.style.setProperty('--p', `${f * 100}%`);
    }
  }

  /** Je Bild: Liedtext nachführen, Equalizer und Takt-Puls. Spotify gibt den Ton nicht heraus, dort nachgeahmt. */
  function step() {
    if (!el) return;
    raf = requestAnimationFrame(step);
    if (document.hidden) return;
    follow();
    if (calm.matches) return;
    const live = player.playing;
    if (live) ph += 0.05;
    const real = live ? player.levels(buf) : null;
    const band = (from, to) => {
      if (real) { let s = 0; for (let i = from; i < to; i++) s += real[i]; return s / (to - from) / 255; }
      if (!live) return 0.02;
      const m = (from + to) / 2;
      return 0.35 + 0.25 * Math.sin(ph * (1.3 + m * 0.07) + m) * Math.sin(ph * 0.37 + m * 0.5) + 0.12 * Math.sin(ph * 3.1 + m);
    };
    [...q('.party-eq').children].forEach((b, i) => {
      const from = Math.floor(1 + Math.pow(i / BARS, 1.7) * 90), to = Math.max(from + 1, Math.floor(1 + Math.pow((i + 1) / BARS, 1.7) * 90));
      b.style.transform = `scaleY(${Math.max(0.02, Math.min(1, band(from, to) * (real ? 1 + (i / BARS) * 0.9 : 1))).toFixed(3)})`;
    });
    const bass = band(1, 6), kick = real ? Math.max(0, bass - beatAvg) : 0;
    beatAvg = beatAvg * 0.92 + bass * 0.08;
    q('.party-cover').style.transform = `scale(${(1 + Math.min(0.04, kick * 0.25)).toFixed(4)})`;
  }

  player.addEventListener('track', onTrack);
  player.addEventListener('queue', onQueue);
  player.addEventListener('state', onState);
  player.addEventListener('time', onTime);
  addEventListener('resize', () => { if (el) { at = -2; follow(); } });
  addEventListener('hashchange', close); // Zurück-Taste
  document.addEventListener('visibilitychange', keepAwake);
  for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) {
    document.addEventListener(ev, () => {
      if (!el) return;
      if (!fsElement() && ownFs) { close(); return; } // Esc im Vollbild beendet auch den Partymodus
      fsButton();
    });
  }
  // Tasten vor der App abfangen; Leertaste und Pfeile laufen dort wie gewohnt weiter
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && !e.shiftKey && !(e.metaKey && e.ctrlKey)) { close(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (!el) {
      if (key === 'p' && !e.repeat && !e.target.closest?.('input:not([type="range"]), textarea, select, [contenteditable]') && !document.querySelector('.sheet-back')) { e.preventDefault(); open(); }
      return;
    }
    wakeControls();
    if (key === 'escape' || key === 'p') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (key === 'f' && fsPossible()) { e.preventDefault(); fullscreen(!fsElement()); }
  }, true);

  return { open, close };
}
