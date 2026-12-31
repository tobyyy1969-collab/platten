"""Eigene Kopie der MusicBrainz-Daten: Interpreten, Alben, Ausgaben mit Titeln, Mitwirkende und Kompositionen.

musicbrainz.org lehnt wegen Überlastung oft die meisten Anfragen ab. MusicBrainz stellt die Daten aber auch
gepackt bereit (JSON-Dumps, für private Nutzung kostenlos). Daraus entsteht data/musicbrainz.db; Interpreten,
Diskografien, Albumsuche, Label, Titellisten, Mitwirkende und Fassungen kommen dann sofort von dort. Neu geholt
wird höchstens alle vier Wochen (rund 28 GB, das Einlesen dauert ein paar Stunden).

Herunterladen und Einlesen laufen als eigener Prozess mit niedrigster Priorität (python -m app.mblokal),
damit die Musik nicht stockt. Die alte Kopie gilt weiter, bis die neue vollständig ist.
"""
from __future__ import annotations

import hashlib
import json
import logging
import lzma
import multiprocessing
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
import zlib
from array import array
from itertools import islice

import orjson
import requests

from . import config
from .scanner import norm

log = logging.getLogger("bulldogbeats.mblokal")

URL = os.environ.get("MB_DUMP_URL", "https://data.metabrainz.org/pub/musicbrainz/data/json-dumps").rstrip("/")
DB = config.DATA_DIR / "musicbrainz.db"
TMP = config.DATA_DIR / "musicbrainz-neu"
STATE = config.DATA_DIR / "musicbrainz-kopie.json"
FILES = ("artist", "release-group", "work", "recording", "release")
LABELS = {"artist": "Interpreten", "release-group": "Alben", "work": "Kompositionen", "recording": "Einzelaufnahmen", "release": "Ausgaben und Titel"}
VERSION = 2  # 2: mit Ausgaben, Titeln, Mitwirkenden und Kompositionen
MAX_AGE = 28 * 86400
NEED_FREE = int(os.environ.get("MB_KOPIE_FREI_GB", "70")) * 10**9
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
        _local.full = _local.con.execute("PRAGMA user_version").fetchone()[0] >= 2
    return _local.con


def ready() -> bool:
    return _con() is not None


def full() -> bool:
    """Stehen auch Ausgaben, Titel, Mitwirkende und Kompositionen in der Kopie?"""
    return _con() is not None and _local.full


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


def _hex(b: bytes) -> str:
    return str(uuid.UUID(bytes=b))


def _credit(text: str) -> list[dict]:
    return [{"name": n, "joinphrase": j, "artist": {"id": i, "name": a, "sort-name": s}} for n, j, i, a, s in json.loads(text)]


def _rels(text: str | None) -> list[dict]:
    return [{"target-type": "artist", "type": k, "attributes": at, "artist": {"name": n, "id": i}} for k, at, n, i in json.loads(text)] if text else []


def releases(rg: str) -> list[dict]:
    """Alle Ausgaben eines Albums, ohne Titel."""
    rows = _con().execute("SELECT r.mbid, r.date, r.status, r.tracks, r.front, r.label FROM grp g JOIN rel r ON r.grp=g.id WHERE g.mbid=?",
                          (uuid.UUID(rg).bytes,)) if full() else []
    return [{"id": _hex(r[0]), "date": r[1], "status": r[2], "tracks": r[3], "front": bool(r[4]), "label": r[5]} for r in rows]


def release(rg: str, rid: str) -> dict | None:
    """Eine Ausgabe mit Titeln, Mitwirkenden und Kompositionen in der Form der MusicBrainz-Schnittstelle."""
    r = _con().execute("SELECT r.title, r.date, r.country, r.front, r.people, r.list FROM grp g JOIN rel r ON r.grp=g.id WHERE g.mbid=? AND r.mbid=?",
                       (uuid.UUID(rg).bytes, uuid.UUID(rid).bytes)).fetchone() if full() else None
    if not r:
        return None
    media = []
    for tracks in json.loads(zlib.decompress(r[5])):
        out = []
        for pos, n, title, length, credit in tracks:
            rec = recording(n)
            out.append({"position": pos, "title": title or rec["title"], "length": length or rec["length"], "recording": rec,
                        "artist-credit": _credit(credit) if credit else rec["artist-credit"]})
        media.append({"tracks": out})
    return {"id": rid, "title": r[0], "date": r[1], "country": r[2], "cover-art-archive": {"front": bool(r[3])}, "relations": _rels(r[4]), "media": media}


