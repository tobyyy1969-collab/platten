"""Hörstatistik und Jahresrückblick (Jürgen 21.12.2026).

Der Browser meldet jede Wiedergabe, sobald sie zählt (30 Sekunden gehört, bei sehr kurzen
Titeln die Hälfte), und danach noch einmal mit der endgültigen Hördauer. Gespeichert wird nur
in der App-Datenbank. Eigene Dateien stehen mit ihrem Pfad darin: Nach einer Tag-Korrektur
zeigt die Statistik deshalb die neuen Angaben. Derselbe Titel als FLAC, MP3 und bei Spotify
zählt als ein Lied.
"""
from __future__ import annotations

import json
import re
import time
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from functools import lru_cache

from fastapi import APIRouter, HTTPException, Request

from . import db, scanner

router = APIRouter()

try:
    from zoneinfo import ZoneInfo
    BERLIN = ZoneInfo("Europe/Berlin")
except Exception:  # ohne Zeitzonendaten: Serverzeit
    BERLIN = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS plays(
  id INTEGER PRIMARY KEY,
  cid TEXT UNIQUE NOT NULL,          -- vom Browser vergeben, damit nichts doppelt zählt
  started REAL NOT NULL, seconds REAL NOT NULL, duration REAL,
  source TEXT NOT NULL,              -- FLAC, MP3 oder Spotify
  ref TEXT,                          -- Dateipfad bzw. Spotify-URI
  title TEXT NOT NULL, artist TEXT, main TEXT,
  album TEXT, albumartist TEXT, album_id TEXT, image TEXT, year INTEGER, genre TEXT
);
CREATE INDEX IF NOT EXISTS plays_started ON plays(started);
"""
SOURCES = ("FLAC", "MP3", "Spotify")
VA = "Verschiedene Interpreten"
WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"]
DAYPARTS = [("Morgens", 5, 11), ("Mittags", 11, 14), ("Nachmittags", 14, 18), ("Abends", 18, 23), ("Nachts", 23, 29)]


def init() -> None:
    con = db.connect()
    con.executescript(SCHEMA)
    con.execute("INSERT OR IGNORE INTO meta VALUES('plays_since', ?)", (str(time.time()),))
    con.commit()


def _local(ts: float) -> datetime:
    return datetime.fromtimestamp(ts, BERLIN) if BERLIN else datetime.fromtimestamp(ts)


def _midnight(d: datetime) -> float:
    return datetime(d.year, d.month, d.day, tzinfo=BERLIN).timestamp()


def _since(con) -> float:
    r = con.execute("SELECT value FROM meta WHERE key='plays_since'").fetchone()
    return float(r[0]) if r else time.time()


# ---------------------------------------------------------------- Zusammenfassen

_FEAT = re.compile(r"\s*[(\[]?\s*\b(?:feat\.?|ft\.|featuring)\s.*$", re.I)
_VERSION = re.compile(r"\s*[(\[][^)\]]*(?:remaster|deluxe|edition|album version|single version|expanded|anniversary|bonus|mono|stereo|"
                      r"reissue|explicit)[^)\]]*[)\]]|\s+-\s+[^-]*(?:remaster|deluxe|edition|album version|single version|anniversary).*$", re.I)


@lru_cache(maxsize=60000)
def norm(s: str) -> str:
    """Vergleichsform: Groß/klein, Akzente, Satzzeichen, „(Remastered)“ und „feat. …“ egal."""
    plain = _FEAT.sub("", _VERSION.sub("", s or "")) or s or ""
    plain = unicodedata.normalize("NFKD", plain.replace("&", " and ")).casefold()
    plain = "".join(c for c in plain if not unicodedata.combining(c))
    plain = re.sub(r"^(the|die|der|das)\s+", "", plain.strip())
    return " ".join(re.sub(r"[^\w]+", " ", plain).split())


def _overrides(con) -> dict:
    """Von MusicBrainz übernommene Liedtitel und Jahre (nur in der App-Datenbank)."""
    return {r[0]: json.loads(r[1]) for r in con.execute("SELECT album_id, data FROM album_mb")}


def _load(con, start: float | None = None, end: float | None = None) -> list[dict]:
    rows = con.execute(
        "SELECT p.*, t.id AS tid, t.title AS t_title, t.artist AS t_artist, t.year AS t_year, t.genre AS t_genre, "
        "t.album_id AS t_album_id, a.title AS a_title, a.artist AS a_artist, a.year AS a_year, a.kind AS a_kind "
        "FROM plays p LEFT JOIN tracks t ON p.source!='Spotify' AND t.path=p.ref LEFT JOIN albums a ON a.id=t.album_id "
        "WHERE p.started>=? AND p.started<? ORDER BY p.started", (start or 0, end or 9e12)).fetchall()
    over = _overrides(con)
    out = []
    for r in rows:
        p = {k: r[k] for k in ("started", "seconds", "duration", "source", "ref", "title", "artist", "main", "album",
                               "albumartist", "album_id", "image", "year", "genre", "tid")}
        if r["tid"]:  # Datei ist noch da: aktuelle Tags zählen
            ov = over.get(r["t_album_id"]) or {}
            fix = (ov.get("tracks") or {}).get(str(r["tid"])) or {}
            p.update(title=fix.get("title") or r["t_title"] or p["title"], artist=fix.get("artist") or r["t_artist"] or p["artist"],
                     album_id=r["t_album_id"], album=r["a_title"] or p["album"], albumartist=r["a_artist"] or p["albumartist"],
                     year=ov.get("year") or r["a_year"] or r["t_year"] or p["year"], genre=r["t_genre"] or p["genre"], main=None)
            if r["a_kind"] == "single":
                p["album"] = None
        p["artist"] = p["artist"] or "Unbekannt"
        p["main"] = p["main"] or _FEAT.sub("", p["artist"]).split(";")[0].strip() or p["artist"]
        if scanner.is_various(p["albumartist"]):
            p["albumartist"] = VA
        p["song_key"] = (norm(p["main"]), norm(p["title"]))
        p["album_key"] = (norm(p["albumartist"] or p["main"]), norm(p["album"])) if p["album"] else None
        out.append(p)
    return out


def _groups(plays: list[dict], key) -> list[dict]:
    g: dict = {}
    for p in plays:
        k = key(p)
        if not k:
            continue
        e = g.setdefault(k, {"count": 0, "seconds": 0.0, "plays": []})
        e["count"] += 1
        e["seconds"] += p["seconds"]
        e["plays"].append(p)
    return list(g.values())


def _playable(con, plays: list[dict]) -> dict | None:
    """Womit sich das Lied jetzt abspielen lässt: eigene Datei vor Spotify."""
    from .main import _track_out  # erst hier, sonst Ringbezug
    fmt = {"FLAC": 0, "MP3": 1}
    own = sorted((p for p in plays if p["tid"]), key=lambda p: fmt.get(p["source"], 2))
    last = plays[-1]
    row = None
    if own:
        last = own[0]
        row = con.execute("SELECT * FROM tracks WHERE id=?", (last["tid"],)).fetchone()
    elif any(p["source"] != "Spotify" for p in plays):  # Datei verschoben: unter gleichem Namen suchen
        row = con.execute("SELECT * FROM tracks WHERE artist=? AND title=? ORDER BY format LIMIT 1", (last["artist"], last["title"])).fetchone()
    if row:
        return {**_track_out(row), "title": last["title"], "artist": last["artist"], "album": last["album"] or row["album"],
                "albumArtist": last["albumartist"], "year": last["year"]}
    sp = next((p for p in reversed(plays) if p["source"] == "Spotify" and p["ref"]), None)
    if sp:
        return {"id": "sp:" + sp["ref"].split(":")[-1], "source": "spotify", "format": "Spotify", "uri": sp["ref"], "title": sp["title"],
                "artist": sp["artist"], "mainArtist": sp["main"], "album": sp["album"], "album_id": sp["album_id"], "albumArtist": sp["albumartist"],
                "image": sp["image"], "duration": sp["duration"], "year": sp["year"]}
    return None


def _album_ref(plays: list[dict]) -> dict:
    """Album für Cover und Link: am liebsten eines, das noch in der Sammlung liegt."""
    p = next((x for x in reversed(plays) if x["tid"]), plays[-1])
    return {"id": p["album_id"], "title": p["album"], "artist": p["albumartist"] or p["main"], "year": p["year"],
            "image": p["image"], "formats": sorted({x["source"] for x in plays}, key=SOURCES.index)}


def _songs(con, plays: list[dict], limit: int) -> list[dict]:
    gs = sorted(_groups(plays, lambda p: p["song_key"]), key=lambda e: (-e["count"], -e["seconds"]))[:limit]
    name = lambda e: next((p for p in reversed(e["plays"]) if p["tid"]), e["plays"][-1])  # Schreibweise der eigenen Datei zuerst
    return [{"title": name(e)["title"], "artist": name(e)["artist"], "count": e["count"], "seconds": e["seconds"],
             "last": e["plays"][-1]["started"], "album": _album_ref(e["plays"]), "track": _playable(con, e["plays"])} for e in gs]


def _albums(plays: list[dict], limit: int | None) -> list[dict]:
    gs = sorted(_groups(plays, lambda p: p["album_key"]), key=lambda e: (-e["seconds"], -e["count"]))[:limit]
    return [{**_album_ref(e["plays"]), "count": e["count"], "seconds": e["seconds"], "last": e["plays"][-1]["started"]} for e in gs]


def _artists(plays: list[dict], limit: int) -> list[dict]:
    gs = sorted(_groups(plays, lambda p: norm(p["main"])), key=lambda e: (-e["seconds"], -e["count"]))[:limit]
    out = []
    for e in gs:
        solo = [p for p in e["plays"] if p["albumartist"] != VA and p["album"]]  # fürs Bild lieber kein Sampler-Cover
        out.append({"name": e["plays"][-1]["main"], "count": e["count"], "seconds": e["seconds"],
                    "songs": len({p["song_key"] for p in e["plays"]}), "album": _album_ref(solo or e["plays"])})
    return out


def _summary(plays: list[dict]) -> dict:
    by_src = Counter()
    for p in plays:
        by_src[p["source"]] += p["seconds"]
    return {"seconds": sum(p["seconds"] for p in plays), "count": len(plays),
            "songs": len({p["song_key"] for p in plays}), "artists": len({norm(p["main"]) for p in plays}),
            "albums": len({p["album_key"] for p in plays if p["album_key"]}),
            "sources": [{"name": s, "seconds": by_src[s]} for s in SOURCES if by_src[s]]}


def _series(plays: list[dict], start: datetime, end: datetime, unit: str) -> list[dict]:
    """Hördauer je Tag, Monat oder Jahr, auch die leeren Abschnitte."""
    fmt = {"day": "%Y-%m-%d", "month": "%Y-%m", "year": "%Y"}[unit]
    sums: dict = defaultdict(lambda: [0.0, 0])
    for p in plays:
        s = sums[_local(p["started"]).strftime(fmt)]
        s[0] += p["seconds"]
        s[1] += 1
    keys, d = [], datetime(start.year, start.month, start.day)
    last = end.strftime(fmt)
    while True:
        k = d.strftime(fmt)
        if not keys or keys[-1] != k:
            keys.append(k)
        if k >= last:
            break
        d = d + timedelta(days=1) if unit == "day" else (d.replace(day=1) + timedelta(days=32)).replace(day=1)
    return [{"key": k, "seconds": sums[k][0] if k in sums else 0, "count": sums[k][1] if k in sums else 0} for k in keys]


# ---------------------------------------------------------------- Schnittstelle

def _num(v) -> float:
    try:
        f = float(v)
        return f if f == f and abs(f) != float("inf") else 0.0
    except (TypeError, ValueError):
        return 0.0


@router.post("/api/plays")
async def add_plays(request: Request):
    """Body: {plays: [{cid, started, seconds, source, id|uri, title, …}]}. Gleiche cid = dieselbe Wiedergabe."""
    try:
        items = (await request.json()).get("plays")
        assert isinstance(items, list)
    except Exception:
        raise HTTPException(400, "Ungültige Meldung")
    now, saved = time.time(), 0
    with db.writing() as w:
        for b in items[:500]:
            if not isinstance(b, dict) or not b.get("cid") or not b.get("title") or b.get("source") not in SOURCES:
                continue
            dur = max(0.0, _num(b.get("duration")))
            sec = min(max(0.0, _num(b.get("seconds"))), dur * 1.5 + 5 if dur else 6 * 3600)
            started = min(_num(b.get("started")) or now, now)
            ref, genre, year = b.get("uri"), None, int(_num(b.get("year"))) or None
            if b["source"] != "Spotify":
                t = w.execute("SELECT path, genre, year FROM tracks WHERE id=?", (int(_num(b.get("id"))),)).fetchone()
                ref, genre, year = (t["path"], t["genre"], year or t["year"]) if t else (None, None, year)
            txt = lambda k: (str(b[k])[:500] if b.get(k) else None)
            w.execute("INSERT INTO plays(cid, started, seconds, duration, source, ref, title, artist, main, album, albumartist, album_id, image, year, genre) "
                      "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cid) DO UPDATE SET seconds=MAX(seconds, excluded.seconds)",
                      (str(b["cid"])[:80], started, sec, dur, b["source"], ref, txt("title"), txt("artist"), txt("main"), txt("album"),
                       txt("albumArtist"), txt("album_id"), txt("image"), year, genre))
            saved += 1
    return {"saved": saved}


@router.get("/api/stats")
def stats(zeitraum: str = "30"):
    """zeitraum: 7 oder 30 (Tage), jahr (laufendes Jahr) oder alles."""
    con = db.connect()
    now = _local(time.time())
    since = _since(con)
    if zeitraum in ("7", "30"):
        start, unit = _local(_midnight(now - timedelta(days=int(zeitraum) - 1))), "day"
    elif zeitraum == "jahr":
        start, unit = _local(_midnight(now.replace(month=1, day=1))), "month"
    elif zeitraum == "alles":
        first = con.execute("SELECT MIN(started) FROM plays").fetchone()[0]
        start = _local(min(first or since, since))
        days = (now - start).days
        unit = "day" if days <= 31 else "month" if days <= 800 else "year"
    else:
        raise HTTPException(400, "Unbekannter Zeitraum")
    plays = _load(con, start.timestamp())
    recent = []
    for p in reversed(plays[-30:]):
        recent.append({"title": p["title"], "artist": p["artist"], "started": p["started"], "album": _album_ref([p]), "track": _playable(con, [p])})
    return {"since": since, "unit": unit, "summary": _summary(plays), "series": _series(plays, start, now, unit),
            "songs": _songs(con, plays, 50), "albums": _albums(plays, 24), "artists": _artists(plays, 24), "recent": recent}


@router.get("/api/stats/albums")
def heard_albums():
    """Jedes bisher gehörte Album mit letztem Hören (für „Lange nicht gehört“)."""
    con = db.connect()
    return {"since": _since(con), "albums": _albums(_load(con), None)}


@router.get("/api/stats/jahr/{year}")
def year_review(year: int):
    con = db.connect()
    since = _since(con)
    now = _local(time.time())
    first = con.execute("SELECT MIN(started) FROM plays").fetchone()[0]
    years = list(range(_local(min(first or since, since)).year, now.year + 1))
    if not 1970 <= year <= 2999:
        raise HTTPException(400, "Ungültiges Jahr")
    a = datetime(year, 1, 1, tzinfo=BERLIN)
    plays = _load(con, a.timestamp(), datetime(year + 1, 1, 1, tzinfo=BERLIN).timestamp())
    out = {"year": year, "years": years, "since": since, "running": year == now.year, "summary": _summary(plays)}
    if not plays:
        return out
    days, weekdays, parts, decades, genres = defaultdict(float), [0.0] * 7, Counter(), Counter(), Counter()
    same_day: Counter = Counter()
    for p in plays:
        d = _local(p["started"])
        day = d.strftime("%Y-%m-%d")
        days[day] += p["seconds"]
        weekdays[d.weekday()] += p["seconds"]
        h = d.hour if d.hour >= 5 else d.hour + 24
        parts[next(n for n, x, y in DAYPARTS if x <= h < y)] += p["seconds"]
        if p["year"]:
            decades[p["year"] // 10 * 10] += p["seconds"]
        for g in {x.strip() for x in re.split(r"[;/,]", p["genre"] or "") if x.strip()}:
            genres[g] += p["seconds"]
        same_day[(day, p["song_key"])] += 1
    best = max(days, key=days.get)
    (rep_day, rep_key), rep_n = same_day.most_common(1)[0]
    rep = next(p for p in plays if p["song_key"] == rep_key)
    before = {norm(p["main"]) for p in _load(con, None, a.timestamp())}
    new = _artists([p for p in plays if norm(p["main"]) not in before], 5) if before else []
    share = lambda c: [{"name": k, "seconds": v} for k, v in c]
    out.update(
        songs=_songs(con, plays, 25), albums=_albums(plays, 10), artists=_artists(plays, 10),
        series=_series(plays, a, datetime(year, 12, 31, tzinfo=BERLIN), "month"), days=len(days),
        best_day={"day": best, "seconds": days[best]},
        weekdays=[{"name": n, "seconds": weekdays[i]} for i, n in enumerate(WEEKDAYS)],
        parts=[{"name": n, "seconds": parts[n]} for n, _, _ in DAYPARTS],
        decades=share(sorted(decades.items())), genres=share(genres.most_common(6)),
        repeat={"day": rep_day, "count": rep_n, "title": rep["title"], "artist": rep["artist"]} if rep_n > 1 else None,
        first={"title": plays[0]["title"], "artist": plays[0]["artist"], "started": plays[0]["started"]}, new_artists=new)
    return out
