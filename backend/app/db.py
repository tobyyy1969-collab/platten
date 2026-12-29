"""SQLite-Datenbank der Bibliothek."""
import sqlite3
import threading
from contextlib import contextmanager

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS tracks(
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  dir TEXT NOT NULL,
  mtime REAL, size INTEGER,
  format TEXT, title TEXT, artist TEXT, albumartist TEXT, album TEXT,
  album_id TEXT, disc INTEGER, track INTEGER, year INTEGER, genre TEXT,
  duration REAL, bitrate INTEGER, samplerate INTEGER, bitdepth INTEGER,
  compilation INTEGER DEFAULT 0, picture INTEGER DEFAULT 0, lyrics INTEGER DEFAULT 0,
  added REAL
);
CREATE INDEX IF NOT EXISTS tracks_album ON tracks(album_id);
CREATE INDEX IF NOT EXISTS tracks_artist ON tracks(artist);

CREATE TABLE IF NOT EXISTS albums(
  id TEXT PRIMARY KEY,
  title TEXT, artist TEXT, year INTEGER, genre TEXT,
  compilation INTEGER, formats TEXT, quality TEXT,
  track_count INTEGER, duration REAL,
  cover_path TEXT, cover_track INTEGER,
  added REAL, kind TEXT
);
CREATE INDEX IF NOT EXISTS albums_artist ON albums(artist);

CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
  kind UNINDEXED, ref UNINDEXED, title, artist, album,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);

-- Von Jürgen gesetzte Art eines Albums (solo, sampler, soundtrack); gilt auch für Spotify-Alben (sp:…).
CREATE TABLE IF NOT EXISTS album_kinds(id TEXT PRIMARY KEY, kind TEXT NOT NULL);

-- Eigene Unterkategorien (z. B. "Bravo Hits" unter Sampler) und welches Album dazu gehört
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS album_cats(album_id TEXT PRIMARY KEY, cat_id INTEGER NOT NULL);

-- MusicBrainz/Wikipedia/ListenBrainz-Antworten (nur App-Datenbank, nie in die Dateien)
CREATE TABLE IF NOT EXISTS mb_cache(key TEXT PRIMARY KEY, data TEXT, fetched REAL);

-- Gemeinsamer Zwischenspeicher für Antworten von Spotify und Tidal (für Mac und iPhone zusammen)
CREATE TABLE IF NOT EXISTS shared_cache(key TEXT PRIMARY KEY, data TEXT NOT NULL, fetched REAL NOT NULL);

-- Von MusicBrainz übernommene Album-Daten (Cover, Jahr, Liedtitel). Nur App-Datenbank.
CREATE TABLE IF NOT EXISTS album_mb(album_id TEXT PRIMARY KEY, data TEXT NOT NULL, applied REAL);

-- Lautheit je Datei, von ffmpeg gemessen (für Titel ohne ReplayGain-Tags). Nur App-Datenbank.
CREATE TABLE IF NOT EXISTS loudness(path TEXT PRIMARY KEY, mtime REAL, lufs REAL, peak REAL, error TEXT, measured REAL);

-- Dateien, die sich beim Einlesen nicht lesen ließen (für die Aufräumliste)
CREATE TABLE IF NOT EXISTS bad_files(path TEXT PRIMARY KEY, error TEXT, at REAL);

-- Gruppen doppelter Alben, die Jürgen als „so gewollt“ ausgeblendet hat (siehe duplicates.py)
CREATE TABLE IF NOT EXISTS dup_ignored(key TEXT PRIMARY KEY, at REAL);

-- Alben, die Jürgen als fertig getaggt ansieht: automatisch nach dem Speichern im Tag-Editor
-- (how='editor') oder von Hand markiert (how='hand'). Nur App-Datenbank.
CREATE TABLE IF NOT EXISTS album_tagged(album_id TEXT PRIMARY KEY, at REAL NOT NULL, how TEXT NOT NULL);