def recording(n: int) -> dict:
    """Aufnahme mit Beteiligten und Kompositionen (`n`: Nummer in der Kopie)."""
    con = _con()
    mbid, title, length, date, credit, people = con.execute("SELECT mbid, title, length, date, credit, people FROM rec WHERE id=?", (n,)).fetchone()
    works = [{"target-type": "work", "attributes": json.loads(at) if at else [], "work": {
        "id": _hex(wid), "title": wt, "relations": _rels(wp) + [
            {"target-type": "work", "type": "other version", "direction": "backward", "attributes": ba, "work": {"id": bi, "title": bt}}
            for bi, bt, ba in (json.loads(based) if based else [])]}}
        for at, wid, wt, wp, based in con.execute("SELECT p.attrs, w.mbid, w.title, w.people, w.based FROM rec_work p JOIN work w ON w.id=p.work WHERE p.rec=?", (n,))]
    return {"id": _hex(mbid), "title": title, "length": length, "first-release-date": date, "artist-credit": _credit(credit), "relations": _rels(people) + works}


def songs(artist: str, title_key: str) -> list[dict]:
    """Aufnahmen eines Interpreten mit diesem Titel (`title_key`: siehe credits.title_key), ohne Beteiligte."""
    if not full() or not title_key:
        return []
    keys = [_song_key(title_key, a["id"]) for a in artists(artist)]
    rows = _con().execute(f"SELECT DISTINCT r.id, r.title, r.length, r.date, r.live FROM song s JOIN rec r ON r.id=s.rec WHERE s.k IN ({','.join('?' * len(keys))}) LIMIT 2000", keys)
    return [{"n": r[0], "title": r[1], "length": r[2], "first-release-date": r[3], "live": bool(r[4])} for r in rows]


def versions(wid: str) -> tuple[list[dict], int] | None:
    """Aufnahmen einer Komposition und ihre Gesamtzahl. None, wenn die Komposition nicht in der Kopie steht."""
    w = _con().execute("SELECT id FROM work WHERE mbid=?", (uuid.UUID(wid).bytes,)).fetchone() if full() else None
    if not w:
        return None
    total = _con().execute("SELECT COUNT(*) FROM work_rec WHERE work=?", w).fetchone()[0]
    rows = _con().execute("SELECT r.title, r.date, r.credit, p.attrs FROM work_rec p JOIN rec r ON r.id=p.rec WHERE p.work=? LIMIT 20000", w)
    return [{"title": t, "first-release-date": d, "artist-credit": _credit(c), "relations": [
        {"work": {"id": wid}, "attributes": json.loads(at) if at else []}]} for t, d, c, at in rows], total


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
    s["ready"], s["full"] = DB.exists(), full()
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
            if not s["running"] and (not s["full"] or time.time() - (s.get("loaded") or 0) > MAX_AGE):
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
    label = LABELS[name]
    tries, bad = 0, 0
    while True:
        have = begin = path.stat().st_size if path.exists() else 0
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
            # Stundenlange Downloads brechen öfter ab: nur Versuche ohne Fortschritt zählen
            tries = 0 if path.exists() and path.stat().st_size - begin > 50 * 10**6 else tries + 1
            if tries >= 8:
                raise
            log.info("%s: %s, neuer Versuch", path.name, e)
            time.sleep(min(300, 10 * 2 ** tries))
            continue
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while b := f.read(1 << 20):
                h.update(b)
        if h.hexdigest() == want:
            return path
        path.unlink()
        log.warning("%s: Prüfsumme stimmt nicht, wird neu geholt", path.name)
        bad += 1
        if bad >= 3:
            break
    raise RuntimeError(f"{path.name} kam beschädigt an")


def _raw(path, name: str):
    """Die Zeilen einer gepackten Datei der Reihe nach, ohne sie auszupacken."""
    label = LABELS[name]
    size, seen, found = path.stat().st_size, 0.0, False
    with open(path, "rb") as raw, lzma.open(raw) as xz, tarfile.open(fileobj=xz, mode="r|") as tar:
        for m in tar:
            if not m.isfile() or m.name.removeprefix("./") != f"mbdump/{name}":
                continue
            found = True
            for line in tar.extractfile(m):
                if line.strip():
                    yield line
                if time.monotonic() - seen > 3:
                    seen = time.monotonic()
                    _write(phase=f"{label} werden eingelesen", done=raw.tell(), total=size)
    if not found:
        raise RuntimeError(f"{path.name} enthält nicht die erwarteten Daten")


