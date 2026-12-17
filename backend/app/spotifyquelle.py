"""Spotify-Quelle: eigene Titel als Kopie in einen Ordner legen, den die Spotify-App am Mac
als Quelle für „Lokale Dateien“ nutzt (Jürgen 17.12.2026).

So lassen sich Titel, die es nur in der eigenen Sammlung gibt, in Spotify-Playlists einbauen
und mit der Playlist aufs iPhone laden (dort dann auch unterwegs abspielbar).

Wichtig: Es wird immer KOPIERT, nie verschoben. Die Originale bleiben unberührt. Gelöscht wird
nur in diesem Ordner und nur, was die App selbst hineinkopiert hat.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Callable

from . import config, db, tagwrite

log = logging.getLogger("bulldogbeats.spotifyquelle")

# Im Container immer hier; auf dem Server steht der Ordner in .env (SPOTIFY_QUELLE).
DIR = Path(os.environ.get("SPOTIFY_QUELLE_DIR", "/spotify-quelle"))
HOST_DIR = os.environ.get("SPOTIFY_QUELLE_HOST", "")
FORMATS = ("flac", "mp3")
_META_FMT = "spotify_quelle_format"

SCHEMA = """
CREATE TABLE IF NOT EXISTS spotify_quelle(
  path TEXT PRIMARY KEY,      -- Original in der Sammlung
  file TEXT NOT NULL,         -- Name der Kopie im Spotify-Ordner
  format TEXT NOT NULL,       -- flac oder mp3
  size INTEGER, copied REAL
);
"""


def init() -> None:
    con = db.connect()
    con.executescript(SCHEMA)
    con.commit()


def enabled() -> bool:
    return bool(HOST_DIR) and DIR.is_dir() and os.access(DIR, os.W_OK)


def get_format() -> str:
    r = db.connect().execute("SELECT value FROM meta WHERE key=?", (_META_FMT,)).fetchone()
    return r[0] if r and r[0] in FORMATS else "flac"


def set_format(fmt: str) -> None:
    if fmt not in FORMATS:
        raise ValueError("Format flac oder mp3")
    with db.writing() as w:
        w.execute("INSERT OR REPLACE INTO meta VALUES(?,?)", (_META_FMT, fmt))


def _clean(s: str) -> str:
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", s or "")
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s[:90] or "Unbekannt"


def _name(t, ext: str) -> str:
    return f"{_clean(t['artist'] or t['albumartist'])} - {_clean(t['title'])}.{ext}"


def _has_picture(path: str) -> bool:
    try:
        if path.lower().endswith(".flac"):
            from mutagen.flac import FLAC
            return bool(FLAC(path).pictures)
        from mutagen.id3 import ID3
        return bool(ID3(path).getall("APIC"))
    except Exception:
        return False


def status() -> dict:
    con = db.connect()
    rows = con.execute(
        "SELECT q.path, q.file, q.format, q.size, q.copied, t.id, t.title, t.artist, t.album, t.album_id, t.duration "
        "FROM spotify_quelle q LEFT JOIN tracks t ON t.path=q.path ORDER BY q.copied DESC").fetchall()
    files = []
    for r in rows:
        files.append({"file": r["file"], "format": r["format"], "size": r["size"], "copied": r["copied"],
                      "track": r["id"], "title": r["title"], "artist": r["artist"], "album": r["album"],
                      "album_id": r["album_id"], "duration": r["duration"],
                      "exists": (DIR / r["file"]).exists()})
    return {"enabled": enabled(), "host_dir": HOST_DIR, "format": get_format(), "files": files}


def track_ids() -> list[int]:
    return [r[0] for r in db.connect().execute(
        "SELECT t.id FROM spotify_quelle q JOIN tracks t ON t.path=q.path")]


def copy(track_id: int, cover: Callable[[str], bytes | None] | None = None) -> dict:
    """Legt eine Kopie des Titels in den Spotify-Ordner. Gibt den Eintrag zurück."""
    if not enabled():
        raise RuntimeError("Kein Spotify-Ordner eingerichtet (SPOTIFY_QUELLE in .env)")
    con = db.connect()
    t = con.execute("SELECT * FROM tracks WHERE id=?", (track_id,)).fetchone()
    if not t:
        raise LookupError("Titel nicht gefunden")
    src = t["path"]
    if not os.path.exists(src):
        raise LookupError("Datei nicht mehr vorhanden")
    fmt = get_format()
    if t["format"] == "MP3":
        fmt = "mp3"  # MP3 bleibt MP3, nie hochrechnen
    old = con.execute("SELECT file, format FROM spotify_quelle WHERE path=?", (src,)).fetchone()
    if old and old["format"] == fmt and (DIR / old["file"]).exists():
        return {"file": old["file"], "format": fmt, "new": False}

    name = _name(t, fmt)
    dest = DIR / name
    n = 2
    while dest.exists() and not (old and old["file"] == dest.name):
        dest = DIR / f"{name[:-len(fmt) - 1]} ({n}).{fmt}"
        n += 1
    tmp = DIR / f".{dest.name}.teil"
    try:
        if fmt == "flac" or t["format"] == "MP3":
            shutil.copyfile(src, tmp)  # kopieren, nie verschieben
        else:
            cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y", "-i", src,
                   "-map", "0:a:0", "-map", "0:v?", "-c:a", "libmp3lame", "-b:a", "320k",
                   "-c:v", "copy", "-disposition:v", "attached_pic", "-id3v2_version", "3",
                   "-map_metadata", "0", "-f", "mp3", str(tmp)]
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
            if p.returncode != 0:
                raise RuntimeError("Umwandeln in MP3 fehlgeschlagen: " + (p.stderr.strip().splitlines() or ["?"])[-1])
        # Ohne eingebettetes Bild zeigt Spotify kein Cover: Albumcover in die Kopie schreiben.
        if cover and not _has_picture(str(tmp)):
            try:
                jpeg = cover(t["album_id"])
                if jpeg:
                    from PIL import Image
                    import io
                    w, h = Image.open(io.BytesIO(jpeg)).size
                    tagwrite.set_picture(str(tmp), "FLAC" if fmt == "flac" else "MP3", jpeg, w, h)
            except Exception as e:  # Cover ist nett, aber kein Grund zum Abbruch
                log.warning("Cover für %s nicht eingebettet: %s", dest.name, e)
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            tmp.unlink()
    if old and old["file"] != dest.name and (DIR / old["file"]).exists():
        (DIR / old["file"]).unlink()  # alte Kopie (anderes Format) ersetzen
    with db.writing() as w:
        w.execute("INSERT OR REPLACE INTO spotify_quelle VALUES(?,?,?,?,?)",
                  (src, dest.name, fmt, dest.stat().st_size, time.time()))
    log.info("Für Spotify kopiert: %s", dest.name)
    return {"file": dest.name, "format": fmt, "new": True}


def remove(track_id: int | None = None, file: str | None = None) -> bool:
    """Löscht nur die Kopie im Spotify-Ordner, nie das Original."""
    con = db.connect()
    if file:
        r = con.execute("SELECT path, file FROM spotify_quelle WHERE file=?", (file,)).fetchone()
    else:
        r = con.execute("SELECT q.path, q.file FROM spotify_quelle q JOIN tracks t ON t.path=q.path WHERE t.id=?",
                        (track_id,)).fetchone()
    if not r:
        return False
    f = DIR / r["file"]
    if f.parent == DIR and f.exists():
        f.unlink()
    with db.writing() as w:
        w.execute("DELETE FROM spotify_quelle WHERE path=?", (r["path"],))
    return True


def copy_playlist_tracks(cover: Callable[[str], bytes | None] | None = None) -> int:
    """Alle eigenen Titel, die in Playlists stehen, aber noch nicht im Spotify-Ordner liegen, kopieren."""
    if not enabled():
        return 0
    con = db.connect()
    try:
        ids = [r[0] for r in con.execute(
            "SELECT DISTINCT t.id FROM playlist_local p JOIN tracks t ON t.path=p.path "
            "WHERE p.path NOT IN (SELECT path FROM spotify_quelle)")]
    except Exception:
        return 0
    n = 0
    for tid in ids:
        try:
            copy(tid, cover)
            n += 1
        except Exception as e:
            log.warning("Playlist-Titel %s nicht kopiert: %s", tid, e)
    return n


def loop(cover: Callable[[str], bytes | None] | None = None) -> None:
    """Holt Titel nach, die schon vor dem Einrichten des Ordners in Playlists standen."""
    time.sleep(30)
    while True:
        try:
            n = copy_playlist_tracks(cover)
            if n:
                log.info("%d Playlist-Titel in den Spotify-Ordner kopiert", n)
        except Exception as e:
            log.warning("Spotify-Ordner nachholen: %s", e)
        time.sleep(600)
