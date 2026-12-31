"""Playlists ordnen und spiegeln (Jürgen 20.12.2026).

Ordnen: Spotify gibt über seine Schnittstelle weder die Ordner noch die Reihenfolge der
Bibliothek heraus. Ordner, Reihenfolge, Favoriten und „Zuletzt gelöscht“ stehen deshalb nur
in der App-Datenbank und gelten auf Mac und iPhone gleich.

Spiegeln: Ein Spiegel ist eine eigene Spotify-Playlist, die der Server jeden Morgen aus einer
Quelle füllt, auch wenn kein Browser offen ist. Dafür hat der Server eine eigene, dauerhafte
Spotify-Anmeldung (Tabelle meta, Schlüssel spotify_server). Quellen:
  - kworb: die täglichen/wöchentlichen Spotify-Charts eines Landes von kworb.net (Fan-Seite,
    mit den Spotify-Nummern der Titel). Spotify sperrt seine eigenen Chart-Playlists für
    fremde Apps seit November 2024.
  - spotify: die Playlist eines anderen Spotify-Nutzers (seit Dezember 2026 wieder lesbar,
    solange sie öffentlich ist).
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request

from . import config, db, verbindungen

log = logging.getLogger("bulldogbeats.playlists")
router = APIRouter()

try:
    from zoneinfo import ZoneInfo
    BERLIN = ZoneInfo("Europe/Berlin")
except Exception:  # ohne Zeitzonendaten: Serverzeit
    BERLIN = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS pl_folders(id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent INTEGER, pos REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS pl_meta(playlist TEXT PRIMARY KEY, folder INTEGER, pos REAL, pinned INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS pl_trash(playlist TEXT PRIMARY KEY, name TEXT, image TEXT, owner TEXT, count INTEGER,
  mine INTEGER, folder INTEGER, deleted REAL NOT NULL);
CREATE TABLE IF NOT EXISTS mirrors(
  id INTEGER PRIMARY KEY, playlist TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  source TEXT NOT NULL, ref TEXT NOT NULL, label TEXT, size INTEGER NOT NULL DEFAULT 50,
  mode TEXT NOT NULL DEFAULT 'replace', active INTEGER NOT NULL DEFAULT 1,
  created REAL, last_run REAL, last_ok REAL, last_error TEXT, last_count INTEGER, last_change REAL, chart_day TEXT
);
-- Jeder geholte Chart-Stand (für ein späteres Chart-Archiv mit Platz-Pfeilen)
CREATE TABLE IF NOT EXISTS chart_days(ref TEXT NOT NULL, day TEXT NOT NULL, ids TEXT NOT NULL, fetched REAL,
  PRIMARY KEY(ref, day));
"""

MODES = ("replace", "collect", "once")
TRASH_DAYS = 90
RUN_HOUR = 6  # Spiegel werden ab 6 Uhr (Berlin) aufgefrischt

# Länder, für die kworb.net Spotify-Charts führt (Auswahl).
COUNTRIES = [
    ("de", "Deutschland"), ("us", "USA"), ("global", "Weltweit"), ("gb", "Großbritannien"), ("at", "Österreich"),
    ("ch", "Schweiz"), ("nl", "Niederlande"), ("be", "Belgien"), ("fr", "Frankreich"), ("it", "Italien"),
    ("es", "Spanien"), ("pt", "Portugal"), ("ie", "Irland"), ("se", "Schweden"), ("no", "Norwegen"),
    ("dk", "Dänemark"), ("fi", "Finnland"), ("pl", "Polen"), ("cz", "Tschechien"), ("gr", "Griechenland"),
    ("tr", "Türkei"), ("ca", "Kanada"), ("mx", "Mexiko"), ("br", "Brasilien"), ("ar", "Argentinien"),
    ("au", "Australien"), ("nz", "Neuseeland"), ("jp", "Japan"), ("kr", "Südkorea"), ("za", "Südafrika"),
]
COUNTRY_NAME = dict(COUNTRIES)
KWORB_REF = re.compile(r"^([a-z]{2}|global)_(daily|weekly)$")
SP_ID = re.compile(r"(?:playlist[/:])?([0-9A-Za-z]{22})(?:[?#/].*)?$")

