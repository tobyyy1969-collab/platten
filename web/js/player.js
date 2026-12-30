// Wiedergabe: eigene Dateien im Browser (<audio>), Spotify-Titel über Spotify
// (Browser-Player am Mac, Spotify Connect am iPhone). Eine gemeinsame Warteschlange.
//
// Eigene Dateien laufen über zwei <audio>-Elemente („Decks“), damit beim Überblenden der
// nächste Titel schon einsetzt, während der alte ausklingt. Lautstärkeangleich (ReplayGain)
// und Überblenden gehen über Web Audio. Auf dem iPhone geht das nicht: Safari hält dort
// Web-Audio-Wiedergabe bei gesperrtem Bildschirm an und lässt die Lautstärke nicht ändern.
import { api, store } from './lib.js';
import * as spotify from './spotify.js';

export const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const soundSupported = !IOS && !!(window.AudioContext || window.webkitAudioContext);
/** Für Titel ohne Messwert (noch nicht gemessen): typische heutige CD liegt etwa 7 dB über dem Bezug. */
const UNKNOWN_GAIN = -7;

export class Player extends EventTarget {
  constructor(audio) {
    super();
    this.audio = audio;
    const b = audio.cloneNode();
    b.removeAttribute('id');
    audio.after(b);
    this.decks = [audio, b];
    this.fadeOut = null;   // Deck, das gerade ausklingt
    this.preloaded = null; // Titel-ID, die im zweiten Deck schon lädt
    this.ctx = null;
    this.sound = { rg: store.get('rg', 'auto'), pre: store.get('rgPre', 0), xf: store.get('xfade', 0), xfAlbum: store.get('xfAlbum', false) };
    this.queue = [];      // Titel-Objekte
    this.order = [];      // Abspielreihenfolge (Indizes in queue)
    this.pos = -1;        // Position in order
    this.shuffle = false;
    this.repeat = 'off';  // off | all | one
    this.engine = 'local';
    this.sp = { pos: 0, dur: 0, paused: true };
    this.spTimer = null;
    this.vol = store.get('volume', 1);
    audio.volume = this.vol;

    const emit = (type) => this.dispatchEvent(new Event(type));
    for (const el of this.decks) {
      const mine = (fn) => (e) => { if (e.target === this.audio) fn(e); };
      el.addEventListener('timeupdate', mine(() => { emit('time'); this.checkCrossfade(); }));
      el.addEventListener('durationchange', mine(() => emit('time')));
      el.addEventListener('play', mine(() => emit('state')));
      el.addEventListener('pause', mine(() => emit('state')));
      el.addEventListener('ended', mine(() => this.onEnded()));
      el.addEventListener('error', mine(() => this.onAudioError()));
    }

    spotify.on((ev) => {
      if (this.engine !== 'spotify') return;
      if (ev === 'ended') this.onEnded();
      else if (ev === 'state') this.pollSpotify(true);
      else if (ev?.type === 'remote-track') this.followRemote(ev);
      else if (ev?.type === 'error') this.fail(ev.message);
    });

    if ('mediaSession' in navigator) {
      const ms = navigator.mediaSession;
      ms.setActionHandler('play', () => this.play());
      ms.setActionHandler('pause', () => this.pause());
      ms.setActionHandler('previoustrack', () => this.prev());
      ms.setActionHandler('nexttrack', () => this.next());
      try { ms.setActionHandler('seekto', (e) => this.seekTo(e.seekTime)); } catch { /* ältere Browser */ }
    }
  }

  get current() { return this.pos >= 0 ? this.queue[this.order[this.pos]] : null; }
  get playing() { return this.engine === 'spotify' ? !this.sp.paused : !this.audio.paused; }

  time() {
    if (this.engine === 'spotify') return { pos: this.sp.pos, dur: this.sp.dur || this.current?.duration || 0 };
    return { pos: this.audio.currentTime || 0, dur: this.audio.duration || this.current?.duration || 0 };
  }

