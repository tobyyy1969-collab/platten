"""Seite „Verbindungen“: wie gut Spotify, MusicBrainz, Wikipedia, ListenBrainz und Tidal gerade antworten.

Der Server zählt seine eigenen Anfragen mit; Mac und iPhone melden ihre Anfragen bei Spotify und Tidal
gesammelt nach. Gemerkt werden nur Dienst, Bereich, Ergebnis und Dauer, nie Adressen oder Suchbegriffe.
"""
from __future__ import annotations

import datetime as dt
import logging
import os
import shutil
import statistics
import threading
import time
import urllib.parse

from . import config, db

log = logging.getLogger("bulldogbeats.verbindungen")

NAMES = {"spotify": "Spotify", "musicbrainz": "MusicBrainz im Internet", "wikipedia": "Wikipedia",
         "listenbrainz": "ListenBrainz", "tidal": "Tidal"}
KEEP = {"spotify": 7 * 86400}  # die übrigen Dienste einen guten Tag
AREAS = {"player", "search", "artists", "albums", "playlists", "tracks", "me", "all", ""}
_buf: list[tuple] = []
_lock = threading.Lock()
_cleaned = 0.0


def init() -> None:
    with db.writing() as w:
        w.execute("CREATE TABLE IF NOT EXISTS conn_events(at REAL NOT NULL, service TEXT NOT NULL, area TEXT NOT NULL,"
                  " status INTEGER NOT NULL, ms INTEGER NOT NULL, hold TEXT, wait REAL, device TEXT NOT NULL)")
        w.execute("CREATE INDEX IF NOT EXISTS conn_events_at ON conn_events(service, at)")


def record(service: str, status: int, ms: float, area: str = "", hold: str | None = None, wait: float = 0,
           device: str = "Server", at: float | None = None) -> None:
    """Eine Anfrage merken. status 0 = keine Antwort (Zeitüberschreitung, keine Verbindung). Geschrieben wird gesammelt."""
    with _lock:
        _buf.append((at or time.time(), service, area, int(status), int(ms), hold, wait or None, device))


def record_url(url: str, status: int, ms: float) -> None:
    host = urllib.parse.urlsplit(url).hostname or ""
    service = ("listenbrainz" if "listenbrainz" in host else "wikipedia" if "wikipedia" in host or "wikidata" in host
               else "musicbrainz")
    record(service, status, ms)


def flush() -> None:
    global _cleaned
    with _lock:
        rows, _buf[:] = _buf[:], []
    now = time.time()
    if not rows and now - _cleaned < 3600:
        return
    with db.writing() as w:
        w.executemany("INSERT INTO conn_events VALUES(?,?,?,?,?,?,?,?)", rows)
        if now - _cleaned > 3600:
            for s in NAMES:
                w.execute("DELETE FROM conn_events WHERE service=? AND at<?", (s, now - KEEP.get(s, 26 * 3600)))
            _cleaned = now


def loop() -> None:
    while True:
        time.sleep(15)
        try:
            flush()
        except Exception as e:  # z. B. Datenbank kurz belegt: Zahlen sind nicht wichtig genug zum Abbrechen
            log.info("Verbindungen speichern: %s", e)


def report(body: dict) -> int:
    """Nachmeldung eines Geräts: {device, events: [{service, area, status, ms, hold, wait, ago}]}."""
    now, n = time.time(), 0
    device = str(body.get("device") or "Browser")[:30]
    events = body.get("events")
    for e in (events if isinstance(events, list) else [])[:500]:
        try:
            service, area, hold = e.get("service"), str(e.get("area") or ""), e.get("hold")
            if service not in ("spotify", "tidal") or area not in AREAS or hold not in (None, *AREAS):
                continue
            # „ago“ statt Uhrzeit: die Uhren der Geräte gehen verschieden
            record(service, max(0, min(599, int(e.get("status") or 0))), max(0, min(120_000, int(e.get("ms") or 0))), area,
                   hold, max(0.0, min(7 * 86400.0, float(e.get("wait") or 0))), device,
                   now - max(0.0, min(86400.0, float(e.get("ago") or 0) / 1000)))
            n += 1
        except (AttributeError, TypeError, ValueError, OverflowError):
            continue
    return n