def _lines(path, name: str):
    return map(orjson.loads, _raw(path, name))


class _Ids:
    """Kennung (16 Bytes) → laufende Nummer, sparsam im Speicher: 12 Bytes je Platz statt gut 100 in einem dict."""

    def __init__(self, bits: int = 16):
        self.n = 0
        self._alloc(bits)

    def _alloc(self, bits: int) -> None:
        self.mask = (1 << bits) - 1
        self.keys, self.vals = array("Q", bytes(8 << bits)), array("I", bytes(4 << bits))

    def _slot(self, k: int) -> int:
        i, keys, mask = k & self.mask, self.keys, self.mask
        while keys[i] and keys[i] != k:
            i = (i + 1) & mask
        return i

    def get(self, b: bytes) -> int:
        """Nummer oder 0."""
        return self.vals[self._slot(int.from_bytes(b[8:]) or 1)]

    def add(self, b: bytes) -> tuple[int, bool]:
        """Nummer und ob sie neu ist."""
        k = int.from_bytes(b[8:]) or 1
        i = self._slot(k)
        if self.vals[i]:
            return self.vals[i], False
        self.n += 1
        self.keys[i], self.vals[i] = k, self.n
        if self.n * 10 > (self.mask + 1) * 7:
            old = self.keys, self.vals
            self._alloc((self.mask + 1).bit_length())
            for k, v in zip(*old):
                if v:
                    i = self._slot(k)
                    self.keys[i], self.vals[i] = k, v
        return self.n, True


def _dump(v) -> str:
    return orjson.dumps(v).decode()


def _bytes(mbid: str) -> bytes:
    return bytes.fromhex(mbid.replace("-", ""))


def _song_key(title_key: str, artist_id: str) -> int:
    return int.from_bytes(hashlib.blake2b(f"{title_key}|{artist_id}".encode(), digest_size=8).digest(), signed=True)


def _short_credit(ac: list | None) -> str:
    return _dump([[c.get("name"), c.get("joinphrase") or "", *((c.get("artist") or {}).get(k) for k in ("id", "name", "sort-name"))] for c in ac or []])


def _short_people(relations: list | None) -> str | None:
    out = [[r["type"], r.get("attributes") or [], r["artist"].get("name"), r["artist"].get("id")]
           for r in relations or [] if r.get("target-type") == "artist" and r.get("artist")]
    return _dump(out) if out else None


def _short_rec(r: dict) -> tuple:
    """Aufnahme als Zeile, dazu Suchschlüssel und Kompositionen."""
    from .credits import _LIVE, title_key
    credit, key = r.get("artist-credit") or [], title_key(r.get("title"))
    keys = {_song_key(key, c["artist"]["id"]) for c in credit if (c.get("artist") or {}).get("id")} if key and not r.get("video") else ()
    works = [(_bytes(x["work"]["id"]), _dump(x["attributes"]) if x.get("attributes") else None)
             for x in r.get("relations") or [] if x.get("target-type") == "work" and x.get("work")] if not r.get("video") else []
    live = bool(_LIVE.search(f"{r.get('title')} {r.get('disambiguation') or ''}"))
    return (_bytes(r["id"]), r.get("title"), r.get("length"), r.get("first-release-date"), _short_credit(credit),
            _short_people(r.get("relations")), live), keys, works


def _short_release(r: dict) -> tuple:
    recs, media, count = [], [], 0
    for m in r.get("media") or []:
        tracks = []
        count += m.get("track-count") or len(m.get("tracks") or [])
        for t in m.get("tracks") or []:
            rec = t.get("recording")
            if not rec or not rec.get("id"):
                continue
            row = _short_rec(rec)
            credit = _short_credit(t.get("artist-credit"))
            tracks.append([t.get("position"), len(recs), t.get("title") if t.get("title") != rec.get("title") else None,
                           t.get("length"), credit if credit not in ("[]", row[0][4]) else None])
            recs.append(row)
        media.append(tracks)
    label = next((x["label"]["name"] for x in r.get("label-info") or [] if x.get("label")), None)
    return (_bytes(r["id"]), _bytes(r["release-group"]["id"]), r.get("title"), r.get("date"), r.get("status"), r.get("country"),
            bool((r.get("cover-art-archive") or {}).get("front")), label, count, _short_people(r.get("relations"))), recs, media


