// Gespeicherte Playlists übernehmen (Jürgen 09.12.2026): Dateien aus Apple Music/iTunes
// (Text-Export .txt, .xml, .m3u/.m3u8) einlesen, jeden Titel bei Spotify suchen und daraus
// eine Spotify-Playlist machen. Reine Logik ohne Oberfläche, damit sie sich prüfen lässt.

export const EXTENSIONS = ['txt', 'm3u', 'm3u8', 'xml', 'csv', 'tsv'];
export const isPlaylistFile = (name) => EXTENSIONS.includes(String(name).split('.').pop().toLowerCase()) && !String(name).startsWith('.');

// ---------------------------------------------------------------- Datei lesen

/** Bytes → Text: UTF-16 (mit BOM, wie iTunes oft speichert), sonst UTF-8, notfalls Windows-1252. */
export function decode(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  // UTF-16 ohne BOM: jedes zweite Byte 0
  if (b.length > 8 && b[1] === 0 && b[3] === 0 && b[0] !== 0) return new TextDecoder('utf-16le').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? b.subarray(3) : b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

const baseName = (fileName) => String(fileName).split(/[\\/]/).pop().replace(/\.[^.]+$/, '').trim() || 'Playlist';

/**
 * Text einer Playlist-Datei → Liste von Playlists [{ name, tracks: [{ title, artist, album, duration, year, path }] }].
 * Eine iTunes-XML-Mediathek kann mehrere Playlists enthalten, alle anderen Formate genau eine.
 */
export function parse(text, fileName, xmlParser) {
  const t = String(text).replace(/^﻿/, '');
  const head = t.slice(0, 400).trimStart();
  if (head.startsWith('<?xml') || head.startsWith('<plist')) return parseXml(t, fileName, xmlParser);
  if (/^#EXTM3U/i.test(head) || /\.m3u8?$/i.test(fileName)) return [{ name: baseName(fileName), tracks: parseM3u(t) }];
  return [{ name: baseName(fileName), tracks: parseTable(t) }];
}

const COLS = {
  title: ['name', 'titel', 'title', 'song', 'track', 'track name'],
  artist: ['künstler:in', 'künstler', 'interpret', 'interpret:in', 'artist', 'artist name', 'artist name(s)', 'künstler*in'],
  album: ['album', 'album name'],
  duration: ['dauer', 'zeit', 'time', 'duration', 'länge', 'duration (ms)', 'track duration (ms)'],
  year: ['jahr', 'year', 'erscheinungsdatum', 'release date', 'album release date'],
  path: ['ort', 'speicherort', 'location', 'pfad'],
};

function splitCsvLine(line, sep) {
  if (sep === '\t') return line.split('\t');
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function toSeconds(v, header) {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(s)) return s.split(':').reduce((a, x) => a * 60 + +x, 0);
  const n = parseFloat(s.replace(',', '.'));
  if (!isFinite(n)) return 0;
  return /ms/.test(header) || n > 20000 ? n / 1000 : n;
}

/** Tabelle (iTunes-Text-Export mit Tabulatoren, oder CSV z. B. von Exportify). */
export function parseTable(text) {
  const lines = text.split(/\r\n|\r|\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = lines[0].includes('\t') ? '\t' : lines[0].split(';').length > lines[0].split(',').length ? ';' : ',';
  const header = splitCsvLine(lines[0], sep).map((h) => h.trim().toLowerCase());
  const idx = {};
  for (const [k, names] of Object.entries(COLS)) idx[k] = header.findIndex((h) => names.includes(h));
  if (idx.title < 0) return [];
  return lines.slice(1).map((l) => {
    const c = splitCsvLine(l, sep);
    const get = (k) => (idx[k] >= 0 ? (c[idx[k]] ?? '').trim() : '');
    return {
      title: get('title'), artist: get('artist'), album: get('album'),
      duration: toSeconds(get('duration'), header[idx.duration] || ''),
      year: parseInt((get('year').match(/\d{4}/) || [])[0], 10) || null,
      path: get('path'),
    };
  }).filter((x) => x.title);
}

/** Aus einem Dateipfad wie „…/Grace Jones/Island Life/1-10 Slave To The Rhythm.mp3“ Titel, Interpret, Album raten. */
export function fromPath(p) {
  const parts = decodeURIComponentSafe(String(p).replace(/^file:\/\/(localhost)?/i, '')).split(/[\\/]/).filter(Boolean);
  const file = (parts.pop() || '').replace(/\.[^.]+$/, '');
  const album = parts.pop() || '';
  const artistDir = parts.pop() || '';
  let title = file.replace(/^\d{1,2}-\d{1,3}[\s._-]+/, '').replace(/^\d{1,3}[\s._-]+/, '').trim();
  let artist = /^(compilations|various artists|verschiedene interpreten|music|musik)$/i.test(artistDir) ? '' : artistDir;
  const m = title.match(/^(.+?)\s+-\s+(.+)$/);
  if (m && !artist) { artist = m[1]; title = m[2]; }
  return { title, artist, album, duration: 0, year: null, path: p };
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

export function parseM3u(text) {
  const out = [];
  let info = null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const l = raw.trim();
    if (!l) continue;
    if (/^#EXTINF:/i.test(l)) {
      const m = l.match(/^#EXTINF:\s*(-?\d+(?:\.\d+)?)[^,]*,(.*)$/i);
      if (m) {
        const dur = Math.max(0, parseFloat(m[1]) || 0);
        const label = m[2].trim();
        const am = label.match(/^(.+?)\s+-\s+(.+)$/);
        info = am ? { artist: am[1].trim(), title: am[2].trim(), duration: dur } : { artist: '', title: label, duration: dur };
      }
      continue;
    }
    if (l.startsWith('#')) continue;
    const fp = fromPath(l);
    out.push(info && info.title ? { ...fp, ...info, album: fp.album, path: l, artist: info.artist || fp.artist } : fp);
    info = null;
  }
  return out;
}

/** iTunes/Apple-Music-XML (Mediathek oder einzelne Playlist). xmlParser: (text) => Document (im Browser DOMParser). */
export function parseXml(text, fileName, xmlParser) {
  const doc = (xmlParser || ((s) => new DOMParser().parseFromString(s, 'application/xml')))(text);
  const root = doc.querySelector('plist > dict');
  if (!root) return [];
  const val = (el) => {
    if (!el) return null;
    switch (el.tagName) {
      case 'dict': { const o = {}; const kids = [...el.children]; for (let i = 0; i < kids.length; i += 2) o[kids[i].textContent] = val(kids[i + 1]); return o; }
      case 'array': return [...el.children].map(val);
      case 'integer': case 'real': return Number(el.textContent);
      case 'true': return true;
      case 'false': return false;
      default: return el.textContent;
    }
  };
  const lib = val(root);
  const tracks = lib.Tracks || {};
  const toTrack = (x) => {
    if (!x) return null;
    const base = x.Location && !x.Name ? fromPath(x.Location) : null;
    return {
      title: x.Name || base?.title || '', artist: x.Artist || x['Album Artist'] || base?.artist || '', album: x.Album || base?.album || '',
      duration: (x['Total Time'] || 0) / 1000, year: x.Year || null, path: x.Location ? decodeURIComponentSafe(x.Location) : '',
    };
  };
  const SYSTEM = ['Master', 'Distinguished Kind', 'Music', 'Movies', 'TV Shows', 'Podcasts', 'Audiobooks', 'Purchased Music', 'Folder', 'Smart Info'];
  const pls = (lib.Playlists || []).filter((p) => p && !SYSTEM.some((k) => p[k] !== undefined && p[k] !== false) && (p['Playlist Items'] || []).length);
  return pls.map((p) => ({
    name: p.Name || baseName(fileName),
    tracks: p['Playlist Items'].map((it) => toTrack(tracks[String(it['Track ID'])])).filter((x) => x && x.title),
  }));
}

// ---------------------------------------------------------------- Vergleichen

/** Kleinschreibung, ohne Akzente und Satzzeichen. */
export function simple(s) {
  return String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss').replace(/&/g, ' and ').replace(/[’'`´]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Grundtitel: ohne Klammerzusätze („(Remastered 2003)“, „[Live]“), ohne „ - Single“ und ohne „feat.“-Teil. */
export function baseTitle(s) {
  return String(s ?? '')
    .replace(/\s*[([][^)\]]*[)\]]/g, ' ')
    .replace(/\s+[-–]\s+.*$/, '')
    .replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '')
    .replace(/\s+/g, ' ').trim() || String(s ?? '').trim();
}

/** Interpreten-Teile: „Barry Gibb, Maurice Gibb & Robin Gibb“ → drei Namen; ganzer Name bleibt auch drin. */
export function artistParts(s) {
  const full = String(s ?? '').trim();
  const parts = full.split(/\s*(?:,|&|\/|;|\bfeat\.?|\bft\.?|\bfeaturing\b|\bund\b|\bwith\b|\bvs\.?|\bx\b)\s*/i).map((x) => x.trim()).filter(Boolean);
  return [...new Set([full, ...parts])].filter(Boolean);
}

function bigrams(s) {
  const t = ` ${s} `;
  const m = new Map();
  for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); }
  return m;
}
/** Ähnlichkeit 0–1 (Dice über Buchstabenpaare). */
export function similar(a, b) {
  a = simple(a); b = simple(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a), B = bigrams(b);
  let both = 0, na = 0, nb = 0;
  for (const v of A.values()) na += v;
  for (const v of B.values()) nb += v;
  for (const [g, v] of A) both += Math.min(v, B.get(g) || 0);
  return (2 * both) / (na + nb);
}

function titleScore(want, got) {
  if (simple(want) === simple(got)) return 1;
  const bw = baseTitle(want), bg = baseTitle(got);
  if (simple(bw) === simple(bg)) return 0.95;
  // Ein Titel steckt ganz im anderen („Words“ ↔ „Words (Don't Come Easy)“)
  const sw = simple(bw), sg = simple(bg);
  if (sw.length >= 4 && sg.length >= 4 && (` ${sg} `.includes(` ${sw} `) || ` ${sw} `.includes(` ${sg} `))) return 0.85;
  return Math.max(similar(bw, bg), similar(want, got) * 0.95);
}

function artistScore(want, gotArtists) {
  if (!want) return 0.6; // Interpret unbekannt: neutral
  const w = artistParts(want);
  const g = [gotArtists.join(', '), ...gotArtists];
  let best = 0;
  for (const a of w) for (const b of g) best = Math.max(best, similar(a, b));
  return best;
}

/** Wie gut passt ein Spotify-Titel (Objekt aus der Web API) zum gesuchten Titel? 0–1. */
export function score(want, sp) {
  const ts = titleScore(want.title, sp.name || '');
  const as = artistScore(want.artist, (sp.artists || []).map((a) => a.name));
  let s = 0.55 * ts + 0.45 * as;
  if (want.duration > 0 && sp.duration_ms) {
    const d = Math.abs(want.duration - sp.duration_ms / 1000);
    if (d <= 4) s += 0.05;
    else if (d > 45) s -= 0.12;
  }
  if (ts < 0.6 || as < 0.45) s = Math.min(s, 0.6); // Titel oder Interpret ganz anders: nie sicher
  return Math.max(0, Math.min(1, s));
}

export const SURE = 0.82;
export const MAYBE = 0.62;

const cleanQuery = (s) => String(s ?? '').replace(/["':]/g, ' ').replace(/\s+/g, ' ').trim();

/** Suchanfragen in der Reihenfolge, in der sie probiert werden. */
export function queries(want) {
  const title = cleanQuery(baseTitle(want.title));
  const artist = cleanQuery(artistParts(want.artist)[1] || want.artist || '');
  const out = [];
  if (artist) out.push(`track:${title} artist:${artist}`);
  out.push(artist ? `${title} ${artist}` : title);
  if (baseTitle(want.title) !== want.title.trim()) out.push(cleanQuery(`${want.title} ${artist}`));
  return [...new Set(out)];
}

/**
 * Einen Titel bei Spotify finden. search(q) liefert die Antwort von /search?type=track.
 * Ergebnis: { status: 'sicher'|'unsicher'|'fehlt', score, uri, name, artist, album, duration, image }.
 */
export async function matchTrack(want, search) {
  let best = null;
  for (const q of queries(want)) {
    const res = await search(q);
    for (const sp of res?.tracks?.items ?? []) {
      if (!sp?.uri || sp.is_local) continue;
      const s = score(want, sp);
      const dd = want.duration && sp.duration_ms ? Math.abs(want.duration - sp.duration_ms / 1000) : 999;
      if (!best || s > best.s + 0.001 || (Math.abs(s - best.s) <= 0.001 && dd < best.dd)) best = { s, sp, dd };
    }
    if (best && best.s >= SURE) break;
  }
  if (!best || best.s < MAYBE) return { status: 'fehlt', score: best?.s ?? 0 };
  const sp = best.sp;
  const imgs = (sp.album?.images ?? []).slice().sort((a, b) => (a.width || 0) - (b.width || 0));
  return {
    status: best.s >= SURE ? 'sicher' : 'unsicher', score: Math.round(best.s * 100) / 100,
    uri: sp.uri, name: sp.name, artist: (sp.artists || []).map((a) => a.name).join(', '), album: sp.album?.name || '',
    duration: (sp.duration_ms || 0) / 1000, image: (imgs.find((i) => (i.width || 0) >= 64) || imgs[0])?.url || '',
  };
}