def _failed(status: int) -> bool:
    return status == 0 or status == 429 or status >= 500


def _light(rows: list, locks: list) -> tuple[str, str]:
    """Ampel und ein Satz dazu, aus den Anfragen der letzten Stunde (sonst den letzten 20 des Tages)."""
    now = time.time()
    recent = [r for r in rows if r["at"] > now - 3600] or rows[-20:]
    if locks:
        return "rot", "Gesperrt"
    if not recent:
        return "grau", "Keine Anfragen in 24 Stunden"
    good = sum(not _failed(r["status"]) for r in recent) / len(recent)
    ms = statistics.median(r["ms"] for r in recent)
    if good < 0.5:
        return "rot", "Antwortet meistens nicht"
    if good < 0.9:
        return "gelb", "Teilweise überlastet"
    if ms > 3000:
        return "gelb", "Langsam"
    return "gruen", "Gut"


def _locks(rows: list, ok: dict) -> list[dict]:
    """Laufende Sperren je Bereich. Ging danach dort wieder etwas, war die Sperre kürzer als geschätzt."""
    now, out = time.time(), {}
    for r in rows:
        if r["status"] == 429 and r["wait"] and r["at"] + r["wait"] > now:
            k = r["hold"] or r["area"]
            if ok.get(k, 0) > r["at"] + 5:
                continue
            out[k] = max(out.get(k, 0), r["at"] + r["wait"])
    return [{"area": k, "left": round(v - now)} for k, v in sorted(out.items(), key=lambda x: -x[1])]


def _disk(path) -> dict | None:
    try:
        u = shutil.disk_usage(path)
        return {"free": u.free, "total": u.total}
    except OSError:
        return None


def overview() -> dict:
    flush()
    con, now = db.connect(), time.time()
    midnight = dt.datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    services = []
    for s, name in NAMES.items():
        rows = con.execute("SELECT at, area, status, ms, hold, wait, device FROM conn_events WHERE service=? AND at>? ORDER BY at",
                           (s, now - 86400)).fetchall()
        week = rows if s != "spotify" else con.execute(
            "SELECT at, area, status, hold, wait FROM conn_events WHERE service=? AND status=429 AND wait>0 ORDER BY at", (s,)).fetchall()
        good = [r for r in rows if not _failed(r["status"])]
        last = {r["area"]: r["at"] for r in good}
        locks = _locks(week, {**last, "all": max(last.values(), default=0)})
        light, text = _light(rows, locks)
        bad = [r for r in rows if _failed(r["status"])]
        d = {"id": s, "name": name, "light": light, "text": text, "count": len(rows), "locks": locks,
             "ok": round(100 * len(good) / len(rows)) if rows else None,
             "ms": round(statistics.median(r["ms"] for r in good)) if good else None,
             "last_ok": good[-1]["at"] if good else None,
             "last_error": {"at": bad[-1]["at"], "status": bad[-1]["status"], "area": bad[-1]["area"]} if bad else None}
        if s == "spotify":
            today = [r for r in rows if r["at"] >= midnight]
            areas, devices = {}, {}
            for r in today:
                areas[r["area"]] = areas.get(r["area"], 0) + 1
                devices[r["device"]] = devices.get(r["device"], 0) + 1
            d.update(s30=sum(r["at"] > now - 30 for r in rows), hour=sum(r["at"] > now - 3600 for r in rows), today=len(today),
                     areas=sorted(areas.items(), key=lambda x: -x[1]), devices=sorted(devices.items(), key=lambda x: -x[1]),
                     blocked=[{"at": r["at"], "area": r["hold"] or r["area"], "wait": r["wait"]} for r in week if r["wait"] >= 30][-10:][::-1])
        services.append(d)
    remembered = {k: con.execute("SELECT COUNT(*) FROM shared_cache WHERE key>=? AND key<?", (p, p + "\uffff")).fetchone()[0]
                  for k, p in (("artists", "sp:artist:"), ("albums", "sp:album:"))}
    load = os.getloadavg()[0] if hasattr(os, "getloadavg") else None
    return {"now": now, "services": services, "remembered": remembered,
            "server": {"load": load, "cpus": os.cpu_count(), "data": _disk(config.DATA_DIR),
                       "music": next((x for x in map(_disk, config.MUSIC_DIRS) if x), None)}}
