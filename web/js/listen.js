// Wiedergaben zählen für Hörstatistik und Jahresrückblick (Jürgen 21.12.2026).
//
// Gemessen wird die wirklich gehörte Zeit: Vorspulen zählt nicht. Ab 30 Sekunden (bei kurzen
// Titeln ab der Hälfte) gilt ein Lied als gehört und wird dem Server gemeldet, am Ende noch
// einmal mit der endgültigen Dauer. Ohne Verbindung bleiben die Meldungen im Browser liegen.
import { store } from './lib.js';

const COUNT_AFTER = 30;
const RESEND_EVERY = 60;
const newId = () => crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

export class Listener {
  constructor(player) {
    this.player = player;
    this.cur = null;  // laufende Wiedergabe
    this.last = null; // letzter Stand: Position, Uhrzeit, lief es?
    this.outbox = store.get('plays', {});
    player.addEventListener('track', (e) => this.onTrack(e));
    player.addEventListener('time', () => this.tick());
    player.addEventListener('state', () => { this.tick(); if (!player.playing) this.report(); });
    addEventListener('pagehide', () => this.leave());
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.leave(); });
    addEventListener('online', () => this.flush());
    this.flush();
  }

  begin(t) { this.cur = t ? { cid: newId(), t, started: null, heard: 0, sent: 0 } : null; }

  mark() { this.last = { pos: this.player.time().pos, wall: Date.now(), playing: this.player.playing }; }

  onTrack(e) {
    const now = Date.now(), { cur, last } = this;
    const pos = this.player.time().pos;
    let ran = false;
    if (e.remote && cur && last?.playing) {
      // Spotify ist auf dem iPhone selbst weitergelaufen, während die App schlief: Passt die
      // vergangene Zeit zu den Längen, wurden die Titel dazwischen ganz gehört.
      const rest = Math.max(0, (cur.t.duration || 0) - last.pos);
      const between = e.between || [];
      const expected = rest + between.reduce((s, t) => s + (t.duration || 0), 0) + pos;
      ran = Math.abs((now - last.wall) / 1000 - expected) <= 10 + 3 * between.length;
      if (ran) {
        this.add(rest);
        this.report();
        let start = now - (pos + between.reduce((s, t) => s + (t.duration || 0), 0)) * 1000;
        for (const t of between) {
          this.cur = { cid: newId(), t, started: start, heard: 0, sent: 0 };
          this.add(t.duration || 0);
          this.report();
          start += (t.duration || 0) * 1000;
        }
      }
    }
    if (!ran) this.report();
    this.begin(this.player.current);
    this.mark();
    if (ran && pos > 0) { this.cur.started = now - pos * 1000; this.add(pos); }
  }

  tick() {
    const { cur, last } = this;
    if (!cur) return;
    const { pos, dur } = this.player.time();
    if (last?.playing) {
      if (dur > 10 && last.pos > dur - 3 && pos < 3 && this.counts()) {
        this.report(); // „diesen Titel wiederholen“: neue Wiedergabe
        this.begin(cur.t);
      } else if (pos > last.pos) {
        this.add(Math.min(pos - last.pos, (Date.now() - last.wall) / 1000));
      }
    }
    this.mark();
  }

  counts() {
    const d = this.cur.t.duration || 0;
    return this.cur.heard >= (d ? Math.min(COUNT_AFTER, d / 2) : COUNT_AFTER);
  }

  add(sec) {
    const c = this.cur;
    if (!(sec > 0)) return;
    c.started ??= Date.now() - sec * 1000;
    c.heard += sec;
    if (this.counts() && (!c.sent || c.heard - c.sent >= RESEND_EVERY)) this.report();
  }

  /** Wiedergabe in den Ausgang legen und abschicken (nur wenn sie zählt und sich etwas geändert hat). */
  report() {
    const c = this.cur;
    if (!c || !c.heard || !this.counts() || c.heard - c.sent < 0.5) return;
    c.sent = c.heard;
    const t = c.t;
    this.outbox[c.cid] = {
      cid: c.cid, started: c.started / 1000, seconds: Math.round(c.heard * 10) / 10, duration: t.duration || 0,
      source: t.source === 'spotify' ? 'Spotify' : t.format, id: t.source === 'spotify' ? null : t.id, uri: t.uri || null,
      title: t.title, artist: t.artist, main: t.mainArtist || null, album: t.album || null, albumArtist: t.albumArtist || null,
      album_id: t.album_id || null, image: t.image || null, year: t.year || null,
    };
    this.save();
    this.flush();
  }

  save() {
    const keys = Object.keys(this.outbox);
    for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete this.outbox[k];
    store.set('plays', this.outbox);
  }

  async flush() {
    const items = Object.values(this.outbox);
    if (!items.length || this.busy) return;
    this.busy = true;
    let ok = false;
    try {
      const r = await fetch('/api/plays', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plays: items }) });
      ok = r.ok;
    } catch { /* kein Netz: beim nächsten Mal */ }
    this.busy = false;
    if (!ok) return;
    for (const it of items) if (this.outbox[it.cid] === it) delete this.outbox[it.cid];
    this.save();
    if (Object.keys(this.outbox).length) this.flush();
  }

  /** App wird geschlossen oder verdeckt: letzten Stand noch mitgeben. Doppelt schadet nicht (gleiche cid). */
  leave() {
    this.tick();
    if (this.cur) this.report();
    const items = Object.values(this.outbox);
    if (items.length) navigator.sendBeacon?.('/api/plays', new Blob([JSON.stringify({ plays: items })], { type: 'application/json' }));
  }
}