-- Eigene Titel (FLAC/MP3) in Spotify-Playlists (Jürgen 11.12.2026). Spotify kennt sie nicht, deshalb
-- merkt sich die App, hinter welchem Spotify-Titel sie stehen (after = Spotify-URI, '' = Anfang, '$end' = Ende).
CREATE TABLE IF NOT EXISTS playlist_local(
  id INTEGER PRIMARY KEY, playlist TEXT NOT NULL, path TEXT NOT NULL,
  after TEXT NOT NULL DEFAULT '', seq REAL NOT NULL, added REAL
);
CREATE INDEX IF NOT EXISTS playlist_local_pl ON playlist_local(playlist);

-- Mitwirkende je Datei (src = 'mb' von MusicBrainz, 'tag' aus den Datei-Tags; whole = am ganzen Album
-- beteiligt). Nur App-Datenbank, siehe credits.py.
CREATE TABLE IF NOT EXISTS credits(
  path TEXT NOT NULL, name TEXT NOT NULL, nkey TEXT NOT NULL, mbid TEXT,
  grp TEXT NOT NULL, role TEXT NOT NULL, whole INTEGER DEFAULT 0, src TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS credits_path ON credits(path);
CREATE INDEX IF NOT EXISTS credits_mbid ON credits(mbid);
CREATE INDEX IF NOT EXISTS credits_nkey ON credits(nkey);
-- Welche MusicBrainz-Aufnahme zu einer Datei gehört (recording leer = nicht gefunden)
CREATE TABLE IF NOT EXISTS track_mb(path TEXT PRIMARY KEY, sig TEXT NOT NULL, recording TEXT, fetched REAL NOT NULL);
-- Komposition je Datei (how = 'eigen' oder 'vorlage' = die Komposition, auf der sie beruht)
CREATE TABLE IF NOT EXISTS track_works(path TEXT NOT NULL, work TEXT NOT NULL, how TEXT NOT NULL, PRIMARY KEY(path, work));
CREATE INDEX IF NOT EXISTS track_works_work ON track_works(work);
-- Einstellungen der Oberfläche (Sortierung, Lautstärke, Farbschema …), für alle Geräte gleich
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated REAL);

-- Liedtexte und Übersetzungen, einmal geholt und dann aufbewahrt.
CREATE TABLE IF NOT EXISTS lyrics(
  key TEXT PRIMARY KEY, plain TEXT, synced TEXT, lang TEXT, source TEXT,
  de TEXT, instrumental INTEGER DEFAULT 0, fetched REAL
);
"""

_local = threading.local()
write_lock = threading.Lock()


def connect() -> sqlite3.Connection:
    con = getattr(_local, "con", None)
    if con is None:
        config.DATA_DIR.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(config.DATA_DIR / "bulldogbeats.db", timeout=30)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA synchronous=NORMAL")
        con.execute("PRAGMA foreign_keys=ON")
        _local.con = con
    return con


def init() -> None:
    con = connect()
    con.executescript(SCHEMA)
    cols = {r[1] for r in con.execute("PRAGMA table_info(albums)")}
    if "kind" not in cols:
        con.execute("ALTER TABLE albums ADD COLUMN kind TEXT")
    if "cover_v" not in cols:  # Stand des Covers, siehe scanner._cover_version
        con.execute("ALTER TABLE albums ADD COLUMN cover_v TEXT")
    tcols = {r[1] for r in con.execute("PRAGMA table_info(tracks)")}
    for c in ("rg_tg", "rg_tp", "rg_ag", "rg_ap"):  # ReplayGain aus den Tags (dB bzw. Spitze 0..1)
        if c not in tcols:
            con.execute(f"ALTER TABLE tracks ADD COLUMN {c} REAL")
    if "people" not in tcols:  # Komponist, Texter, Produzent … aus den Tags (JSON)
        con.execute("ALTER TABLE tracks ADD COLUMN people TEXT")
    con.commit()


@contextmanager
def writing():
    """Nur ein Schreibvorgang gleichzeitig (Einlesen läuft im Hintergrund)."""
    with write_lock:
        con = connect()
        try:
            yield con
            con.commit()
        except Exception:
            con.rollback()
            raise