def _shrink(lines: list[bytes]) -> list[tuple]:
    return [_short_release(orjson.loads(x)) for x in lines]


def _shrunk(lines, workers: int = 2):
    """Ausgaben in zwei Helfern eindampfen; höchstens acht Pakete gleichzeitig unterwegs, damit der Speicher klein bleibt."""
    slots = threading.Semaphore(8)

    def packs():
        while pack := list(islice(lines, 200)):
            slots.acquire()
            yield pack
    with multiprocessing.get_context("spawn").Pool(workers, _calm) as pool:
        for part in pool.imap(_shrink, packs()):
            slots.release()
            yield from part


def _calm() -> None:
    try:
        os.nice(19 - os.nice(0))
    except OSError:
        pass


def _artist_row(a: dict) -> dict:
    links = [{"type": r["type"], "url": {"resource": r["url"]["resource"]}} for r in a.get("relations") or []
             if r.get("type") in ("wikidata", "wikipedia") and (r.get("url") or {}).get("resource")]
    out = {k: a.get(k) for k in ("id", "name", "sort-name", "type", "country", "disambiguation")}
    life = a.get("life-span") or {}
    return {**out, "area": {"name": (a.get("area") or {}).get("name")}, "life-span": {"begin": life.get("begin"), "end": life.get("end")},
            "genres": [{"name": g["name"], "count": g.get("count", 0)} for g in a.get("genres") or []], "relations": links}


