"""Eigene Kopie der MusicBrainz-Daten: Interpreten und Alben (ohne einzelne Ausgaben und Titel).

musicbrainz.org lehnt wegen Überlastung oft die meisten Anfragen ab. MusicBrainz stellt die Daten aber auch
gepackt bereit (JSON-Dumps, für private Nutzung kostenlos). Daraus entsteht data/musicbrainz.db; Interpreten,
Diskografien und die Albumsuche kommen dann sofort von dort. Neu geholt wird höchstens alle vier Wochen.

Herunterladen und Einlesen laufen als eigener Prozess mit niedrigster Priorität (python -m app.mblokal),
damit die Musik nicht stockt. Die alte Kopie gilt weiter, bis die neue vollständig ist.
"""
from __future__ import annotations

import hashlib
import json
import logging
import lzma
import os
import random
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import threading
import time
import uuid

import requests

from . import config
from .scanner import norm

log = logging.getLogger("bulldogbeats.mblokal")

URL = os.environ.get("MB_DUMP_URL", "https://data.metabrainz.org/pub/musicbrainz/data/json-dumps").rstrip("/")
DB = config.DATA_DIR / "musicbrainz.db"
TMP = config.DATA_DIR / "musicbrainz-neu"
STATE = config.DATA_DIR / "musicbrainz-kopie.json"
FILES = ("artist", "release-group")
MAX_AGE = 28 * 86400
NEED_FREE = 20 * 10**9
CHUNK = 1 << 20
VARIOUS = "89ad4ac3-39f7-470e-963a-56509c546377"
_local = threading.local()
_proc: subprocess.Popen | None = None
_start_lock = threading.Lock()


# ---------------------------------------------------------------- Lesen

def _con() -> sqlite3.Connection | None:
    """Verbindung zur Kopie, je Thread. Nach einem Austausch der Datei wird neu geöffnet."""
    try:
        st = DB.stat()
    except OSError:
        return None
    key = (st.st_ino, st.st_mtime_ns)
    if getattr(_local, "key", None) != key:
        if getattr(_local, "con", None):
            _local.con.close()
        _local.con = sqlite3.connect(f"file:{DB}?mode=ro&immutable=1", uri=True)
        _local.key = key
    return _local.con


def ready() -> bool:
    return _con() is not None


def _group(r) -> dict:
    """Ein Album in der Form der MusicBrainz-Schnittstelle."""
    return {"id": str(uuid.UUID(bytes=r[0])), "title": r[1], "first-release-date": r[2], "primary-type": r[3],
            "secondary-types": json.loads(r[4]) if r[4] else [], "artist-credit": json.loads(r[5]), "score": 100}


_COLS = "g.mbid, g.title, g.date, g.type, g.extra, g.credit"


def artists(name: str) -> list[dict]:
    """Interpreten mit genau diesem Namen (auch Zweitnamen), der bekannteste zuerst."""
    con, n = _con(), norm(name)
    if not con or not n:
        return []
    rows = con.execute("SELECT a.data, a.norm=? AS own, (SELECT COUNT(*) FROM by_artist b WHERE b.artist=a.mbid) AS n FROM artist a "
                       "WHERE a.id IN (SELECT artist FROM name WHERE norm=?) ORDER BY own DESC, n DESC LIMIT 30", (n, n))
    return [json.loads(r[0]) for r in rows]


def groups(artist_id: str) -> list[dict]:
    con = _con()
    if not con:
        return []
    return [_group(r) for r in con.execute(f"SELECT {_COLS} FROM by_artist b JOIN grp g ON g.id=b.grp WHERE b.artist=?",
                                           (uuid.UUID(artist_id).bytes,))]


def titled(title: str) -> list[dict]:
    """Sampler (Various Artists) mit genau diesem Titel."""
    con = _con()
    return [_group(r) for r in con.execute(f"SELECT {_COLS} FROM grp g WHERE g.norm=? AND EXISTS"
                                           "(SELECT 1 FROM by_artist b WHERE b.grp=g.id AND b.artist=?) LIMIT 50",
                                           (norm(title), uuid.UUID(VARIOUS).bytes))] if con else []


def samplers(words: list[str]) -> list[dict]:
    """Sampler (Various Artists), in deren Titel alle Wörter vorkommen."""
    con = _con()
    if not con or not words:
        return []
    q = " ".join(f'"{w}"' for w in words)
    return [_group(r) for r in con.execute(f"SELECT {_COLS} FROM sampler s JOIN grp g ON g.id=s.rowid WHERE sampler MATCH ? LIMIT 400", (q,))]


# ---------------------------------------------------------------- Zustand