API = "https://api.spotify.com/v1"
TOKEN_URL = "https://accounts.spotify.com/api/token"
SERVER_SCOPES = "playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public user-read-private"
UA = "BulldogBeats/1.0 (privat)"


def init() -> None:
    con = db.connect()
    con.executescript(SCHEMA)
    # Ordner-Regel: Namensteile (mit Komma), deren Playlists automatisch in den Ordner kommen
    if "rule" not in {r[1] for r in con.execute("PRAGMA table_info(pl_folders)")}:
        con.execute("ALTER TABLE pl_folders ADD COLUMN rule TEXT")
    con.commit()


def _now_local() -> datetime:
    return datetime.now(BERLIN) if BERLIN else datetime.now()


def _day(ts: float) -> str:
    return (datetime.fromtimestamp(ts, BERLIN) if BERLIN else datetime.fromtimestamp(ts)).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- HTTP und Spotify (Server-Anmeldung)

class SpotifyError(Exception):
    def __init__(self, msg: str, status: int = 0):
        super().__init__(msg)
        self.status = status


def _http(method: str, url: str, *, form: dict | None = None, body=None, headers: dict | None = None, timeout: float = 30):
    h = {"User-Agent": UA, **(headers or {})}
    data = None
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        h["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(), r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers


_tok_lock = threading.Lock()
_KEY = "spotify_server"
_blocked_until = 0.0  # Spotify hat eine längere Pause verlangt (429)


def _load_token() -> dict | None:
    r = db.connect().execute("SELECT value FROM meta WHERE key=?", (_KEY,)).fetchone()
    try:
        return json.loads(r["value"]) if r else None
    except ValueError:
        return None


def _save_token(t: dict | None) -> None:
    with db.writing() as w:
        if t is None:
            w.execute("DELETE FROM meta WHERE key=?", (_KEY,))
        else:
            w.execute("INSERT OR REPLACE INTO meta VALUES(?, ?)", (_KEY, json.dumps(t)))


def _token_request(form: dict) -> dict:
    st, raw, _ = _http("POST", TOKEN_URL, form={"client_id": config.SPOTIFY_CLIENT_ID, **form})
    try:
        d = json.loads(raw or b"{}")
    except ValueError:
        d = {}
    if st != 200:
        e = SpotifyError(d.get("error_description") or d.get("error") or f"Spotify-Anmeldung: {st}", st)
        e.code = d.get("error")
        raise e
    return d


def access_token(force: bool = False) -> str:
    with _tok_lock:
        t = _load_token()
        if not t or not t.get("refresh"):
            raise SpotifyError("Der Server ist nicht mit Spotify verbunden.", 401)
        if not force and t.get("access") and time.time() < t.get("expires", 0):
            return t["access"]
        try:
            d = _token_request({"grant_type": "refresh_token", "refresh_token": t["refresh"]})
        except SpotifyError as e:
            if getattr(e, "code", None) == "invalid_grant":
                t.update(access=None, refresh=None, error="Spotify hat die Server-Anmeldung beendet. Bitte neu verbinden.")
                _save_token(t)
            raise
        t.update(access=d["access_token"], refresh=d.get("refresh_token") or t["refresh"],
                 expires=time.time() + int(d.get("expires_in", 3600)) - 60, error=None)
        _save_token(t)
        return t["access"]


def _blocked_msg() -> str:
    return f"Spotify bremst gerade, weil zu viele Anfragen kamen. In etwa {max(1, round((_blocked_until - time.time()) / 60))} Minuten geht es wieder."


def _area(url: str) -> str:
    """Bereich einer Anfrage, wie in web/js/spotify.js (Spotify zählt je Bereich)."""
    p = url.removeprefix(API).split("?")[0]
    if re.match(r"/(me|users/[^/]+)/playlists", p):
        return "playlists"
    first = p.strip("/").split("/")[0]
    return first if first in ("search", "artists", "albums", "playlists", "tracks") else "me"


def sp(method: str, path: str, *, query: dict | None = None, body=None):
    """Spotify-Web-API mit der Server-Anmeldung. Wartet bei 429, versucht bei 5xx erneut."""
    url = path if path.startswith("http") else API + path
    if query:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
    global _blocked_until
    if time.time() < _blocked_until:
        raise SpotifyError(_blocked_msg(), 429)
    was_401 = False
    for attempt in range(5):
        start = None
        try:
            bearer = access_token(force=was_401)
            start = time.monotonic()
            st, raw, hdr = _http(method, url, body=body, headers={"Authorization": "Bearer " + bearer})
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if start:
                verbindungen.record("spotify", 0, (time.monotonic() - start) * 1000, _area(url))
            if attempt == 4:
                raise SpotifyError(f"Keine Verbindung zu Spotify ({e}).")
            time.sleep(3)
            continue
        ms = (time.monotonic() - start) * 1000
        if st != 429:
            verbindungen.record("spotify", st, ms, _area(url))
        was_401 = st == 401
        if st == 401 and attempt == 0:
            continue
        if st == 429:
            quota = b"QUOTA_EXCEEDED" in (raw or b"")
            try:
                wait = int(hdr.get("Retry-After") or (600 if quota else 3))
            except ValueError:
                wait = 60
            verbindungen.record("spotify", 429, ms, _area(url), _area(url) if quota else "all", wait)
            if wait > 60 or quota:
                # Lange Sperre: nicht weiter anfragen, das verlängert sie nur
                _blocked_until = time.time() + wait
                raise SpotifyError(_blocked_msg(), 429)
            time.sleep(wait)
            continue
        if st >= 500:
            time.sleep(3 * (attempt + 1))
            continue
        if st in (200, 201) and raw:
            return json.loads(raw)
        if st < 300:
            return None
        try:
            msg = json.loads(raw or b"{}").get("error", {}).get("message")
        except (ValueError, AttributeError):
            msg = None
        raise SpotifyError(msg or f"Spotify antwortet mit {st}", st)
    raise SpotifyError("Spotify ist gerade überlastet.")



def sp_either(method: str, paths: list[str], **kw):
    """Erst den neuen Pfad (/items), bei 403/404/405 den alten (/tracks)."""
    last = None
    for p in paths:
        try:
            return sp(method, p, **kw)
        except SpotifyError as e:
            last = e
            if e.status not in (403, 404, 405):
                raise
    raise last


def server_status() -> dict:
    t = _load_token() or {}
    return {"configured": bool(config.SPOTIFY_CLIENT_ID), "connected": bool(t.get("refresh")),
            "user": t.get("user"), "error": t.get("error"), "scopes": SERVER_SCOPES}


def playlist_uris(pid: str) -> list[str]:
    """Alle Titel einer Playlist (Spotify-URIs, in Reihenfolge)."""
    out: list[str] = []
    d = sp_either("GET", [f"/playlists/{pid}/items", f"/playlists/{pid}/tracks"], query={"limit": 100, "market": "from_token"})
    while d:
        for it in d.get("items") or []:
            t = (it or {}).get("item") or (it or {}).get("track")
            if t and t.get("type") == "track" and t.get("uri") and not t.get("is_local"):
                out.append(t["uri"])
        d = sp("GET", d["next"]) if d.get("next") else None
    return out


# ---------------------------------------------------------------- Quellen

class MirrorError(Exception):
    pass


def fetch_kworb(ref: str) -> tuple[list[str], str | None]:
    """Spotify-Charts eines Landes von kworb.net: Liste der Spotify-Titel-IDs (Platz 1 zuerst) und Chart-Datum."""
    if not KWORB_REF.match(ref):
        raise MirrorError("Unbekannte Chart-Liste.")
    try:
        st, raw, _ = _http("GET", f"https://kworb.net/spotify/country/{ref}.html", timeout=40)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise MirrorError(f"kworb.net ist nicht erreichbar ({e}).")
    if st != 200:
        raise MirrorError(f"kworb.net antwortet mit {st}.")
    return parse_kworb(raw.decode("utf-8", "replace"))


def parse_kworb(html: str) -> tuple[list[str], str | None]:
    ids, seen = [], set()
    for m in re.finditer(r"""href=["'][^"']*?/track/([0-9A-Za-z]{22})\.html""", html):
        if m.group(1) not in seen:
            seen.add(m.group(1))
            ids.append(m.group(1))
    if len(ids) < 10:
        raise MirrorError("Die Chart-Seite von kworb.net sieht anders aus als erwartet. Der Spiegel bleibt beim letzten Stand.")
    m = re.search(r"(\d{4})/(\d{2})/(\d{2})", html)
    return ids, (f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else None)


def parse_spotify_link(s: str) -> str | None:
    m = SP_ID.search((s or "").strip())
    return m.group(1) if m else None


def source_label(source: str, ref: str, size: int) -> str:
    if source == "kworb":
        cc, per = ref.split("_")
        return f"Spotify-Charts {COUNTRY_NAME.get(cc, cc.upper())} · Top {size} · {'täglich' if per == 'daily' else 'wöchentlich'}"
    return "Spotify-Playlist"


# ---------------------------------------------------------------- Spiegel ausführen

_run_lock = threading.Lock()
_running: set[int] = set()


def _mirror(mid: int):
    return db.connect().execute("SELECT * FROM mirrors WHERE id=?", (mid,)).fetchone()


def _mirror_out(r) -> dict:
    d = dict(r)
    d["running"] = r["id"] in _running
    return d


def _wanted(m) -> tuple[list[str], str | None]:
    if m["source"] == "kworb":
        ids, day = fetch_kworb(m["ref"])
        if m["size"]:
            ids = ids[: m["size"]]
        if day:
            with db.writing() as w:
                w.execute("INSERT OR REPLACE INTO chart_days VALUES(?,?,?,?)", (m["ref"], day, json.dumps(ids), time.time()))
        return [f"spotify:track:{i}" for i in ids], day
    if m["source"] == "spotify":
        try:
            uris = playlist_uris(m["ref"])
        except SpotifyError as e:
            if e.status in (403, 404):
                raise MirrorError("Spotify gibt die Titel dieser Playlist nicht frei (z. B. weil sie Spotify selbst gehört "
                                  "oder privat ist). Tipp: in der Spotify-App alle Titel markieren (⌘A) und in eine eigene Playlist kopieren.")
            raise
        if not uris:
            raise MirrorError("Die Quell-Playlist ist leer oder nicht lesbar.")
        return (uris[: m["size"]] if m["size"] else uris), None
    raise MirrorError("Unbekannte Quelle.")


def _replace(pid: str, uris: list[str]) -> None:
    sp_either("PUT", [f"/playlists/{pid}/items", f"/playlists/{pid}/tracks"], body={"uris": uris[:100]})
    for i in range(100, len(uris), 100):
        sp_either("POST", [f"/playlists/{pid}/items", f"/playlists/{pid}/tracks"], body={"uris": uris[i:i + 100]})


def _append(pid: str, uris: list[str]) -> None:
    for i in range(0, len(uris), 100):
        sp_either("POST", [f"/playlists/{pid}/items", f"/playlists/{pid}/tracks"], body={"uris": uris[i:i + 100]})


def run_mirror(mid: int) -> None:
    with _run_lock:
        if mid in _running:
            return
        _running.add(mid)
    try:
        m = _mirror(mid)
        if not m:
            return
        now = time.time()
        changed, count, day, err = False, m["last_count"], m["chart_day"], None
        try:
            wanted, day = _wanted(m)
            current = playlist_uris(m["playlist"])
            if m["mode"] == "collect":
                have = set(current)
                new = [u for u in dict.fromkeys(wanted) if u not in have]
                if new:
                    _append(m["playlist"], new)
                    changed = True
                count = len(current) + len(new)
            else:
                if wanted != current:
                    _replace(m["playlist"], wanted)
                    changed = True
                count = len(wanted)
        except (MirrorError, SpotifyError) as e:
            err = str(e)
        except Exception as e:  # nie den Zeitplan anhalten
            log.exception("Spiegel %s", mid)
            err = f"Unerwarteter Fehler: {e}"
        with db.writing() as w:
            if err:
                w.execute("UPDATE mirrors SET last_run=?, last_error=? WHERE id=?", (now, err, mid))
            else:
                w.execute("UPDATE mirrors SET last_run=?, last_ok=?, last_error=NULL, last_count=?, chart_day=?,"
                          " last_change=CASE WHEN ? THEN ? ELSE last_change END,"
                          " active=CASE WHEN mode='once' THEN 0 ELSE active END WHERE id=?",
                          (now, now, count, day, int(changed), now, mid))
        log.info("Spiegel %s (%s): %s", mid, m["name"], err or f"{count} Titel{' geändert' if changed else ', unverändert'}")
    finally:
        _running.discard(mid)


def run_in_background(mid: int) -> None:
    threading.Thread(target=run_mirror, args=(mid,), daemon=True, name=f"spiegel-{mid}").start()


def _due(m, now_local: datetime) -> bool:
    if not m["active"] or m["id"] in _running:
        return False
    if not m["last_run"]:
        return True
    if m["last_error"]:
        return time.time() - m["last_run"] > 2 * 3600  # nach einem Fehler alle 2 Stunden neu versuchen
    return now_local.hour >= RUN_HOUR and _day(m["last_ok"] or 0) < now_local.strftime("%Y-%m-%d")


def loop() -> None:
    time.sleep(90)
    while True:
        try:
            if server_status()["connected"]:
                now = _now_local()
                for m in db.connect().execute("SELECT * FROM mirrors WHERE active=1").fetchall():
                    if _due(m, now):
                        run_mirror(m["id"])
            with db.writing() as w:
                w.execute("DELETE FROM pl_trash WHERE deleted < ?", (time.time() - TRASH_DAYS * 86400,))
        except Exception:
            log.exception("Spiegel-Zeitplan")
        time.sleep(600)


# ---------------------------------------------------------------- Schnittstelle: Ordnung

async def _body(request: Request) -> dict:
    try:
        d = await request.json()
    except ValueError:
        raise HTTPException(400, "Ungültige Anfrage")
    if not isinstance(d, dict):
        raise HTTPException(400, "Ungültige Anfrage")
    return d


def _folders() -> list[dict]:
    return [dict(r) for r in db.connect().execute("SELECT * FROM pl_folders ORDER BY pos, id")]


@router.get("/api/pl/org")
def org():
    con = db.connect()
    return {
        "folders": _folders(),
        "meta": {r["playlist"]: {"folder": r["folder"], "pos": r["pos"], "pinned": bool(r["pinned"])}
                 for r in con.execute("SELECT * FROM pl_meta")},
        "trash": [dict(r) for r in con.execute("SELECT * FROM pl_trash ORDER BY deleted DESC")],
        "mirrors": [_mirror_out(r) for r in con.execute("SELECT * FROM mirrors ORDER BY id")],
        "server": server_status(),
        "countries": COUNTRIES,
    }


def _check_folder(fid) -> int | None:
    if fid in (None, "", 0):
        return None
    fid = int(fid)
    if not db.connect().execute("SELECT 1 FROM pl_folders WHERE id=?", (fid,)).fetchone():
        raise HTTPException(404, "Ordner gibt es nicht")
    return fid


@router.post("/api/pl/folders")
def folder_add(d: dict = Depends(_body)):
    name = str(d.get("name") or "").strip()[:80]
    if not name:
        raise HTTPException(400, "Name fehlt")
    parent = _check_folder(d.get("parent"))
    with db.writing() as w:
        pos = (w.execute("SELECT MAX(pos) FROM pl_folders WHERE parent IS ?", (parent,)).fetchone()[0] or 0) + 1
        cur = w.execute("INSERT INTO pl_folders(name, parent, pos) VALUES(?,?,?)", (name, parent, pos))
    return {"id": cur.lastrowid, "folders": _folders()}


def _descendants(fid: int) -> set[int]:
    rows = db.connect().execute("SELECT id, parent FROM pl_folders").fetchall()
    out, todo = set(), [fid]
    while todo:
        x = todo.pop()
        for r in rows:
            if r["parent"] == x and r["id"] not in out:
                out.add(r["id"])
                todo.append(r["id"])
    return out


@router.put("/api/pl/folders/{fid}")
def folder_change(fid: int, d: dict = Depends(_body)):
    _check_folder(fid)
    with db.writing() as w:
        if "name" in d:
            name = str(d.get("name") or "").strip()[:80]
            if not name:
                raise HTTPException(400, "Name fehlt")
            w.execute("UPDATE pl_folders SET name=? WHERE id=?", (name, fid))
        if "rule" in d:
            rule = ", ".join(x.strip() for x in str(d.get("rule") or "").split(",") if x.strip())[:200]
            w.execute("UPDATE pl_folders SET rule=? WHERE id=?", (rule or None, fid))
        if "parent" in d:
            parent = _check_folder(d.get("parent"))
            if parent == fid or (parent is not None and parent in _descendants(fid)):
                raise HTTPException(400, "Ein Ordner kann nicht in sich selbst liegen")
            pos = (w.execute("SELECT MAX(pos) FROM pl_folders WHERE parent IS ?", (parent,)).fetchone()[0] or 0) + 1
            w.execute("UPDATE pl_folders SET parent=?, pos=? WHERE id=?", (parent, pos, fid))
    return {"folders": _folders()}


@router.delete("/api/pl/folders/{fid}")
def folder_delete(fid: int):
    """Ordner löschen. Was darin liegt (Playlists und Unterordner), rückt eine Ebene nach oben."""
    r = db.connect().execute("SELECT parent FROM pl_folders WHERE id=?", (fid,)).fetchone()
    if not r:
        raise HTTPException(404, "Ordner gibt es nicht")
    with db.writing() as w:
        w.execute("UPDATE pl_folders SET parent=? WHERE parent=?", (r["parent"], fid))
        w.execute("UPDATE pl_meta SET folder=? WHERE folder=?", (r["parent"], fid))
        w.execute("UPDATE pl_trash SET folder=NULL WHERE folder=?", (fid,))
        w.execute("DELETE FROM pl_folders WHERE id=?", (fid,))
    return {"folders": _folders()}


@router.put("/api/pl/folder-order")
def folder_order(d: dict = Depends(_body)):
    parent = _check_folder(d.get("parent"))
    ids = [int(x) for x in d.get("ids") or []]
    with db.writing() as w:
        for i, fid in enumerate(ids):
            if fid != parent and (parent is None or parent not in _descendants(fid)):
                w.execute("UPDATE pl_folders SET parent=?, pos=? WHERE id=?", (parent, i, fid))
    return {"folders": _folders()}


def _meta_upsert(w, pid: str, **kw) -> None:
    w.execute("INSERT OR IGNORE INTO pl_meta(playlist) VALUES(?)", (pid,))
    for k, v in kw.items():
        w.execute(f"UPDATE pl_meta SET {k}=? WHERE playlist=?", (v, pid))


@router.put("/api/pl/meta/{pid}")
def meta_put(pid: str, d: dict = Depends(_body)):
    kw = {}
    if "folder" in d:
        kw["folder"] = _check_folder(d.get("folder"))
        if "pos" not in d:  # ans Ende des Ordners
            mx = db.connect().execute("SELECT MAX(pos) FROM pl_meta WHERE folder IS ?", (kw["folder"],)).fetchone()[0]
            kw["pos"] = (mx or 0) + 1
    if "pos" in d:
        kw["pos"] = float(d["pos"])
    if "pinned" in d:
        kw["pinned"] = 1 if d["pinned"] else 0
    with db.writing() as w:
        _meta_upsert(w, pid, **kw)
    return {"ok": True}


@router.put("/api/pl/order")
def order(d: dict = Depends(_body)):
    """Eigene Reihenfolge: alle Playlists eines Ordners in der neuen Reihenfolge."""
    folder = _check_folder(d.get("folder"))
    with db.writing() as w:
        for i, pid in enumerate(d.get("ids") or []):
            _meta_upsert(w, str(pid), folder=folder, pos=i)
    return {"ok": True}


@router.post("/api/pl/trash/{pid}")
def trash_add(pid: str, d: dict = Depends(_body)):
    """Merkt sich eine gelöschte Playlist (die App hat sie bei Spotify schon aus der Bibliothek entfernt)."""
    con = db.connect()
    meta = con.execute("SELECT folder FROM pl_meta WHERE playlist=?", (pid,)).fetchone()
    with db.writing() as w:
        w.execute("INSERT OR REPLACE INTO pl_trash VALUES(?,?,?,?,?,?,?,?)",
                  (pid, str(d.get("name") or "")[:200], str(d.get("image") or "")[:500], str(d.get("owner") or "")[:200],
                   int(d.get("count") or 0), 1 if d.get("mine") else 0, meta["folder"] if meta else None, time.time()))
        w.execute("UPDATE mirrors SET active=0 WHERE playlist=?", (pid,))
    return {"ok": True}


@router.delete("/api/pl/trash/{pid}")
def trash_remove(pid: str, restored: bool = True):
    """Nach dem Wiederherstellen (oder endgültig vergessen)."""
    with db.writing() as w:
        if restored:
            w.execute("UPDATE mirrors SET active=1 WHERE playlist=? AND mode!='once'", (pid,))
        w.execute("DELETE FROM pl_trash WHERE playlist=?", (pid,))
    return {"ok": True}


# ---------------------------------------------------------------- Schnittstelle: Server-Anmeldung bei Spotify

@router.get("/api/spotify-server")
def spotify_server():
    return server_status()


@router.post("/api/spotify-server")
def spotify_server_connect(d: dict = Depends(_body)):
    """Die App hat eine zweite Spotify-Anmeldung nur für den Server gemacht und gibt den Code weiter.
    Der Server tauscht ihn selbst ein; so hat er eine eigene Anmeldung, unabhängig vom Browser."""
    if not config.SPOTIFY_CLIENT_ID:
        raise HTTPException(400, "Keine Spotify-Client-ID eingetragen")
    try:
        t = _token_request({"grant_type": "authorization_code", "code": str(d.get("code") or ""),
                            "redirect_uri": str(d.get("redirect_uri") or ""), "code_verifier": str(d.get("verifier") or "")})
    except SpotifyError as e:
        raise HTTPException(400, f"Spotify-Anmeldung für den Server hat nicht geklappt: {e}")
    _save_token({"access": t["access_token"], "refresh": t.get("refresh_token"),
                 "expires": time.time() + int(t.get("expires_in", 3600)) - 60, "error": None})
    try:
        me = sp("GET", "/me")
        tok = _load_token()
        tok["user"] = {"id": me.get("id"), "name": me.get("display_name") or me.get("id")}
        _save_token(tok)
    except SpotifyError:
        pass
    return server_status()


@router.delete("/api/spotify-server")
def spotify_server_disconnect():
    _save_token(None)
    return server_status()


# ---------------------------------------------------------------- Schnittstelle: Spiegel

@router.get("/api/mirrors")
def mirrors():
    return [_mirror_out(r) for r in db.connect().execute("SELECT * FROM mirrors ORDER BY id")]


def _create_playlist(name: str, description: str) -> dict:
    body = {"name": name, "public": False, "description": description}
    try:
        return sp("POST", "/me/playlists", body=body)
    except SpotifyError as e:
        if e.status not in (403, 404, 405):
            raise
        uid = (_load_token() or {}).get("user", {}).get("id") or sp("GET", "/me")["id"]
        return sp("POST", f"/users/{urllib.parse.quote(uid)}/playlists", body=body)


@router.post("/api/mirrors")
def mirror_add(d: dict = Depends(_body)):
    if not server_status()["connected"]:
        raise HTTPException(409, "Der Server ist noch nicht mit Spotify verbunden.")
    source = d.get("source")
    mode = d.get("mode") if d.get("mode") in MODES else "replace"
    folder = _check_folder(d.get("folder"))
    try:
        size = max(0, min(10000, int(d.get("size") or 0)))
    except (TypeError, ValueError):
        size = 0
    if source == "kworb":
        ref = str(d.get("ref") or "")
        if not KWORB_REF.match(ref):
            raise HTTPException(400, "Unbekannte Chart-Liste")
        size = size if size in (10, 50, 100, 200) else 50
        cc, per = ref.split("_")
        default = f"Top {size} {COUNTRY_NAME.get(cc, cc.upper())}{'' if per == 'daily' else ' (Woche)'}"
        label = source_label(source, ref, size)
    elif source == "spotify":
        ref = parse_spotify_link(str(d.get("ref") or ""))
        if not ref:
            raise HTTPException(400, "Das ist kein Spotify-Playlist-Link.")
        try:
            src = sp("GET", f"/playlists/{ref}", query={"fields": "name,owner(display_name)"})
        except SpotifyError as e:
            raise HTTPException(400, "Spotify gibt diese Playlist nicht heraus. Playlists, die Spotify selbst gehört (Charts, „Hot Hits …“), "
                                     "sperrt Spotify für fremde Apps. Tipp: in der Spotify-App alle Titel markieren (⌘A) und in eine eigene "
                                     "Playlist kopieren." if e.status in (403, 404) else str(e))
        default = src.get("name") or "Spiegel"
        owner = (src.get("owner") or {}).get("display_name")
        label = f"Spotify-Playlist „{default}“" + (f" von {owner}" if owner else "")
    else:
        raise HTTPException(400, "Unbekannte Quelle")
    name = str(d.get("name") or "").strip()[:100] or default
    desc = f"Spiegel von {label}. Wird von BulldogBeats aufgefrischt."[:300]
    try:
        p = _create_playlist(name, desc)
    except SpotifyError as e:
        raise HTTPException(502, f"Spotify hat die Playlist nicht angelegt: {e}")
    with db.writing() as w:
        cur = w.execute("INSERT INTO mirrors(playlist, name, source, ref, label, size, mode, active, created) VALUES(?,?,?,?,?,?,?,1,?)",
                        (p["id"], name, source, ref, label, size, mode, time.time()))
        mid = cur.lastrowid
        mx = w.execute("SELECT MAX(pos) FROM pl_meta WHERE folder IS ?", (folder,)).fetchone()[0]
        _meta_upsert(w, p["id"], folder=folder, pos=(mx or 0) + 1)
    run_in_background(mid)
    return {"mirror": _mirror_out(_mirror(mid)) | {"running": True}, "playlist": p["id"]}


@router.post("/api/mirrors/{mid}/run")
def mirror_run(mid: int):
    if not _mirror(mid):
        raise HTTPException(404, "Spiegel gibt es nicht")
    if not server_status()["connected"]:
        raise HTTPException(409, "Der Server ist nicht mit Spotify verbunden.")
    run_in_background(mid)
    return _mirror_out(_mirror(mid)) | {"running": True}


@router.put("/api/mirrors/{mid}")
def mirror_change(mid: int, d: dict = Depends(_body)):
    m = _mirror(mid)
    if not m:
        raise HTTPException(404, "Spiegel gibt es nicht")
    with db.writing() as w:
        if d.get("mode") in MODES:
            w.execute("UPDATE mirrors SET mode=? WHERE id=?", (d["mode"], mid))
        if "active" in d:
            w.execute("UPDATE mirrors SET active=? WHERE id=?", (1 if d["active"] else 0, mid))
        if "size" in d and m["source"] == "kworb" and int(d["size"]) in (10, 50, 100, 200):
            w.execute("UPDATE mirrors SET size=?, label=? WHERE id=?", (int(d["size"]), source_label("kworb", m["ref"], int(d["size"])), mid))
    return _mirror_out(_mirror(mid))


@router.delete("/api/mirrors/{mid}")
def mirror_delete(mid: int):
    """Spiegel beenden: Die Playlist bleibt als ganz normale eigene Playlist mit dem letzten Stand."""
    with db.writing() as w:
        w.execute("DELETE FROM mirrors WHERE id=?", (mid,))
    return {"ok": True}