  /** Lokale Datei: bei einem Fehler einmal neu laden (z. B. Festplatte wacht gerade auf), erst dann melden. */
  onAudioError() {
    const t = this.current;
    if (this.engine !== 'local' || !t || !this.audio.getAttribute('src')) return;
    if (this.retryFor !== t.id) {
      this.retryFor = t.id;
      const at = this.audio.currentTime || 0;
      const wasPlaying = this.wantPlay;
      setTimeout(() => {
        if (this.current !== t) return;
        this.audio.src = `${api.streamUrl(t.id)}?retry=${Date.now()}`;
        if (at) this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = at; }, { once: true });
        if (wasPlaying) this.audio.play().catch(() => {});
      }, 800);
      return;
    }
    this.fail('Diese Datei lässt sich nicht abspielen.');
  }

  fail(message) {
    const e = new Event('error');
    e.message = message;
    this.dispatchEvent(e);
  }

  /** Neue Warteschlange setzen und ab Titel `start` spielen. Direkt aus einem Klick aufrufen. */
  playList(tracks, start = 0) {
    spotify.activate();
    this.queue = tracks.slice();
    this.order = this.queue.map((_, i) => i);
    if (this.shuffle) this.reshuffle(start);
    this.pos = this.shuffle ? 0 : start;
    this.load(true);
  }

  enqueue(tracks, next = false) {
    const base = this.queue.length;
    this.queue.push(...tracks);
    const idx = tracks.map((_, i) => base + i);
    if (next && this.pos >= 0) this.order.splice(this.pos + 1, 0, ...idx);
    else this.order.push(...idx);
    if (this.pos < 0) { this.pos = 0; this.load(true); }
    this.dispatchEvent(new Event('queue'));
  }

  jump(orderPos) { spotify.activate(); this.pos = orderPos; this.load(true); }

  reshuffle(keepIndex) {
    const rest = this.order.filter((i) => i !== keepIndex);
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    this.order = keepIndex === undefined || keepIndex < 0 ? rest : [keepIndex, ...rest];
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    const cur = this.pos >= 0 ? this.order[this.pos] : -1;
    if (this.shuffle) { this.reshuffle(cur); this.pos = cur >= 0 ? 0 : -1; }
    else { this.order = this.queue.map((_, i) => i); this.pos = cur; }
    this.dispatchEvent(new Event('queue'));
  }

  cycleRepeat() {
    this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat];
    this.dispatchEvent(new Event('queue'));
  }

  load(autoplay) {
    const t = this.current;
    const auto = this.auto; // von selbst weitergelaufen, nicht angeklickt
    this.auto = false;
    if (!t) return;
    this.stopFade();
    if (this.preloaded !== t.id && this.other.getAttribute('src')) {
      this.other.removeAttribute('src');
      this.other.load();
      this.preloaded = null;
    }
    if (t.source === 'spotify') {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.engine = 'spotify';
      this.sp = { pos: 0, dur: t.duration || 0, paused: false };
      // Bei Spotify Connect die folgenden Spotify-Titel gleich mitgeben (iPhone spielt dann auch gesperrt weiter).
      const uris = [t.uri];
      if (spotify.playbackMode() === 'connect' && this.repeat !== 'one') {
        for (let k = this.pos + 1; k < this.order.length; k++) {
          const n = this.queue[this.order[k]];
          if (n.source !== 'spotify') break;
          uris.push(n.uri);
        }
      }
      spotify.play(uris, this.vol, t.album_id).catch((e) => { if (this.current !== t || this.engine !== 'spotify') return; this.sp.paused = true; this.fail(e.message); this.dispatchEvent(new Event('state'));
        // Läuft die Liste von selbst weiter, soll ein einzelnes gesperrtes Lied sie nicht anhalten (höchstens 5 hintereinander).
        if (e.refused && auto && this.pos < this.order.length - 1 && (this.skipped = (this.skipped || 0) + 1) <= 5) { this.auto = true; this.next(); }
      }).then(() => { if (this.current === t && !this.sp.paused) this.skipped = 0; });
      this.startPolling();
    } else {
      if (this.engine === 'spotify') spotify.stop();
      this.stopPolling();
      this.engine = 'local';
      this.retryFor = null;
      this.wantPlay = !!autoplay;
      this.ensureAudioGraph();
      this.setDeckGain(this.audio, this.gainFor(this.pos), 0);
      if (this.preloaded === t.id && this.other.getAttribute('src')) {
        // Schon im zweiten Deck geladen (Überblenden war vorbereitet): das nehmen
        this.audio.removeAttribute('src');
        this.audio.load();
        this.audio = this.other;
        this.setDeckGain(this.audio, this.gainFor(this.pos), 0);
        this.audio.currentTime = 0;
      } else {
        this.audio.src = api.streamUrl(t.id);
      }
      this.preloaded = null;
      if (autoplay) { this.resumeCtx(); this.audio.play().catch(() => {}); }
    }
    this.updateMediaSession();
    this.dispatchEvent(new Event('track'));
    this.dispatchEvent(new Event('state'));
  }

  startPolling() {
    this.stopPolling();
    this.spPolled = 0;
    this.spTimer = setInterval(() => this.tickSpotify(), 1000);
  }
  stopPolling() { clearInterval(this.spTimer); this.spTimer = null; }

  /** Am iPhone (Spotify Connect) kostet jeder Blick auf den Stand eine Anfrage bei Spotify: nur alle 10 Sekunden
   *  und kurz vor dem Titelende fragen, dazwischen die Zeit selbst weiterzählen. */
  tickSpotify() {
    const now = Date.now();
    if (spotify.playbackMode() === 'connect') {
      const { pos, dur, paused } = this.sp;
      const settled = this.spSettled === this.current;
      const every = !settled || (dur && dur - pos < 8) ? 2000 : 10000;
      if (now - this.spPolled < every - 100) {
        if (settled && !paused) { this.sp.pos = Math.min(pos + 1, dur || pos + 1); this.dispatchEvent(new Event('time')); }
        return;
      }
    }
    this.spPolled = now;
    this.pollSpotify();
  }

  async pollSpotify(fromEvent) {
    if (this.engine !== 'spotify') return;
    const track = this.current;
    const s = await spotify.position().catch(() => null);
    if (!s || this.engine !== 'spotify' || this.current !== track) return; // inzwischen anderer Titel
    if (s.uri === track?.uri && s.dur) this.spSettled = track; // Spotify spielt wirklich diesen Titel
    const wasPaused = this.sp.paused;
    this.sp = { pos: s.pos, dur: s.dur, paused: s.paused };
    this.dispatchEvent(new Event('time'));
    if (wasPaused !== s.paused || fromEvent) this.dispatchEvent(new Event('state'));
  }

  /** Spotify Connect hat selbst zum nächsten Titel unserer Liste gewechselt. */
  followRemote({ uri, pos = 0, dur = 0 }) {
    for (let k = this.pos + 1; k < this.order.length; k++) {
      if (this.queue[this.order[k]].uri === uri) {
        const e = new Event('track');
        e.remote = true; // für die Hörstatistik: dazwischen gelaufene Titel
        e.between = this.order.slice(this.pos + 1, k).map((i) => this.queue[i]);
        this.pos = k;
        this.sp = { ...this.sp, pos, dur };
        this.updateMediaSession();
        this.dispatchEvent(e);
        return;
      }
    }
  }

  play() {
    if (!this.current) return;
    if (this.engine === 'spotify') { this.sp.paused = false; spotify.resume(); this.dispatchEvent(new Event('state')); }
    else { this.wantPlay = true; this.resumeCtx(); this.audio.play().catch(() => {}); }
  }
  pause() {
    if (this.engine === 'spotify') { this.sp.paused = true; spotify.pause(); this.dispatchEvent(new Event('state')); }
    else { this.wantPlay = false; this.stopFade(); this.audio.pause(); }
  }
  toggle() { this.playing ? this.pause() : this.play(); }

  next() {
    if (this.pos < this.order.length - 1) { this.pos++; this.load(true); }
    else if (this.repeat === 'all' && this.order.length) { this.pos = 0; this.load(true); }
    else { this.pause(); }
  }

  prev() {
    if (this.time().pos > 3 || this.pos <= 0) { this.seekTo(0); return; }
    this.pos--; this.load(true);
  }

  onEnded() {
    if (this.repeat === 'one') { this.seekTo(0); if (this.engine === 'spotify') this.load(true); else this.play(); return; }
    this.auto = true;
    this.next();
    this.auto = false;
  }

  seekTo(sec) {
    if (this.engine === 'spotify') { this.sp.pos = sec; spotify.seek(sec); this.dispatchEvent(new Event('time')); }
    else this.audio.currentTime = sec;
  }
  seekBy(delta) { this.seekTo(Math.max(0, this.time().pos + delta)); }
  seekFraction(f) { const d = this.time().dur; if (d) this.seekTo(f * d); }
  setVolume(v) {
    this.vol = v;
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
    else this.decks.forEach((el) => { el.volume = v; });
    spotify.setVolume(v);
    store.set('volume', v);
  }

  // ------------------------------------------------------------ Klang: Lautstärkeangleich und Überblenden

  get other() { return this.decks[0] === this.audio ? this.decks[1] : this.decks[0]; }

  /** Einstellungen ändern: rg (off|track|album|auto), pre (dB), xf (Sekunden), xfAlbum (auch im selben Album). */
  setSound(changes) {
    Object.assign(this.sound, changes);
    store.set('rg', this.sound.rg); store.set('rgPre', this.sound.pre);
    store.set('xfade', this.sound.xf); store.set('xfAlbum', this.sound.xfAlbum);
    if (this.engine === 'local' && this.current) {
      this.ensureAudioGraph();
      this.setDeckGain(this.audio, this.gainFor(this.pos), 0.3);
    }
  }

  /** Web Audio erst einschalten, wenn es gebraucht wird (und nie auf dem iPhone). */
  ensureAudioGraph() {
    if (this.ctx || !soundSupported || (this.sound.rg === 'off' && !this.sound.xf && !this.viz)) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.vol;
    this.master.connect(this.ctx.destination);
    // Für Equalizer und Welle auf der Bühne: hört nur mit, ändert nichts am Klang
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.78;
    this.master.connect(this.analyser);
    this.gains = new Map();
    for (const el of this.decks) {
      el.volume = 1;
      const g = this.ctx.createGain();
      this.ctx.createMediaElementSource(el).connect(g);
      g.connect(this.master);
      this.gains.set(el, g);
    }
  }

  /** Bühne will Equalizer/Welle: Web Audio einschalten, damit die echte Musik ausgewertet werden kann (nur FLAC/MP3). */
  wantViz(now = false) {
    this.viz = true;
    // Mitten im Lied nur auf Klick umschalten, sonst ab dem nächsten Titel (Browser wollen dafür eine Nutzeraktion).
    if (!this.ctx && this.engine === 'local' && this.current && (now || this.audio.paused)) {
      this.ensureAudioGraph();
      if (this.ctx) { this.setDeckGain(this.audio, this.gainFor(this.pos), 0); this.resumeCtx(); }
    }
  }

  /** Frequenzwerte (0–255) der laufenden FLAC/MP3-Wiedergabe, sonst null (Spotify gibt den Ton nicht heraus). */
  levels(buf) {
    if (!this.analyser || this.engine !== 'local' || this.audio.paused) return null;
    this.analyser.getByteFrequencyData(buf);
    return buf;
  }

  resumeCtx() { if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {}); }

  /** Verstärkung (linear) für den Titel an Position `orderPos` der Abspielreihenfolge. */
  gainFor(orderPos) {
    const t = this.queue[this.order[orderPos]];
    const mode = this.sound.rg;
    if (!t || mode === 'off' || t.source === 'spotify') return 1;
    const rg = t.rg || {};
    let useAlbum = mode === 'album';
    if (mode === 'auto') {
      // Album-Wert, wenn davor oder danach ein Titel desselben Albums läuft (Album am Stück)
      const near = [orderPos - 1, orderPos + 1].map((k) => this.queue[this.order[k]]).filter(Boolean);
      useAlbum = near.some((n) => n.album_id && n.album_id === t.album_id);
    }
    let db = useAlbum ? (rg.ag ?? rg.tg) : (rg.tg ?? rg.ag);
    const peak = useAlbum ? (rg.ap ?? rg.tp) : (rg.tp ?? rg.ap);
    if (db == null) db = UNKNOWN_GAIN;
    db += Number(this.sound.pre) || 0;
    if (peak) db = Math.min(db, -20 * Math.log10(peak)); // nie übersteuern
    return Math.pow(10, db / 20);
  }

  setDeckGain(el, value, seconds) {
    const g = this.gains?.get(el);
    if (!g) return;
    const now = this.ctx.currentTime;
    g.gain.cancelScheduledValues(now);
    if (seconds) { g.gain.setValueAtTime(g.gain.value, now); g.gain.linearRampToValueAtTime(value, now + seconds); }
    else g.gain.setValueAtTime(value, now);
  }

  /** Nächste Position in der Abspielreihenfolge, wenn der aktuelle Titel normal endet. */
  nextPos() {
    if (this.repeat === 'one') return -1;
    if (this.pos < this.order.length - 1) return this.pos + 1;
    return this.repeat === 'all' && this.order.length > 1 ? 0 : -1;
  }

  /** Läuft bei jedem timeupdate: nächsten Titel vorladen und rechtzeitig überblenden. */
  checkCrossfade() {
    const xf = Number(this.sound.xf) || 0;
    if (!xf || !this.gains || this.engine !== 'local' || this.fadeOut || this.audio.paused) return;
    const np = this.nextPos();
    const cur = this.current, next = np >= 0 ? this.queue[this.order[np]] : null;
    if (!cur || !next || next.source === 'spotify') return;
    if (!this.sound.xfAlbum && cur.album_id && next.album_id === cur.album_id) return; // Alben am Stück lassen
    const dur = this.audio.duration;
    if (!isFinite(dur) || dur < xf * 2 + 2) return;
    const rem = dur - this.audio.currentTime;
    if (this.xfSkip === next.id) return; // ließ sich nicht vorladen: normal weiter
    if (rem < xf + 15 && this.preloaded !== next.id) {
      this.other.src = api.streamUrl(next.id);
      this.other.preload = 'auto';
      this.other.load();
      this.preloaded = next.id;
    }
    if (rem <= xf && rem > 0.4 && this.preloaded === next.id) this.crossfade(np, rem);
  }

  crossfade(np, seconds) {
    const old = this.audio, nu = this.other;
    if (nu.error) { this.xfSkip = this.preloaded; this.preloaded = null; nu.removeAttribute('src'); nu.load(); return; }
    this.fadeOut = old;
    this.setDeckGain(nu, 0, 0);
    nu.currentTime = 0;
    nu.play().catch(() => {});
    this.setDeckGain(nu, this.gainFor(np), seconds);
    this.setDeckGain(old, 0, seconds);
    this.audio = nu;
    this.pos = np;
    this.preloaded = null;
    this.retryFor = null;
    this.fadeTimer = setTimeout(() => this.stopFade(), seconds * 1000 + 300);
    this.updateMediaSession();
    this.dispatchEvent(new Event('track'));
    this.dispatchEvent(new Event('state'));
  }

  /** Ausklingendes Deck sofort beenden (bei Pause, Titelwechsel oder Ende der Blende). */
  stopFade() {
    clearTimeout(this.fadeTimer);
    const old = this.fadeOut;
    this.fadeOut = null;
    if (!old) return;
    old.pause();
    old.removeAttribute('src');
    old.load();
  }

  upcoming() { return this.order.slice(this.pos).map((qi, k) => ({ track: this.queue[qi], orderPos: this.pos + k })); }

  updateMediaSession() {
    const t = this.current;
    if (!t || !('mediaSession' in navigator)) return;
    const artwork = t.image
      ? [{ src: t.imageLarge || t.image, sizes: '640x640', type: 'image/jpeg' }]
      : t.album_id ? [300, 600].map((s) => ({ src: `/api/cover/${t.album_id}?s=${s}`, sizes: `${s}x${s}`, type: 'image/jpeg' })) : [];
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album || '', artwork });
  }
}