def _read() -> dict:
    try:
        return json.loads(STATE.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def _write(**kw) -> None:
    s = {**_read(), **kw}
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(s, ensure_ascii=False), "utf-8")
    os.replace(tmp, STATE)


def state() -> dict:
    s = _read()
    s["ready"] = DB.exists()
    s["running"] = bool(_proc and _proc.poll() is None)
    s["size"] = DB.stat().st_size if s["ready"] else 0
    return s


def start() -> bool:
    global _proc
    with _start_lock:
        if _proc and _proc.poll() is None:
            return False
        _write(phase="Wird vorbereitet", done=0, total=0, error=None, since=time.time())
        _proc = subprocess.Popen([sys.executable, "-m", "app.mblokal"], cwd=str(config.Path(__file__).resolve().parents[1]))
    return True


def loop() -> None:
    """Fehlt die Kopie oder ist sie älter als vier Wochen: holen. Nach einem Fehler ein paar Stunden warten."""
    time.sleep(float(os.environ.get("MB_KOPIE_DELAY", "300")))
    while True:
        try:
            s = state()
            if not s["running"] and (not s["ready"] or time.time() - (s.get("loaded") or 0) > MAX_AGE):
                start()
                _proc.wait()
        except Exception as e:
            log.warning("MusicBrainz-Kopie: %s", e)
        time.sleep(6 * 3600 + random.random() * 3600)


# ---------------------------------------------------------------- Holen und Einlesen (eigener Prozess)

_http = requests.Session()
_http.headers["User-Agent"] = "BulldogBeats/1.0"


def _fetch(folder: str, name: str, want: str) -> "config.Path":
    """Datei holen; nach einem Abbruch geht es an derselben Stelle weiter. Danach Prüfsumme vergleichen."""
    path = TMP / folder / f"{name}.tar.xz"
    path.parent.mkdir(parents=True, exist_ok=True)
    label = "Interpreten" if name == "artist" else "Alben"
    for attempt in range(8):
        have = path.stat().st_size if path.exists() else 0
        try:
            with _http.get(f"{URL}/{folder}/{path.name}", headers={"Range": f"bytes={have}-"} if have else {}, stream=True, timeout=(15, 60)) as r:
                if r.status_code != 416:  # 416: schon vollständig
                    r.raise_for_status()
                    if r.status_code != 206:
                        have = 0
                    total, seen = have + int(r.headers.get("Content-Length") or 0), 0.0
                    with open(path, "ab" if have else "wb") as f:
                        for chunk in r.iter_content(CHUNK):
                            f.write(chunk)
                            have += len(chunk)
                            if time.monotonic() - seen > 3:
                                seen = time.monotonic()
                                _write(phase=f"{label} werden heruntergeladen", done=have, total=total)
                    if have < total:
                        raise requests.ConnectionError("Verbindung abgebrochen")
        except requests.RequestException as e:
            if attempt == 7:
                raise
            log.info("%s: %s, neuer Versuch", path.name, e)
            time.sleep(min(300, 10 * 2 ** attempt))
            continue
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while b := f.read(1 << 20):
                h.update(b)
        if h.hexdigest() == want:
            return path
        path.unlink()
        log.warning("%s: Prüfsumme stimmt nicht, wird neu geholt", path.name)
        if attempt >= 2:
            break
    raise RuntimeError(f"{path.name} kam beschädigt an")


def _lines(path, name: str):
    """Die Einträge einer gepackten Datei der Reihe nach, ohne sie auszupacken."""
    label = "Interpreten" if name == "artist" else "Alben"
    size, seen, found = path.stat().st_size, 0.0, False
    with open(path, "rb") as raw, lzma.open(raw) as xz, tarfile.open(fileobj=xz, mode="r|") as tar:
        for m in tar:
            if not m.isfile() or m.name.removeprefix("./") != f"mbdump/{name}":
                continue
            found = True
            for line in tar.extractfile(m):
                if line.strip():
                    yield json.loads(line)
                if time.monotonic() - seen > 3:
                    seen = time.monotonic()
                    _write(phase=f"{label} werden eingelesen", done=raw.tell(), total=size)
    if not found:
        raise RuntimeError(f"{path.name} enthält nicht die erwarteten Daten")


def _artist_row(a: dict) -> dict:
    links = [{"type": r["type"], "url": {"resource": r["url"]["resource"]}} for r in a.get("relations") or []
             if r.get("type") in ("wikidata", "wikipedia") and (r.get("url") or {}).get("resource")]
    out = {k: a.get(k) for k in ("id", "name", "sort-name", "type", "country", "disambiguation")}
    life = a.get("life-span") or {}
    return {**out, "area": {"name": (a.get("area") or {}).get("name")}, "life-span": {"begin": life.get("begin"), "end": life.get("end")},
            "genres": [{"name": g["name"], "count": g.get("count", 0)} for g in a.get("genres") or []], "relations": links}


