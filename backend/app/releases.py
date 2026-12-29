"""Neuerscheinungen der eigenen Interpreten (Jürgen 29.12.2026).

Quelle ist MusicBrainz. Statt jeden Interpreten einzeln zu fragen, sucht eine Anfrage nach neuen
Veröffentlichungen von bis zu 40 Interpreten auf einmal. Bei 400 Interpreten sind das rund 10 bis 20
Anfragen je Durchgang; Spotify wird dafür gar nicht gefragt. Alles liegt nur in der App-Datenbank.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException

from . import db, musicbrainz, scanner
from .body import json_body

log = logging.getLogger("bulldogbeats.neu")
router = APIRouter()

SCHEMA = """
-- Kennung eines Interpreten bei MusicBrainz, soweit sie nicht schon in mb_cache steht (mbid leer = nicht gefunden)
CREATE TABLE IF NOT EXISTS release_artists(nkey TEXT PRIMARY KEY, mbid TEXT, checked REAL NOT NULL);
CREATE TABLE IF NOT EXISTS new_releases(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, artist TEXT NOT NULL, main TEXT NOT NULL,
  date TEXT NOT NULL, kind TEXT NOT NULL, types TEXT, official INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS new_release_by(release TEXT NOT NULL, mbid TEXT NOT NULL, PRIMARY KEY(release, mbid));
CREATE INDEX IF NOT EXISTS new_release_by_mbid ON new_release_by(mbid);
"""
BATCH = 40           # Interpreten je Anfrage (die Adresse darf nicht zu lang werden)
DAYS = 366           # so weit zurück
EVERY = 12 * 3600    # so oft nachsehen
NOT_FOUND = 30 * 86400
MAX_NAMES = 5000

state = {"running": False, "done": 0, "total": 0}
_wake = threading.Event()


def init() -> None:
    con = db.connect()
    con.executescript(SCHEMA)
    con.commit()


# ---------------------------------------------------------------- Interpreten

def _meta(con, key: str) -> str | None:
    r = con.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return r[0] if r else None


def _names(con) -> dict[str, tuple[str, list[str]]]:
    """Album-Interpreten der Sammlung und der Spotify-Bibliothek: Vergleichsform -> (Name, Albumtitel)."""
    out: dict[str, tuple[str, list[str]]] = {}
    for a, t in con.execute("SELECT artist, title FROM albums ORDER BY artist, title"):
        if a and scanner.norm(a) and not scanner.is_various(a):
            out.setdefault(scanner.norm(a), (a, []))[1].append(t)
    for a in json.loads(_meta(con, "release_names") or "[]"):
        if scanner.norm(a) and not scanner.is_various(a):
            out.setdefault(scanner.norm(a), (a, []))
    return out


def _known(con, names: dict) -> tuple[dict[str, str], list[str]]:
    """(Vergleichsform -> Kennung) und die Interpreten, deren Kennung noch zu suchen ist."""
    ids = {}
    for r in con.execute("SELECT key, data FROM mb_cache WHERE key LIKE 'artist|%'"):
        k = r[0][len("artist|"):]
        if k in names:
            d = json.loads(r[1])
            if d.get("found") and d.get("mbid"):
                ids[k] = d["mbid"]
    tried = set()
    for r in con.execute("SELECT nkey, mbid, checked FROM release_artists"):
        if r["mbid"]:
            ids.setdefault(r["nkey"], r["mbid"])
        elif time.time() - r["checked"] < NOT_FOUND:
            tried.add(r["nkey"])
    return {k: v for k, v in ids.items() if k in names}, [k for k in names if k not in ids and k not in tried]


# ---------------------------------------------------------------- MusicBrainz

def _kind(g: dict) -> str:
    """album (neue Studioalben und Filmmusik), mehr (Live, Best-of, Remixe …) oder single (auch EPs)."""
    if g.get("primary-type") in ("Single", "EP"):
        return "single"
    return "album" if g.get("primary-type") == "Album" and set(g.get("secondary-types") or []) <= {"Soundtrack"} else "mehr"


def _entry(g: dict) -> dict | None:
    states = {r.get("status") for r in g.get("releases") or []} - {None}
    if not g.get("first-release-date") or not g.get("title") or (states and "Official" not in states):
        return None  # Mitschnitte (Bootlegs), zurückgezogene und abgesagte Veröffentlichungen
    credit = g.get("artist-credit") or []
    if not credit:
        return None
    return {"id": g["id"], "title": g["title"], "date": g["first-release-date"], "kind": _kind(g),
            "artist": "".join((c.get("name") or "") + (c.get("joinphrase") or "") for c in credit).strip(),
            "main": credit[0].get("name") or "", "official": int("Official" in states),
            "types": ", ".join([g.get("primary-type") or ""] + (g.get("secondary-types") or [])).strip(", "),
            "mbids": {(c.get("artist") or {}).get("id") for c in credit}}


def _fetch(mbids: list[str]) -> None:
    """Neue Veröffentlichungen dieser Interpreten holen und die bisherigen ersetzen."""
    since = (date.today() - timedelta(days=DAYS)).isoformat()
    query = f"arid:({' OR '.join(mbids)}) AND firstreleasedate:[{since} TO {date.today().year + 3}-12-31]"
    found, offset = [], 0
    while True:
        d = musicbrainz._mb("release-group", query=query, limit=100, offset=offset, _timeout=40)
        part = d.get("release-groups") or []
        found += part
        offset += len(part)
        if not part or offset >= d.get("count", 0) or offset >= 1500:
            break
    entries = [e for e in map(_entry, found) if e]
    want = set(mbids)
    with db.writing() as w:
        w.executemany("DELETE FROM new_release_by WHERE mbid=?", [(m,) for m in mbids])
        for e in entries:
            w.execute("INSERT OR REPLACE INTO new_releases(id, title, artist, main, date, kind, types, official) "
                      "VALUES(:id, :title, :artist, :main, :date, :kind, :types, :official)", {k: v for k, v in e.items() if k != "mbids"})
            w.executemany("INSERT OR IGNORE INTO new_release_by VALUES(?,?)", [(e["id"], m) for m in e["mbids"] & want])
        w.execute("DELETE FROM new_releases WHERE id NOT IN (SELECT release FROM new_release_by)")


def run() -> bool:
    """Ein Durchgang. True, wenn alles geklappt hat."""
    con = db.connect()
    names = _names(con)
    ids, missing = _known(con, names)
    batches = [b[i:i + BATCH] for b in [sorted(set(ids.values()))] for i in range(0, len(b), BATCH)]
    state.update(running=True, done=0, total=len(batches) + len(missing))
    ok = True

    def fetch(batch: list[str]) -> None:
        nonlocal ok
        try:
            _fetch(batch)
        except Exception as e:
            ok = False
            log.info("Neuerscheinungen: %s", e)

    try:
        for b in batches:
            fetch(b)
            state["done"] += 1
        fresh: list[str] = []  # neu gefundene Kennungen, gleich mit abfragen
        for k in missing:
            name, titles = names[k]
            try:
                a = musicbrainz._pick_artist(name.replace('"', " "), titles)
            except Exception as e:
                ok = False
                log.info("Interpret %s: %s", name, e)
            else:
                with db.writing() as w:
                    w.execute("INSERT OR REPLACE INTO release_artists VALUES(?,?,?)", (k, a and a["id"], time.time()))
                if a:
                    fresh.append(a["id"])
            state["done"] += 1
            if len(fresh) >= BATCH:
                fetch(fresh)
                fresh = []
        if fresh:
            fetch(fresh)
        if ok:
            with db.writing() as w:
                w.execute("INSERT OR REPLACE INTO meta VALUES('releases_checked', ?)", (str(time.time()),))
    finally:
        state["running"] = False
    return ok


def loop(start_delay: float = float(os.environ.get("NEU_DELAY", "240"))) -> None:
    time.sleep(start_delay)
    while True:
        _wake.clear()
        try:
            ok = run()
        except Exception:
            log.exception("Neuerscheinungen")
            ok = False
        _wake.wait(EVERY if ok else 900)


# ---------------------------------------------------------------- Schnittstelle

def _better(a: dict, b: dict) -> bool:
    """Doppelt eingetragenes Album: das bestätigte mit dem genaueren Datum behalten."""
    return (a["official"], len(a["date"])) > (b["official"], len(b["date"]))


@router.get("/api/neu")
def new_releases():
    con = db.connect()
    names = _names(con)
    ids, missing = _known(con, names)
    by_id = {m: names[k][0] for k, m in ids.items()}
    since = (date.today() - timedelta(days=DAYS)).isoformat()
    out: dict = {}
    for r in con.execute("SELECT r.*, GROUP_CONCAT(b.mbid) AS mbids FROM new_releases r JOIN new_release_by b ON b.release=r.id "
                         "WHERE r.date>=? GROUP BY r.id", (since[:len("2026-01")],)):
        own = [by_id[m] for m in r["mbids"].split(",") if m in by_id]
        if not own:
            continue  # Interpret ist nicht mehr in der Sammlung
        e = {**{k: r[k] for k in ("id", "title", "artist", "main", "date", "kind", "types", "official")}, "own": own}
        k = (scanner.norm(e["artist"]), scanner.norm(e["title"]) or e["title"], e["kind"])
        if k not in out or _better(e, out[k]):
            out[k] = e
    checked = _meta(con, "releases_checked")
    return {"releases": sorted(out.values(), key=lambda e: (e["date"], e["title"]), reverse=True), "artists": len(names),
            "open": len(missing), "checked": float(checked) if checked else None, "state": state}


@router.put("/api/neu/interpreten")
def put_names(body: dict = Depends(json_body)):
    """Interpreten der Spotify-Bibliothek. Der Server kennt sie nicht, deshalb meldet sie der Browser."""
    names = body.get("names")
    if not isinstance(names, list):
        raise HTTPException(400, "Ungültige Liste")
    names = sorted({n.strip()[:200] for n in names if isinstance(n, str) and n.strip()})[:MAX_NAMES]
    con = db.connect()
    old = set(json.loads(_meta(con, "release_names") or "[]"))
    if old != set(names):
        with db.writing() as w:
            w.execute("INSERT OR REPLACE INTO meta VALUES('release_names', ?)", (json.dumps(names, ensure_ascii=False),))
        if set(names) - old:
            _wake.set()
    return {"ok": True}