def _build_songs(con, paths: dict, groups: _Ids) -> tuple[int, int]:
    """Kompositionen, Aufnahmen und Ausgaben. Gibt die Zahl der Ausgaben und Aufnahmen zurück."""
    con.executescript("""
        CREATE TABLE work(id INTEGER PRIMARY KEY, mbid BLOB, title TEXT, people TEXT, based TEXT);
        CREATE TABLE rec(id INTEGER PRIMARY KEY, mbid BLOB, title TEXT, length INTEGER, date TEXT, credit TEXT, people TEXT, live INTEGER);
        CREATE TABLE rel(id INTEGER PRIMARY KEY, mbid BLOB, grp INTEGER, title TEXT, date TEXT, status TEXT, country TEXT, front INTEGER,
                         label TEXT, tracks INTEGER, people TEXT, list BLOB);
        CREATE TABLE stage.song(k INTEGER, rec INTEGER);
        CREATE TABLE stage.perf(rec INTEGER, work INTEGER, attrs TEXT);
        CREATE TABLE song(k INTEGER, rec INTEGER, PRIMARY KEY(k, rec)) WITHOUT ROWID;
        CREATE TABLE rec_work(rec INTEGER, work INTEGER, attrs TEXT, PRIMARY KEY(rec, work)) WITHOUT ROWID;
        CREATE TABLE work_rec(work INTEGER, rec INTEGER, attrs TEXT, PRIMARY KEY(work, rec)) WITHOUT ROWID;""")
    works, recs = _Ids(), _Ids()
    for w in _lines(paths["work"], "work"):
        n, _ = works.add(_bytes(w["id"]))
        based = [[x["work"]["id"], x["work"].get("title"), x.get("attributes") or []] for x in w.get("relations") or []
                 if x.get("target-type") == "work" and x.get("work") and x.get("type") == "other version" and x.get("direction") == "backward"]
        con.execute("INSERT OR IGNORE INTO work VALUES(?,?,?,?,?)", (n, _bytes(w["id"]), w.get("title"), _short_people(w.get("relations")), _dump(based) if based else None))

    def add(row: tuple) -> int:
        rec, keys, played = row
        n, new = recs.add(rec[0])
        if new:
            con.execute("INSERT INTO rec VALUES(?,?,?,?,?,?,?,?)", (n, *rec))
            con.executemany("INSERT INTO stage.song VALUES(?,?)", [(k, n) for k in keys])
            con.executemany("INSERT INTO stage.perf VALUES(?,?,?)", [(n, wn, at) for wid, at in played if (wn := works.get(wid))])
        return n

    for r in _lines(paths["recording"], "recording"):
        add(_short_rec(r))
    nr = 0
    for nr, (rel, rows, media) in enumerate(_shrunk(_raw(paths["release"], "release")), 1):
        ns = [add(x) for x in rows]
        for tracks in media:
            for t in tracks:
                t[1] = ns[t[1]]
        con.execute("INSERT INTO rel VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (nr, rel[0], groups.get(rel[1]), *rel[2:], zlib.compress(orjson.dumps(media), 6)))
    if not works.n or not nr:
        raise RuntimeError("Die heruntergeladenen Daten sind leer")
    _write(phase="Verzeichnis der Titel wird angelegt", done=0, total=0)
    con.executescript("""INSERT OR IGNORE INTO song SELECT k, rec FROM stage.song ORDER BY k, rec;
        INSERT OR IGNORE INTO rec_work SELECT rec, work, attrs FROM stage.perf ORDER BY rec, work;
        INSERT OR IGNORE INTO work_rec SELECT work, rec, attrs FROM stage.perf ORDER BY work, rec;
        CREATE INDEX work_mbid ON work(mbid); CREATE INDEX rel_grp ON rel(grp); CREATE INDEX grp_mbid ON grp(mbid);""")
    con.execute(f"PRAGMA user_version={VERSION}")
    return nr, recs.n


def build(paths: dict, out) -> dict:
    """Aus den gepackten Dateien eine neue Datenbank `out` anlegen."""
    stage = out.with_name("zwischen.db")
    out.unlink(missing_ok=True)
    stage.unlink(missing_ok=True)
    os.environ["SQLITE_TMPDIR"] = str(out.parent)  # große Sortierungen auf der Datenplatte
    con = sqlite3.connect(out)
    con.execute("ATTACH ? AS stage", (str(stage),))
    con.executescript("""PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-100000;
        PRAGMA stage.journal_mode=OFF; PRAGMA stage.synchronous=OFF;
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
    ng, ids_of = 0, _Ids()
    for ng, g in enumerate(_lines(paths["release-group"], "release-group"), 1):
        credit = [{"name": c.get("name"), "joinphrase": c.get("joinphrase") or "",
                   "artist": {k: (c.get("artist") or {}).get(k) for k in ("id", "name", "sort-name")}} for c in g.get("artist-credit") or []]
        extra = g.get("secondary-types") or []
        if ids_of.add(_bytes(g["id"]))[0] != ng:
            raise RuntimeError("Die heruntergeladenen Daten enthalten Alben doppelt")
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
    nr, nt = _build_songs(con, paths, ids_of)
    con.commit()
    con.close()
    stage.unlink(missing_ok=True)
    return {"artists": na, "groups": ng, "releases": nr, "recordings": nt}


def _folder() -> tuple[str, str]:
    """Datenstand und seine Prüfsummen. Ein angefangener Stand wird zu Ende geholt, solange MusicBrainz ihn noch anbietet."""
    r = _http.get(f"{URL}/LATEST", timeout=30)
    r.raise_for_status()
    for folder in [*(p.name for p in TMP.iterdir() if (p / "release.tar.xz").exists()), r.text.strip().strip("/")]:
        if folder.replace("-", "").isdigit():
            s = _http.get(f"{URL}/{folder}/SHA256SUMS", timeout=30)
            if s.ok:
                return folder, s.text
    raise RuntimeError("MusicBrainz meldet keinen gültigen Datenstand")


def load() -> None:
    TMP.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(TMP).free < NEED_FREE:
        raise RuntimeError("Auf der Systemplatte sind weniger als 70 GB frei")
    folder, listing = _folder()
    if full() and _read().get("folder") == folder:
        _write(loaded=time.time())
        return
    for old in TMP.iterdir():  # Reste eines früheren Datenstands
        if old.name != folder:
            shutil.rmtree(old) if old.is_dir() else old.unlink()
    sums = {p[1].lstrip("*"): p[0] for p in (line.split() for line in listing.splitlines()) if len(p) == 2}
    paths = {n: _fetch(folder, n, sums[f"{n}.tar.xz"]) for n in FILES}
    new = TMP / "musicbrainz.db"
    counts = build(paths, new)
    os.replace(new, DB)
    _write(folder=folder, loaded=time.time(), **counts)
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