def build(paths: dict, out) -> tuple[int, int]:
    """Aus den beiden gepackten Dateien eine neue Datenbank `out` anlegen."""
    out.unlink(missing_ok=True)
    con = sqlite3.connect(out)
    con.executescript("""PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-100000;
        CREATE TABLE artist(id INTEGER PRIMARY KEY, mbid BLOB, norm TEXT, data TEXT);
        CREATE TABLE name(norm TEXT, artist INTEGER);
        CREATE TABLE grp(id INTEGER PRIMARY KEY, mbid BLOB, title TEXT, norm TEXT, date TEXT, type TEXT, extra TEXT, credit TEXT);
        CREATE TABLE by_artist(artist BLOB, grp INTEGER);
        CREATE VIRTUAL TABLE sampler USING fts5(title, content='');""")
    dump = lambda v: json.dumps(v, ensure_ascii=False, separators=(",", ":"))
    na = 0
    for na, a in enumerate(_lines(paths["artist"], "artist"), 1):
        con.execute("INSERT INTO artist VALUES(?,?,?,?)", (na, uuid.UUID(a["id"]).bytes, norm(a["name"]), dump(_artist_row(a))))
        names = {norm(a["name"]), *(norm(x.get("name")) for x in a.get("aliases") or [])} - {""}
        con.executemany("INSERT INTO name VALUES(?,?)", [(n, na) for n in names])
    ng = 0
    for ng, g in enumerate(_lines(paths["release-group"], "release-group"), 1):
        credit = [{"name": c.get("name"), "joinphrase": c.get("joinphrase") or "",
                   "artist": {k: (c.get("artist") or {}).get(k) for k in ("id", "name", "sort-name")}} for c in g.get("artist-credit") or []]
        extra = g.get("secondary-types") or []
        con.execute("INSERT INTO grp VALUES(?,?,?,?,?,?,?,?)", (ng, uuid.UUID(g["id"]).bytes, g.get("title"), norm(g.get("title")),
                    g.get("first-release-date"), g.get("primary-type"), dump(extra) if extra else None, dump(credit)))
        ids = {c["artist"]["id"] for c in credit if c["artist"]["id"]}
        con.executemany("INSERT INTO by_artist VALUES(?,?)", [(uuid.UUID(i).bytes, ng) for i in ids])
        if VARIOUS in ids:
            con.execute("INSERT INTO sampler(rowid, title) VALUES(?,?)", (ng, norm(g.get("title"))))
    if not na or not ng:
        raise RuntimeError("Die heruntergeladenen Daten sind leer")
    _write(phase="Verzeichnis wird angelegt", done=0, total=0)
    con.executescript("""CREATE INDEX name_norm ON name(norm); CREATE INDEX grp_norm ON grp(norm);
        CREATE INDEX by_artist_a ON by_artist(artist, grp);""")
    con.commit()
    con.close()
    return na, ng


def load() -> None:
    TMP.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(TMP).free < NEED_FREE:
        raise RuntimeError("Auf der Systemplatte sind weniger als 20 GB frei")
    r = _http.get(f"{URL}/LATEST", timeout=30)
    r.raise_for_status()
    folder = r.text.strip().strip("/")
    if not folder.replace("-", "").isdigit():
        raise RuntimeError("MusicBrainz meldet keinen gültigen Datenstand")
    if DB.exists() and _read().get("folder") == folder:
        _write(loaded=time.time())
        return
    for old in TMP.iterdir():  # Reste eines früheren Datenstands
        if old.name != folder:
            shutil.rmtree(old) if old.is_dir() else old.unlink()
    r = _http.get(f"{URL}/{folder}/SHA256SUMS", timeout=30)
    r.raise_for_status()
    sums = {p[1].lstrip("*"): p[0] for p in (line.split() for line in r.text.splitlines()) if len(p) == 2}
    paths = {n: _fetch(folder, n, sums[f"{n}.tar.xz"]) for n in FILES}
    new = TMP / "musicbrainz.db"
    na, ng = build(paths, new)
    os.replace(new, DB)
    _write(folder=folder, loaded=time.time(), artists=na, groups=ng)
    shutil.rmtree(TMP, ignore_errors=True)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        os.nice(19)
    except OSError:
        pass
    try:
        load()
        _write(phase=None, error=None)
    except Exception as e:  # noqa: BLE001
        log.exception("MusicBrainz-Kopie")
        text = "Keine Verbindung zu MusicBrainz" if isinstance(e, requests.RequestException) else str(e)
        _write(phase=None, error=text, failed=time.time())
        sys.exit(1)
